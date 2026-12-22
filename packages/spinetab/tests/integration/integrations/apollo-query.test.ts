import { createServer } from "node:http";
import {
	ApolloClient,
	ApolloLink,
	gql,
	InMemoryCache,
	type TypedDocumentNode,
} from "@apollo/client";
import { buildSchema, graphql } from "graphql";
import { afterEach, expect, it, vi } from "vitest";
import { createRuntime } from "../../../src/core/runtime.ts";
import { bindApolloQuery } from "../../../src/integrations/apollo/index.ts";
import { pollingAdapter } from "../../../src/transports/polling/runtime.ts";
import { tab, waitFor } from "../core/helpers.ts";

const key = ["item", 42] as const;
const query: TypedDocumentNode<
	{ item: { id: number; count: number } },
	{ id: number }
> = gql`
	query Item($id:Int!) { item(id:$id){id count} }
`;
const variables = { id: 42 };
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const stop of cleanup.splice(0).reverse()) stop();
});

function setup(url: string, fetchImpl?: typeof fetch) {
	const runtime = createRuntime({
		adapters: [pollingAdapter({ fetch: fetchImpl })],
	});
	cleanup.push(() => runtime.dispose());
	return (onCallbackError?: (error: unknown) => void) => {
		const { client } = tab(runtime, new URL(url).origin, {
			anonymous: true,
			onCallbackError,
		});
		const apollo = new ApolloClient({
			cache: new InMemoryCache(),
			link: ApolloLink.empty(),
		});
		cleanup.push(() => {
			apollo.stop();
			client.dispose();
		});
		return { client, options: { apollo, url, key, variables, query } };
	};
}

it("runs one real query per interval, updates five Apollo caches on save and leaves cache observers local", async () => {
	const schema = buildSchema(
		"type Item { id:Int!, count:Int! } type Query { item(id:Int!):Item! }",
	);
	let count = 0;
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { query, variables } = JSON.parse(body);
		const result = await graphql({
			schema,
			source: query,
			variableValues: variables,
			rootValue: {
				item: async ({ id }: { id: number }) => {
					const value = ++count;
					await new Promise((resolve) => setTimeout(resolve, 100));
					return { id, count: value };
				},
			},
		});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(result));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => server.close());
	const address = server.address();
	if (!address || typeof address === "string") throw Error("No server port");
	const open = setup(`http://127.0.0.1:${address.port}/graphql`);
	const readers = Array.from({ length: 5 }, () => {
		const { client, options } = open();
		const seen: number[] = [];
		const observer = options.apollo
			.watchQuery({ query, variables, fetchPolicy: "cache-only" })
			.subscribe((result) => {
				if (result.dataState === "complete") seen.push(result.data.item.count);
			});
		cleanup.push(() => observer.unsubscribe());
		const binding = bindApolloQuery(client, { ...options, intervalMs: 1000 });
		cleanup.push(() => binding.unsubscribe());
		return { client, seen, apollo: options.apollo };
	});
	await waitFor(() => readers.every((r) => r.seen.includes(1)));
	expect(count).toBe(1);
	await readers[0]?.client.invalidate(key);
	await waitFor(() => readers.every((r) => r.seen.includes(2)));
	expect(count).toBe(2);
	await waitFor(() => readers.every((r) => r.seen.includes(3)));
	expect(count).toBe(3);
	for (const reader of readers) {
		expect(reader.seen).toEqual([1, 2, 3]);
		expect(reader.apollo.readQuery({ query, variables })?.item).toMatchObject({
			id: 42,
			count: 3,
		});
	}
});

