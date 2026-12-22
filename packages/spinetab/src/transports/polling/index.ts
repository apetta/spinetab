import { deserialiseError, SpinetabError } from "../../core/errors.ts";
import type {
	ConsumerOptions,
	SpinetabClient,
	Subscription,
} from "../../core/types.ts";
import { assertPositiveInteger, unsupported } from "../../core/validate.ts";
import {
	POLLING_ADAPTER,
	type PollingConsumerOptions,
	type PollingFeed,
} from "./feed.ts";

export {
	POLLING_ADAPTER,
	type PollingConnection,
	type PollingConsumerOptions,
	type PollingFeed,
	type PollingOptions,
	type PollingSubscription,
	polling,
	sharedRead,
} from "./feed.ts";

/** The runtime's bounds on `consumer.intervalMs`, checked on the page too. */
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 86_400_000;

/**
 * Consumer options for `spinetab.subscribe(feed, fn, pollEvery(ms))`. Without
 * them only unkeyed reads poll every 5 000 ms. The interval is checked here,
 * synchronously: an integer from 1 000 to 86 400 000 ms.
 */
export function pollEvery(
	intervalMs: number,
	options: Omit<PollingConsumerOptions, "intervalMs"> = {},
): ConsumerOptions {
	assertPositiveInteger(intervalMs, "pollEvery.intervalMs", {
		min: MIN_INTERVAL_MS,
		max: MAX_INTERVAL_MS,
		adapter: POLLING_ADAPTER,
	});
	return { consumer: { ...options, intervalMs } };
}

/** Turn one shared read into a promise, for example inside reconcileOnLoss. */
export function readOnce<E>(
	client: SpinetabClient,
	feed: PollingFeed<E>,
	options: { signal?: AbortSignal; after?: number } = {},
): Promise<E> {
	return new Promise((resolve, reject) => {
		if (feed.connection.key === undefined)
			throw unsupported("feed", "must be a keyed shared read.");
		const { signal, after } = options;
		let handle: Subscription<E> | undefined;
		let off: (() => void) | undefined;
		let done = false;
		function finish(settle: () => void) {
			if (done) return;
			done = true;
			off?.();
			signal?.removeEventListener("abort", abort);
			handle?.unsubscribe();
			settle();
		}
		function abort() {
			finish(() => reject(new SpinetabError("aborted", "Read cancelled.")));
		}
		if (signal?.aborted) return abort();
		function fail() {
			finish(() =>
				reject(
					new SpinetabError(
						"upstream-error",
						"Shared read did not return a value.",
					),
				),
			);
		}
		handle = client.subscribe(
			{ ...feed.subscription(), scope: client.scope },
			{
				next(value) {
					finish(() => resolve(value));
				},
				error(error) {
					finish(() => reject(deserialiseError(error)));
				},
				complete: fail,
				status({ connection, continuity }) {
					if (
						continuity.state === "gap" ||
						connection.state === "failed" ||
						connection.state === "auth-blocked" ||
						connection.state === "retry-exhausted"
					)
						fail();
				},
			},
			{ consumer: { whileHidden: true, after } },
		);
		if (done) {
			handle.unsubscribe();
			return;
		}
		if (signal?.aborted) return abort();
		if (!handle.status.get().active) return fail();
		off = handle.status.subscribe((status) => {
			if (status.connection.state === "disposed") abort();
		});
		signal?.addEventListener("abort", abort, { once: true });
	});
}
