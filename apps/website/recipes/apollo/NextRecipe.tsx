"use client";

import {
	ApolloClient,
	ApolloNextAppProvider,
	InMemoryCache,
} from "@apollo/client-integration-nextjs";
import { makeLink } from "./link";
import Queue from "./Queue";

function makeClient() {
	return new ApolloClient({
		cache: new InMemoryCache(),
		link: makeLink(),
	});
}

export default function Recipe() {
	return (
		<ApolloNextAppProvider makeClient={makeClient}>
			<Queue />
		</ApolloNextAppProvider>
	);
}
