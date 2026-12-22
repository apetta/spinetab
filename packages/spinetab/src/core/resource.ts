import { unsupported } from "./errors.ts";
import type { ResourceKey, SubscriptionRequest } from "./types.ts";

export const INVALIDATIONS = "spinetab:invalidations";

/** A small unambiguous tuple, never a replacement for the request identity. */
export function resourceId(key: unknown): string {
	if (!Array.isArray(key) || !key.length || key.length > 64)
		throw unsupported("key", "must contain between 1 and 64 parts.");
	for (const part of key) {
		if (
			typeof part !== "string" &&
			!Number.isFinite(part) &&
			typeof part !== "boolean" &&
			part !== null
		)
			throw unsupported(
				"key",
				"must contain only strings, finite numbers, booleans or null.",
			);
	}
	const id = JSON.stringify([...key]);
	if (id.length > 2048) throw unsupported("key", "is too long.");
	return id;
}

/** Observe exact-key invalidations, including those issued by this tab. */
export function invalidations(key: ResourceKey): SubscriptionRequest<null> {
	resourceId(key);
	return { adapter: INVALIDATIONS, connection: {}, subscription: [...key] };
}
