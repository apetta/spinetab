import { gql, type TypedDocumentNode } from "@apollo/client";
import { useApolloClient, useMutation, useQuery } from "@apollo/client/react";
import { useEffect, useState } from "react";
import { bindApolloQuery } from "spinetab/apollo";
import { spinetab } from "./live";
import type { Queue } from "./queue-types";

const key = ["queue"] as const;
const QUEUE: TypedDocumentNode<{ queue: Queue }> = gql`
  query Queue { queue { open } }
`;
const ADD: TypedDocumentNode<{ addItem: number }> = gql`
  mutation AddItem { addItem }
`;

export default function QueueView() {
	const apollo = useApolloClient();
	const { data } = useQuery(QUEUE, { fetchPolicy: "cache-only" });
	const [addItem, { loading }] = useMutation(ADD);
	const [problem, setProblem] = useState("");

	useEffect(() => {
		const binding = bindApolloQuery(spinetab, {
			apollo,
			query: QUEUE,
			key,
			url: "/graphql",
			intervalMs: 5000,
			onError: (error) => console.error("Queue refresh failed", error),
		});
		return () => binding.unsubscribe();
	}, [apollo]);

	async function add() {
		setProblem("");
		try {
			await addItem();
		} catch {
			setProblem(
				"Could not confirm the save. Check the queue before retrying.",
			);
			return;
		}
		try {
			await spinetab.invalidate(key);
		} catch {
			setProblem("Saved. The queue will refresh on the next poll.");
		}
	}

	return (
		<>
			<p role="status">{data ? `${data.queue.open} open` : "Loading queue…"}</p>
			<button type="button" disabled={loading} onClick={add}>
				Add item
			</button>
			{problem && <p role="alert">{problem}</p>}
		</>
	);
}
