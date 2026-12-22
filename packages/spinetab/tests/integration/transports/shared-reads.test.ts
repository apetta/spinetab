import { QueryClient } from "@tanstack/query-core";
import { afterEach, expect, inject, it, vi } from "vitest";
import { reconcileOnLoss } from "../../../src/core/reconcile.ts";
import { invalidations } from "../../../src/core/resource.ts";
import { createRuntime } from "../../../src/core/runtime.ts";
import type { SpinetabOptions } from "../../../src/core/types.ts";
import { swrSubscription } from "../../../src/integrations/swr/index.ts";
import { bindQuery } from "../../../src/integrations/tanstack-query/index.ts";
import { readOnce, sharedRead } from "../../../src/transports/polling/index.ts";
import { pollingAdapter } from "../../../src/transports/polling/runtime.ts";
import { createTestAdapter } from "../../unit/core/helpers/test-adapter.ts";
import { byId, tab, uniqueId, waitFor } from "../core/helpers.ts";

const [origin] = inject("fixtureOrigins");
const key = ["orders", 42] as const;
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});
function readGate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function setup(fetchImpl?: typeof fetch) {
	const test = createTestAdapter();
	const runtime = createRuntime({
		adapters: [pollingAdapter({ fetch: fetchImpl }), test.adapter],
	});
	cleanup.push(() => runtime.dispose());
	function open(options: Partial<SpinetabOptions> = {}) {
		const endpoint = tab(runtime, origin, { scope: "acme", ...options });
		cleanup.push(() => endpoint.client.dispose());
		return endpoint;
	}
	const id = uniqueId("read");
	const url = `/poll/value?id=${id}`;
	const feed = sharedRead<{ n: number }>(url, { key });
	return { open, feed, id, runtime, test };
}

it("shares one HTTP read and one refresh across plain, TanStack and SWR consumers, even when the writer has no feed", async () => {
	const gate = readGate();
	const { open, id, feed, runtime } = setup(async (url, init) => {
		await gate.promise;
		return fetch(url, init);
	});
	const seen: number[][] = [[], [], []];
	for (const values of seen)
		open().client.subscribe(feed, (value) => values.push(value.n));
	const queryClient = new QueryClient();
	const binding = bindQuery(open().client, feed, {
		queryClient,
		queryKey: key,
	});
	const next = vi.fn();
	const off = swrSubscription(open().client, () => feed)("orders", { next });
	const writer = open().client;
	const received = (n: number) =>
		seen.every((values) => values.at(-1) === n) &&
		queryClient.getQueryData<{ n: number }>(key)?.n === n &&
		next.mock.lastCall?.[1].n === n;
	await waitFor(() => runtime.stats().consumers === 5);
	gate.resolve();
	await waitFor(() => received(1));
	await writer.invalidate(key);
	await waitFor(() => received(2));
	expect(seen).toEqual([
		[1, 2],
		[1, 2],
		[1, 2],
	]);
	expect(next).toHaveBeenCalledTimes(2);
	expect((await byId(origin, id)).stats).toMatchObject({
		requests: 2,
		maxInFlight: 1,
	});
	off();
	binding.unsubscribe();
	queryClient.clear();
});

it("matches exact keys within one scope and credential mode without a network feed", async () => {
	const { open, runtime } = setup();
	const writer = open().client;
	const listeners = [
		writer,
		open().client,
		open({ scope: "elsewhere" }).client,
		open({ anonymous: true }).client,
	];
	const calls = listeners.map((client) => {
		const next = vi.fn();
		client.subscribe(invalidations(key), next);
		return next;
	});
	await waitFor(() => runtime.stats().consumers === 4);
	await writer.invalidate(["orders", "42"]);
	await writer.invalidate(["orders"]);
	await writer.invalidate(key);
	await waitFor(() => calls[1]?.mock.calls.length === 1);
	expect(calls.map((next) => next.mock.calls.length)).toEqual([1, 1, 0, 0]);
	await expect(writer.invalidate([Number.NaN])).rejects.toMatchObject({
		code: "unsupported-option",
	});
	expect(() => invalidations([])).toThrow();
});

