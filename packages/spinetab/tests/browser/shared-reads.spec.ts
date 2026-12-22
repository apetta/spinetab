import { expect, type Page, test } from "@playwright/test";
import {
	openHarness,
	polling,
	setFault,
	uid,
	type HarnessWindow as W,
	waitForEvents,
} from "../fixtures/harness/src/browser-helpers";

async function create(page: Page) {
	await page.evaluate(() =>
		(window as unknown as W).harness.create({
			sharing: "require",
			anonymous: true,
		}),
	);
	await expect
		.poll(() =>
			page.evaluate(() => (window as unknown as W).harness.status().mode),
		)
		.toBe("shared");
}
const events = (page: Page) =>
	page.evaluate(() => (window as unknown as W).harness.events("feed"));

test("five tabs share one keyed read and one refresh from a save", async ({
	context,
	request,
}) => {
	const id = uid("shared");
	const pages = await Promise.all(
		Array.from({ length: 5 }, () => openHarness(context)),
	);
	await Promise.all(pages.map(create));
	await setFault(request, "delay-ms", { id, ms: 500 });
	try {
		await Promise.all(
			pages.map((page) =>
				page.evaluate(
					(id) =>
						(window as unknown as W).harness.subscribe(
							"feed",
							{ url: `/poll/value?id=${id}`, key: ["items", id] },
							{ whileHidden: true },
						),
					id,
				),
			),
		);
		await Promise.all(pages.map((page) => waitForEvents(page, "feed", 1)));
		expect((await polling(request, id)).stats.requests).toBe(1);
		await pages[2]?.evaluate(
			(id) => (window as unknown as W).harness.invalidate(["items", id]),
			id,
		);
		await Promise.all(pages.map((page) => waitForEvents(page, "feed", 2)));
		const histories = await Promise.all(pages.map(events));
		const ids = new Set(histories.flat().map((event) => event.runtimeId));
		expect(ids.size).toBe(1);
		expect(ids.has(undefined)).toBe(false);
		for (const history of histories)
			expect(history.map((event) => (event.data as { n: number }).n)).toEqual([
				1, 2,
			]);
		expect((await polling(request, id)).stats).toMatchObject({
			requests: 2,
			completed: 2,
			maxInFlight: 1,
		});
	} finally {
		await setFault(request, "delay-ms", null);
	}
});

test("a replaced worker re-reads once and accepts further invalidations", async ({
	context,
	request,
}) => {
	const id = uid("recovery");
	const page = await openHarness(
		context,
		"heartbeat=1000&probe=1000&handshake=2000",
	);
	await create(page);
	await page.evaluate(
		(id) =>
			(window as unknown as W).harness.subscribe(
				"feed",
				{
					url: `/poll/value?id=${id}`,
					key: ["item", id],
				},
				{ whileHidden: true },
				{},
				true,
			),
		id,
	);
	await waitForEvents(page, "feed", 1);
	const [before] = await events(page);
	await page.evaluate(() => (window as unknown as W).harness.crashWorker());
	await waitForEvents(page, "feed", 2, 20_000);
	const [, after] = await events(page);
	expect(
		await page.evaluate(() =>
			(window as unknown as W).harness.continuity("feed"),
		),
	).toMatchObject({ state: "continuous", reason: "reconciled" });
	expect(after?.runtimeId).toBeDefined();
	expect(after?.runtimeId).not.toBe(before?.runtimeId);
	await page.evaluate(
		(id) => (window as unknown as W).harness.invalidate(["item", id]),
		id,
	);
	await waitForEvents(page, "feed", 3);
	expect((await events(page)).map((e) => (e.data as { n: number }).n)).toEqual([
		1, 2, 3,
	]);
	expect((await polling(request, id)).stats.requests).toBe(3);
});

test("a second tab joins an accumulated SSE snapshot and follows new ticks on the original stream", async ({
	context,
	request,
}) => {
	const run = uid("snapshot");
	const a = await openHarness(context);
	const b = await openHarness(context);
	await Promise.all([create(a), create(b)]);
	const join = (page: Page, raw = false) =>
		page.evaluate(
			({ run, raw }) =>
				(window as unknown as W).harness.subscribe("feed", {
					adapter: "sse",
					connection: {
						url: `/sse/ticks?run=${run}&rate=180`,
						decoder: "ticks",
					},
					subscription: { event: "tick" },
					...(raw ? {} : { snapshot: "ticks" }),
				}),
			{ run, raw },
		);
	await join(a);
	await waitForEvents(a, "feed", 3);
	await join(b);
	await waitForEvents(b, "feed", 2);
	const joined = await events(b);
	const first = joined[0]?.data as number[];
	expect(first.length).toBeGreaterThanOrEqual(3);
	expect(first.slice(0, 3)).toEqual([1, 2, 3]);
	expect(joined[1]?.data).toEqual([...first, first.length + 1]);
	await waitForEvents(a, "feed", first.length + 1);
	const original = await events(a);
	expect(original[first.length - 1]).toMatchObject({
		data: first,
		runtimeId: joined[0]?.runtimeId,
	});
	expect(original[first.length]?.data).toEqual(joined[1]?.data);
	expect(
		(await (await request.get(`/sse/counters?run=${run}`)).json()).requests,
	).toHaveLength(1);
	// Rejoin before the idle timeout. The discarded fold's cursor is invalid.
	for (const page of [a, b])
		await page.evaluate(() =>
			(window as unknown as W).harness.unsubscribe("feed"),
		);
	await expect
		.poll(
			async () =>
				(await (await request.get(`/sse/counters?run=${run}`)).json()).active,
		)
		.toBe(0);
	// A raw subscriber cannot supply the missing start of a new fold.
	await join(b, true);
	await waitForEvents(b, "feed", 3);
	await join(a);
	await waitForEvents(a, "feed", 1);
	expect((await events(a))[0]?.data).toEqual([1]);
	expect(
		(await (await request.get(`/sse/counters?run=${run}`)).json()).requests.at(
			-1,
		).lastEventId,
	).toBeNull();
});
