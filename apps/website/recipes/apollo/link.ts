import { HttpLink } from "@apollo/client";
import { spinetabSplit } from "spinetab/apollo";
import { endpoint } from "./endpoint";
import { spinetab } from "./live";

export function makeLink() {
	return spinetabSplit(spinetab, endpoint, new HttpLink({ uri: "/graphql" }), {
		reconcile: "latest",
	});
}