it("coalesces missed notices until the tab becomes visible", async () => {
	const { open, runtime } = setup();
	const writer = open(),
		reader = open();
	reader.setVisible(false);
	const next = vi.fn();
	reader.client.subscribe(invalidations(key), next);
	await waitFor(() => runtime.stats().consumers === 1);
	await writer.client.invalidate(key);
	await writer.client.invalidate(key);
	expect(next).not.toHaveBeenCalled();
	reader.setVisible(true);
	await waitFor(() => next.mock.calls.length === 1);
	expect(next).toHaveBeenCalledTimes(1);
});

it("defers work when every tab is hidden and catches up missed reads on return", async () => {
	const { open, feed, id } = setup();
	const a = open(),
		b = open();
	const first: number[] = [],
		second: number[] = [];
	a.client.subscribe(feed, (v) => first.push(v.n));
	b.setVisible(false);
	b.client.subscribe(feed, (v) => second.push(v.n));
	await waitFor(() => first.length === 1);
	await a.client.invalidate(key);
	await waitFor(() => first.length === 2);
	expect(second).toEqual([]);
	b.setVisible(true);
	await waitFor(() => second.length === 1);
	expect(second).toEqual([3]);
	a.setVisible(false);
	b.setVisible(false);
	await Promise.all([a.client.invalidate(key), b.client.invalidate(key)]);
	expect((await byId(origin, id)).stats.requests).toBe(3);
	a.setVisible(true);
	await waitFor(() => first.at(-1) === 4);
	expect((await byId(origin, id)).stats.requests).toBe(4);
});

it("fences a read that ignores cancellation and refreshes distinct requests sharing one key", async () => {
	const requests: Array<{
		url: string;
		resolve: (response: Response) => void;
		signal: AbortSignal | null | undefined;
	}> = [];
	const { open, feed } = setup(
		(input, init) =>
			new Promise((resolve) =>
				requests.push({ url: String(input), resolve, signal: init?.signal }),
			),
	);
	const a = open().client;
	const seen: number[] = [],
		separate: number[] = [];
	a.subscribe(feed, (v) => seen.push(v.n));
	a.subscribe(sharedRead<{ n: number }>("/other", { key }), (v) =>
		separate.push(v.n),
	);
	await waitFor(() => requests.length === 2);
	await a.invalidate(key);
	await waitFor(() => requests.length === 4);
	for (const req of requests.slice(2))
		req.resolve(Response.json({ n: req.url.endsWith("/other") ? 3 : 2 }));
	await waitFor(() => seen.length === 1 && separate.length === 1);
	for (const req of requests.slice(0, 2)) {
		expect(req.signal?.aborted).toBe(true);
		req.resolve(Response.json({ n: 1 }));
	}
	await a.invalidate(["unrelated"]);
	expect(seen).toEqual([2]);
	expect(separate).toEqual([3]);
});

it("shares a post-loss recovery read and releases cancelled waiters independently", async () => {
	const gate = readGate();
	const { open, feed, id, test, runtime } = setup(async (url, init) => {
		await gate.promise;
		return fetch(url, init);
	});
	const tabs = [open().client, open().client];
	const recovered: number[] = [];
	for (const client of tabs) {
		const handle = client.subscribe(
			{ adapter: "test", connection: {}, subscription: {} },
			() => {},
		);
		cleanup.push(
			reconcileOnLoss(handle, async ({ signal, continuity }) => {
				const result = await readOnce(client, feed, {
					signal,
					after: continuity.since,
				});
				if (!signal.aborted) recovered.push(result.n);
			}),
		);
	}
	await waitFor(() => test.all()[0]?.consumers.size === 2);
	test.connections[0]?.ctx.setStatus({ state: "connected" });
	test.last().sink.continuity("reconnected");
	await waitFor(() => runtime.stats().consumers === 4);
	const controller = new AbortController();
	const extra = readOnce(open().client, feed, { signal: controller.signal });
	await waitFor(() => runtime.stats().consumers === 5);
	controller.abort();
	gate.resolve();
	await expect(extra).rejects.toMatchObject({ code: "aborted" });
	await waitFor(() => recovered.length === 2);
	expect(recovered).toEqual([1, 1]);
	await waitFor(() => runtime.stats().consumers === 2);
	expect((await byId(origin, id)).stats.requests).toBe(1);
});

