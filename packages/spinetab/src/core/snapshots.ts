import { SpinetabError, unsupported } from "./errors.ts";
import { estimateBytes } from "./estimate.ts";

/** A synchronous worker-local fold. Only complete states are delivered. */
export interface SnapshotReducer<State, Event> {
	initial(): State;
	reduce(state: State, event: Event): State;
	/** Rebuild from an authoritative event after loss. Return undefined for a delta. */
	restore?(event: Event): State | undefined;
}

export type SnapshotReducers = Readonly<
	Record<string, SnapshotReducer<unknown, unknown>>
>;

export interface SnapshotValue {
	data: unknown;
	eventId?: string;
	event?: string;
}

/** One bounded value per live upstream. Never retain a mutable adapter payload. */
export function snapshotStore(
	name: string,
	reducers: SnapshotReducers | undefined,
	limit: number,
	midstream = false,
) {
	const reducer =
		name === "latest"
			? undefined
			: reducers && Object.hasOwn(reducers, name)
				? reducers[name]
				: undefined;
	if (
		name !== "latest" &&
		(!reducer ||
			typeof reducer.initial !== "function" ||
			typeof reducer.reduce !== "function")
	)
		throw unsupported(
			"request.snapshot",
			"must name a registered worker reducer or latest.",
		);
	let value: SnapshotValue | undefined;
	if (midstream && reducer && !reducer.restore)
		throw unsupported(
			"request.snapshot",
			"a shared socket reducer needs restore() to establish its initial state.",
		);
	let lost = midstream && !!reducer;
	return {
		pending: false,
		get value() {
			return value;
		},
		get lost() {
			return lost;
		},
		reset() {
			value = undefined;
			lost = true;
		},
		push(
			event: unknown,
			meta?: { eventId?: string; event?: string },
		): SnapshotValue | undefined {
			let data: unknown = event;
			if (reducer) {
				// A protocol may deliver one decoded object to several sinks.
				try {
					event = structuredClone(event);
				} catch {
					throw new SpinetabError(
						"event-not-serialisable",
						"Reducer input must be cloneable.",
					);
				}
				if (lost && !reducer.restore)
					throw new SpinetabError(
						"continuity-lost",
						"An authoritative snapshot is required after interruption.",
					);
				try {
					if (lost) {
						data = reducer.restore?.(event);
						if (data === undefined) return;
					} else {
						data = reducer.reduce(
							value ? value.data : reducer.initial(),
							event,
						);
					}
				} catch {
					throw new SpinetabError(
						lost ? "continuity-lost" : "upstream-error",
						lost
							? "The worker could not restore the snapshot after interruption."
							: "The worker snapshot reducer failed.",
					);
				}
			}
			const next = {
				data,
				...(meta?.eventId === undefined ? {} : { eventId: meta.eventId }),
				...(meta?.event === undefined ? {} : { event: meta.event }),
			};
			let copy: SnapshotValue;
			try {
				copy = structuredClone(next);
			} catch {
				throw new SpinetabError(
					"event-not-serialisable",
					"Snapshot must be cloneable.",
				);
			}
			// Measure exactly what is retained, including the resolved values of getters.
			const bytes = estimateBytes(copy);
			if (bytes === undefined)
				throw new SpinetabError(
					"event-not-serialisable",
					"Snapshot must be cloneable.",
				);
			if (bytes > limit)
				throw new SpinetabError(
					"message-too-large",
					"Snapshot exceeds the runtime message limit.",
				);
			value = copy;
			lost = false;
			return value;
		},
	};
}
