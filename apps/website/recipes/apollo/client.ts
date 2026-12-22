import { ApolloClient, InMemoryCache } from "@apollo/client";
import { makeLink } from "./link";

export function makeClient() {
	return new ApolloClient({
		cache: new InMemoryCache(),
		link: makeLink(),
	});
}