it("never delivers a one-shot result into a new scope or after disposal", async () => {
	const requests: Array<(response: Response) => void> = [];
	const { open, feed, runtime } = setup(
		() => new Promise((resolve) => requests.push(resolve)),
	);
	const a = open().client;
	const read = readOnce(a, feed);
	await waitFor(() => requests.length === 1);
	const failed = expect(read).rejects.toMatchObject({ code: "scope-changed" });
	a.setScope("other");
	await failed;
	requests[0]?.(Response.json({ n: 1 }));
	const next = readOnce(a, feed);
	await waitFor(() => requests.length === 2);
	const aborted = expect(next).rejects.toMatchObject({ code: "aborted" });
	a.dispose();
	await aborted;
	requests[1]?.(Response.json({ n: 2 }));
	await waitFor(() => runtime.stats().consumers === 0);
});

it("rejects empty and unsuccessful reads rather than acknowledging recovery", async () => {
	for (const status of [204, 400, 401]) {
		const { open, feed } = setup(async () => new Response(null, { status }));
		await expect(readOnce(open().client, feed)).rejects.toMatchObject({
			code: "upstream-error",
		});
	}
});

it.each([400, 401])(
	"can retry a failed one-shot read immediately after HTTP %i",
	async (status) => {
		let attempt = 0;
		const { open, feed } = setup(async () =>
			++attempt === 1
				? new Response(null, { status })
				: Response.json({ n: 2 }),
		);
		const client = open({ anonymous: true }).client;
		await expect(readOnce(client, feed)).rejects.toMatchObject({
			code: "upstream-error",
		});
		await expect(readOnce(client, feed)).resolves.toEqual({ n: 2 });
	},
);

it("catches an abort during synchronous startup", async () => {
	const { open, feed } = setup();
	const client = open().client;
	const controller = new AbortController();
	client.status.subscribe(() => controller.abort());
	await expect(
		readOnce(client, feed, { signal: controller.signal }),
	).rejects.toMatchObject({ code: "aborted" });
});

it("replays a visibility change during the initial handshake", async () => {
	const { open, feed } = setup();
	const reader = open();
	reader.setVisible(false);
	const next = vi.fn();
	reader.client.subscribe(feed, next);
	reader.setVisible(true);
	await waitFor(() => next.mock.calls.length === 1);
	expect(next.mock.calls[0]?.[0]).toMatchObject({ n: 1 });
});

it.each(["visible", "update"])(
	"fences pre-recovery reads on %s",
	async (mode) => {
		const gate = readGate();
		let reads = 0;
		const { open, feed, runtime } = setup(async () => {
			const n = ++reads;
			if (n === 1) await gate.promise;
			return Response.json({ n });
		});
		const seen: number[] = [];
		open().client.subscribe(feed, () => {});
		await waitFor(() => reads === 1);
		const before = Date.now();
		await waitFor(() => Date.now() > before);
		const b = open();
		b.setVisible(mode !== "visible");
		const after = Date.now();
		const sub = b.client.subscribe(feed, (v) => seen.push(v.n), {
			consumer: { after, eligible: mode === "visible" },
		});
		await waitFor(() => runtime.stats().consumers === 2);
		if (mode === "visible") b.setVisible(true);
		else sub.update({ after, eligible: true });
		await waitFor(() => reads === 2);
		gate.resolve();
		await waitFor(() => seen.length === 1);
		expect(seen).toEqual([2]);
	},
);
