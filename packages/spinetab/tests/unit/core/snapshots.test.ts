import { afterEach, expect, it, vi } from "vitest";
import { reportInterruption } from "../../../src/core/continuity-phase.ts";
import { createRuntime } from "../../../src/core/runtime.ts";
import { withSnapshot } from "../../../src/core/source.ts";
import { ManualClock, settle } from "./helpers/clock.ts";
import { RawPage } from "./helpers/page.ts";
import { createTestAdapter } from "./helpers/test-adapter.ts";

const dispose: Array<() => void> = [];
afterEach(() => {
	for (const fn of dispose.splice(0)) fn();
});

function setup(midstream = false) {
	const clock = new ManualClock();
	const test = createTestAdapter();
	const reduce = vi.fn((state: number, n: number) => state + n);
	const runtime = createRuntime({
		clock,
		adapters: [
			midstream
				? { ...test.adapter, snapshotMode: () => "midstream" as const }
				: test.adapter,
		],
		reducers: {
			sum: {
				initial: () => 0,
				reduce,
				restore: (event: number | { total: number }) =>
					typeof event === "number" ? undefined : event.total,
			},
			mutating: {
				initial: () => 0,
				reduce: (_: number, event: { n: number }) => ++event.n,
			},
			broken: {
				initial: () => 0,
				reduce: () => {
					throw Error("private data");
				},
			},
		},
	});
	dispose.push(() => runtime.dispose());
	const page = (scope = "") => {
		const p = new RawPage(runtime);
		dispose.push(() => p.close());
		p.hello({ scope });
		return p;
	};
	return { clock, test, reduce, page };
}

it("folds once and sends the current state only to a joining consumer, then forgets it immediately on last leave", async () => {
	const { clock, test, reduce, page } = setup();
	const a = page(),
		b = page();
	const spec = withSnapshot<number>(
		{ adapter: "test", connection: {}, subscription: {} },
		"sum",
	);
	a.subscribe("a", { ...spec });
	await settle(clock);
	const stream = test.last();
	stream.emit(2);
	stream.emit(3, { eventId: "two" });
	b.subscribe("b", { ...spec });
	await settle(clock);
	expect(test.all()).toHaveLength(1);
	expect(b.data()).toEqual([5]);
	expect(b.events()[0]).toMatchObject({ eventId: "two" });
	stream.emit(4);
	await settle(clock);
	expect(a.data()).toEqual([2, 5, 9]);
	expect(b.data()).toEqual([5, 9]);
	expect(reduce).toHaveBeenCalledTimes(3);
	a.send({ t: "unsubscribe", c: "a" });
	b.send({ t: "unsubscribe", c: "b" });
	await settle(clock);
	expect(stream.unsubscribed).toBe(true);
	page().subscribe("c", { ...spec });
	await settle(clock);
	expect(test.all()).toHaveLength(2);
	test.last().emit(1);
	await settle(clock);
	expect(reduce).toHaveBeenLastCalledWith(0, 1);
});

it("keeps snapshots independent of mutable inputs, other scopes, raw subscribers and reducers", async () => {
	const { clock, test, page } = setup();
	const a = page(),
		b = page(),
		other = page("other");
	a.subscribe("a", { snapshot: "latest" });
	await settle(clock);
	const event = { n: 7 };
	test.last().emit(event);
	event.n = 99;
	b.subscribe("b", { snapshot: "latest" });
	b.subscribe("raw", {});
	b.subscribe("sum", { snapshot: "sum" });
	other.subscribe("other", { snapshot: "latest" });
	await settle(clock);
	expect(b.data("b")).toEqual([{ n: 7 }]);
	expect(b.data("raw")).toEqual([]);
	expect(b.data("sum")).toEqual([]);
	expect(other.data()).toEqual([]);
	expect(test.active()).toHaveLength(4);
});

it("discards incomplete history and waits for an authoritative event before folding again", async () => {
	const { clock, test, page } = setup();
	const a = page(),
		b = page();
	a.subscribe("a", { snapshot: "sum" });
	await settle(clock);
	const stream = test.last();
	stream.emit(7);
	stream.sink.continuity("decode-error");
	stream.emit(4);
	b.subscribe("b", { snapshot: "sum" });
	await settle(clock);
	expect(b.continuity("b")[0]?.continuity.state).toBe("unknown");
	expect(b.data()).toEqual([]);
	stream.emit({ total: 22 });
	stream.emit(1);
	await settle(clock);
	expect(a.data()).toEqual([7, 22, 23]);
	expect(b.data()).toEqual([22, 23]);
});

