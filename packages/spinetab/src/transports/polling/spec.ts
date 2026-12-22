import { type HttpReadSpec, normaliseHttpRead } from "../../core/http.ts";
import { resourceId } from "../../core/resource.ts";
import type { ResourceKey } from "../../core/types.ts";
import {
	assertObject,
	isJson,
	refuseCredentialCarriers,
	unsupported,
} from "../../core/validate.ts";
import { refuseQueryCarriers } from "../shared/options.ts";

/**
 * The canonical polling connection: a repeatable HTTP read plus the
 * credential-header policy. `authHeaders` stays absent when unset, so unset,
 * `true` and `false` are three identities; it is never filled in.
 */
export type PollingConnection = HttpReadSpec & {
	authHeaders?: boolean;
	key?: ResourceKey;
};

/**
 * Shared by the page builder and the runtime adapter (version skew). Static
 * headers and URL query names that carry credentials are refused.
 */
export function normalisePollingRead(
	input: unknown,
	path: string,
	adapter: string,
): PollingConnection {
	assertObject(input, path, adapter);
	const { authHeaders, key, ...read } = input;
	const spec: PollingConnection = normaliseHttpRead(read, path, adapter);
	if (key !== undefined) {
		resourceId(key);
		if (spec.body !== undefined && !isJson(spec.body))
			throw unsupported(`${path}.body`, "must contain JSON data.", adapter);
		spec.key = [...(key as ResourceKey)];
	}
	refuseCredentialCarriers(spec.headers, `${path}.headers`, adapter);
	refuseQueryCarriers(spec.url, `${path}.url`, adapter);
	if (authHeaders === undefined) return spec;
	if (typeof authHeaders !== "boolean") {
		throw unsupported(`${path}.authHeaders`, "must be a boolean.", adapter);
	}
	return { ...spec, authHeaders };
}
