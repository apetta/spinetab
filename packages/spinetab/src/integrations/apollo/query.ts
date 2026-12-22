import type {
	ApolloClient,
	OperationVariables,
	TypedDocumentNode,
} from "@apollo/client";
import { CombinedGraphQLErrors } from "@apollo/client/errors";
import { isQueryOperation, print } from "@apollo/client/utilities";
import type { DocumentNode, SelectionSetNode } from "graphql";
import { deserialiseError, SpinetabError } from "../../core/errors.ts";
import { reconcileLatest } from "../../core/reconcile.ts";
import type {
	ResourceKey,
	SpinetabClient,
	SubscriptionStatus,
} from "../../core/types.ts";
import { isJson, isPlainObject, unsupported } from "../../core/validate.ts";
import type {
	GraphqlResult,
	VariablesField,
} from "../../protocols/graphql/types.ts";
import {
	type PollingOptions,
	sharedRead,
} from "../../transports/polling/feed.ts";

export type ApolloQueryOptions<
	Data,
	Variables extends OperationVariables,
> = VariablesField<NoInfer<Variables>> &
	Pick<
		PollingOptions,
		"url" | "headers" | "authHeaders" | "credentials" | "timeoutMs"
	> & {
		apollo: ApolloClient;
		query: TypedDocumentNode<Data, Variables>;
		key: ResourceKey;
		intervalMs?: number;
		whileHidden?: boolean;
		onError?(error: Error): void;
		onStatus?(status: SubscriptionStatus): void;
	};

/**
 * Share a complete JSON query over HTTP. Use cache-only observers in the page.
 * The application retains its own Apollo client, links, mutations and cache.
 */
export function bindApolloQuery<Data, Variables extends OperationVariables>(
	client: SpinetabClient,
	options: ApolloQueryOptions<Data, Variables>,
) {
	const {
		apollo,
		variables,
		key,
		url,
		intervalMs,
		whileHidden,
		onError,
		onStatus,
	} = options;
	function assertQuery(document: typeof options.query) {
		const operations = document.definitions.filter(
			(def) => def.kind === "OperationDefinition",
		);
		if (operations.length !== 1 || !isQueryOperation(document))
			throw unsupported("query", "must be a single GraphQL query.");
	}
	assertQuery(options.query);
	const query = apollo.documentTransform.transformDocument(options.query);
	if (query !== options.query) assertQuery(query);
	// Walk each definition once, including named fragments. No GraphQL runtime in the page entry.
	function checkSelections(set: SelectionSetNode) {
		for (const selection of set.selections) {
			if (
				selection.directives?.some(({ name }) =>
					[
						"client",
						"defer",
						"stream",
						"export",
						"connection",
						"nonreactive",
						"unmask",
					].includes(name.value),
				)
			)
				throw unsupported("query", "requires a complete server query.");
			if ("selectionSet" in selection && selection.selectionSet)
				checkSelections(selection.selectionSet);
		}
	}
	for (const definition of query.definitions) {
		if ("selectionSet" in definition) checkSelections(definition.selectionSet);
	}
	if (
		variables !== undefined &&
		(!isPlainObject(variables) || !isJson(variables))
	)
		throw unsupported("variables", "must contain plain JSON data.");
	const inputs = variables === undefined ? {} : structuredClone(variables);
	const wire = apollo.cache.serializeVariables(query, inputs);
	if (!isPlainObject(wire) || !isJson(wire))
		throw unsupported("variables", "must serialise to plain JSON data.");
	const complete = checkResult(apollo, query, wire);
	const feed = sharedRead<GraphqlResult<Data>>(url, {
		key,
		method: "POST",
		headers: { ...options.headers, "content-type": "application/json" },
		body: { query: print(query), variables: wire },
		credentials: options.credentials,
		authHeaders: options.authHeaders,
		timeoutMs: options.timeoutMs,
	});
	const fail = (error: Error) => {
		if (onError) onError(error);
		else throw error;
	};
	let reportedGap: SubscriptionStatus["continuity"] | undefined;
	let latest: ReturnType<typeof reconcileLatest> | undefined;
	const subscription = client.subscribe(
		{ ...feed.subscription(), scope: client.scope },
		{
			next(result) {
				if (Array.isArray(result?.errors) && result.errors.length) {
					if (onError)
						onError(new CombinedGraphQLErrors({ errors: result.errors }));
					else
						throw new SpinetabError(
							"upstream-error",
							"GraphQL query returned errors.",
						);
					return;
				}
				if (
					!isPlainObject(result) ||
					!isPlainObject(result.data) ||
					result.hasNext === true ||
					!complete(result.data) ||
					(result.errors !== undefined && !Array.isArray(result.errors))
				) {
					fail(
						new SpinetabError(
							"protocol-error",
							"Expected a complete GraphQL query result.",
						),
					);
					return;
				}
				try {
					apollo.writeQuery({
						query,
						variables: inputs,
						data: result.data,
						overwrite: true,
					});
				} catch (error) {
					if (onError && error instanceof Error) onError(error);
					else
						throw new SpinetabError(
							"protocol-error",
							"Could not write the query result to Apollo.",
						);
					return;
				}
				latest?.onEvent();
			},
			error(error) {
				if (!onError) throw error;
				onError(deserialiseError(error));
			},
			status(status) {
				onStatus?.(status);
				const loss = status.continuity;
				if (
					loss !== reportedGap &&
					loss.state === "gap" &&
					(loss.reason === "message-too-large" ||
						loss.reason === "event-not-serialisable")
				) {
					reportedGap = loss;
					fail(
						new SpinetabError(loss.reason, "Shared query delivery stopped."),
					);
				}
				if (status.connection.state === "failed")
					fail(new SpinetabError("upstream-error", "Shared query failed."));
			},
		},
		{ consumer: { intervalMs, whileHidden } },
	);
	latest = reconcileLatest(subscription);
	return {
		subscription,
		unsubscribe() {
			latest?.stop();
			subscription.unsubscribe();
		},
	};
}