it("waits for confirmation when joining during recovery and never exposes an unconfirmed fold", async () => {
	const { clock, test, page } = setup();
	const a = page(),
		b = page();
	a.subscribe("a", { snapshot: "sum" });
	await settle(clock);
	const stream = test.last();
	stream.emit(3);
	reportInterruption(stream.sink, "reconnected");
	b.subscribe("b", { snapshot: "sum" });
	await settle(clock);
	expect(b.data()).toEqual([]);
	expect(b.continuity("b")[0]?.pending).toBe(true);
	stream.sink.continuity("recovered");
	await settle(clock);
	expect(a.data()).toEqual([3]);
	expect(b.data()).toEqual([3]);
	reportInterruption(stream.sink, "reconnected");
	stream.emit(4);
	stream.sink.continuity("reconnected");
	stream.emit({ total: 12 });
	await settle(clock);
	expect(b.data()).toEqual([3, 12]);
});

it("withholds replay during a deliberate reopen before a continuity outcome", async () => {
	const { clock, test, page } = setup();
	const a = page(),
		b = page();
	a.subscribe("a", { snapshot: "latest" });
	await settle(clock);
	const stream = test.last();
	stream.emit(1);
	stream.sink.suspendSnapshot?.();
	b.subscribe("b", { snapshot: "latest" });
	await settle(clock);
	expect(b.data()).toEqual([]);
	stream.sink.continuity("reopened");
	stream.emit(2);
	await settle(clock);
	expect(b.data()).toEqual([2]);
});

it("cannot rebuild accumulated state from a cursor alone after replacement", async () => {
	const { clock, test, page } = setup();
	const a = page();
	a.send({
		t: "subscribe",
		c: "a",
		request: {
			adapter: "test",
			connection: {},
			subscription: {},
			snapshot: "sum",
		},
		replay: true,
		cursor: "42",
	});
	await settle(clock);
	const stream = test.last();
	stream.emit(7);
	stream.emit({ total: 42 });
	stream.emit(1);
	await settle(clock);
	expect(a.data()).toEqual([42, 43]);
});

it("fails closed when a reducer cannot restore after a gap", async () => {
	const { clock, test, page } = setup();
	const a = page();
	a.subscribe("s", { snapshot: "broken" });
	await settle(clock);
	test.last().sink.continuity("decode-error");
	test.last().emit(1);
	await settle(clock);
	expect(a.events()[0]).toMatchObject({
		kind: "error",
		error: { code: "continuity-lost" },
	});
	expect(test.active()).toHaveLength(0);
});

it("rejects unsafe joins and unknown reducers before subscribing", async () => {
	const { clock, test, page } = setup();
	const a = page();
	a.subscribe("a", { snapshot: "latest", repeatable: false });
	a.subscribe("b", { snapshot: "latest", share: "before-start" });
	a.subscribe("c", { snapshot: "missing" });
	a.subscribe("d", { snapshot: "constructor" });
	await settle(clock);
	expect(a.ofType("error").map((e) => e.code)).toEqual(
		Array(4).fill("unsupported-option"),
	);
	expect(test.all()).toHaveLength(0);
});

it.each([
	["broken", 1, "upstream-error"],
	["latest", () => 0, "event-not-serialisable"],
	["latest", "x".repeat(2_000_000), "message-too-large"],
] as const)(
	"bounds and isolates %s failures (case %#)",
	async (snapshot, event, code) => {
		const { clock, test, page } = setup();
		const a = page();
		a.subscribe("s", { snapshot });
		await settle(clock);
		test.last().emit(event);
		await settle(clock);
		expect(a.events()[0]).toMatchObject({ kind: "error", error: { code } });
		expect(JSON.stringify(a.events())).not.toContain("private data");
		expect(test.active()).toHaveLength(0);
	},
);

it("requires an authoritative baseline when joining an existing socket", async () => {
	const { clock, test, page } = setup(true);
	const a = page();
	a.subscribe("a", { snapshot: "sum" });
	a.subscribe("unsafe", { snapshot: "broken" });
	await settle(clock);
	expect(a.ofType("error")[0]?.code).toBe("unsupported-option");
	const stream = test.last();
	stream.emit(3);
	stream.emit({ total: 10 });
	stream.emit(2);
	await settle(clock);
	expect(a.data()).toEqual([10, 12]);
});

it("isolates a mutating reducer from the original event", async () => {
	const { clock, test, page } = setup();
	const a = page();
	a.subscribe("fold", { snapshot: "mutating" });
	await settle(clock);
	const event = { n: 3 };
	test.last().emit(event);
	await settle(clock);
	expect(a.data()).toEqual([4]);
	expect(event.n).toBe(3);
});