it("keeps variables separate and refuses partial results, mutations and subscriptions", async () => {
	const requests = vi.fn(async (_input: unknown, init?: RequestInit) => {
		const { variables } = JSON.parse(String(init?.body));
		return Response.json(
			variables.id === 42
				? { data: { item: null }, errors: [{ message: "Unavailable" }] }
				: {
						data: { item: { id: variables.id, count: 7, __typename: "Item" } },
					},
		);
	});
	const { client, options } = setup(
		"https://api.example.test/graphql",
		requests,
	)();
	const onError = vi.fn();
	const a = bindApolloQuery(client, { ...options, onError });
	const b = bindApolloQuery(client, { ...options, variables: { id: 9 } });
	await waitFor(
		() =>
			onError.mock.calls.length === 1 &&
			options.apollo.readQuery({ query, variables: { id: 9 } })?.item.count ===
				7,
	);
	expect(requests).toHaveBeenCalledTimes(2);
	expect(options.apollo.readQuery({ query, variables })).toBeNull();
	expect(onError.mock.calls[0]?.[0].message).toContain("Unavailable");
	for (const document of [
		gql`mutation Save { save }`,
		gql`subscription Live { count }`,
		gql`query A { a } query B { b }`,
	]) {
		expect(() =>
			bindApolloQuery(client, { ...options, query: document }),
		).toThrow(/single GraphQL query/);
	}
	for (const document of [
		gql`query Local { item @client }`,
		gql`query Deferred { ... @defer { item } }`,
		gql`query Streamed { items @stream }`,
	]) {
		expect(() =>
			bindApolloQuery(client, { ...options, query: document }),
		).toThrow(/complete server query/);
	}
	a.unsubscribe();
	b.unsubscribe();
});

it("leaves a seeded cache untouched when a selected field is missing", async () => {
	const { client, options } = setup(
		"https://api.example.test/graphql",
		async () =>
			Response.json({ data: { item: { __typename: "Item", id: 42 } } }),
	)();
	const onError = vi.fn();
	const data = { item: { __typename: "Item", id: 42, count: 7 } };
	options.apollo.writeQuery({ query, variables, data });
	const write = vi.spyOn(options.apollo, "writeQuery");
	const binding = bindApolloQuery(client, { ...options, onError });
	await waitFor(() => onError.mock.calls.length > 0);
	expect(onError.mock.calls[0]?.[0].code).toBe("protocol-error");
	expect(write).not.toHaveBeenCalled();
	expect(options.apollo.readQuery({ query, variables })?.item.count).toBe(7);
	binding.unsubscribe();
});

it("uses serialised wire variables and respects aliases, lists, fragments and conditional fields", async () => {
	const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
		Response.json({
			data: { items: [{ __typename: "Item", value: 7 }, null] },
		}),
	);
	const { client, options } = setup(
		"https://api.example.test/graphql",
		fetch,
	)();
	const document = gql`query Values($id:Int!,$show:Boolean=false){items(id:$id){ ...Details }} fragment Details on Item { value:count extra @include(if:$show) }`;
	vi.spyOn(options.apollo.cache, "serializeVariables").mockImplementation(
		(_doc, vars) => ({ ...vars, id: 9 }),
	);
	const binding = bindApolloQuery(client, { ...options, query: document });
	await waitFor(
		() => options.apollo.readQuery({ query: document, variables }) !== null,
	);
	expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).variables).toEqual({
		id: 9,
	});
	binding.unsubscribe();
});

it("keeps GraphQL error text out of automatic reports", async () => {
	const report = vi.fn();
	const { client, options } = setup(
		"https://api.example.test/graphql",
		async () => Response.json({ errors: [{ message: "private text" }] }),
	)(report);
	const binding = bindApolloQuery(client, options);
	await waitFor(() => report.mock.calls.length > 0);
	expect(report.mock.calls[0]?.[0].message).not.toContain("private text");
	expect(report.mock.calls[0]?.[0].code).toBe("upstream-error");
	binding.unsubscribe();
});

it("reports a stopped oversized delivery once", async () => {
	const { client, options } = setup(
		"https://api.example.test/graphql",
		async () => Response.json({ data: { values: Array(40000).fill(0) } }),
	)();
	const onError = vi.fn();
	const binding = bindApolloQuery(client, {
		...options,
		query: gql`query Values{values}`,
		onError,
	});
	await waitFor(() => onError.mock.calls.length > 0);
	expect(onError).toHaveBeenCalledTimes(1);
	expect(onError.mock.calls[0]?.[0].code).toBe("message-too-large");
	binding.unsubscribe();
});
