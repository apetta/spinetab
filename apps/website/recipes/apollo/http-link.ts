import { HttpLink } from "@apollo/client";

export function makeLink() {
	return new HttpLink({ uri: "/graphql" });
}