/** Check the response itself. Reading the cache could fill missing fields from an older result. */
function checkResult(
	apollo: ApolloClient,
	query: DocumentNode,
	variables: Record<string, unknown>,
) {
	const operation = query.definitions.find(
		(d) => d.kind === "OperationDefinition",
	);
	const fragments = new Map(
		query.definitions
			.filter((d) => d.kind === "FragmentDefinition")
			.map((d) => [d.name.value, d]),
	);
	const flags = new Map<string, unknown>();
	for (const def of operation?.variableDefinitions ?? []) {
		if (def.defaultValue?.kind === "BooleanValue")
			flags.set(def.variable.name.value, def.defaultValue.value);
	}
	for (const [key, value] of Object.entries(variables)) flags.set(key, value);
	function matches(
		set: SelectionSetNode,
		value: unknown,
		root = false,
	): boolean {
		if (value === null) return true;
		if (Array.isArray(value)) return value.every((item) => matches(set, item));
		if (!isPlainObject(value)) return false;
		return set.selections.every((selection) => {
			for (const directive of selection.directives ?? []) {
				const name = directive.name.value;
				if (name !== "skip" && name !== "include") continue;
				const arg = directive.arguments?.find(
					(a) => a.name.value === "if",
				)?.value;
				const flag =
					arg?.kind === "Variable"
						? flags.get(arg.name.value)
						: arg?.kind === "BooleanValue"
							? arg.value
							: undefined;
				if (typeof flag !== "boolean") return false;
				if (flag === (name === "skip")) return true;
			}
			if (selection.kind === "Field") {
				const key = selection.alias?.value ?? selection.name.value;
				return (
					Object.hasOwn(value, key) &&
					(!selection.selectionSet ||
						matches(selection.selectionSet, value[key]))
				);
			}
			const fragment =
				selection.kind === "FragmentSpread"
					? fragments.get(selection.name.value)
					: selection;
			if (!fragment) return false;
			if (!root && fragment.typeCondition) {
				if (typeof value.__typename !== "string") return false;
				if (!apollo.cache.fragmentMatches(fragment, value.__typename))
					return true;
			}
			return matches(fragment.selectionSet, value, root);
		});
	}
	return (data: unknown) =>
		!!operation && matches(operation.selectionSet, data, true);
}
