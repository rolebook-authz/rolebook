/**
 * What the app's server functions answer. A refusal is data, not an error: the browser can then
 * replace what it was showing, and a page rendered on the server can redirect or answer 404
 * instead of failing with 500.
 */
import type { DocumentView } from "./document.ts";
import type { ViewScope } from "./scope.ts";

export interface Organization {
	readonly id: string;
	readonly name: string;
}

export interface Viewer {
	readonly id: string;
	readonly name: string;
	/** The organizations the viewer belongs to now. */
	readonly organizations: readonly Organization[];
	/** Absent when the session has no active organization the viewer still belongs to. */
	readonly scope?: ViewScope;
}

export type Refused = {
	readonly status: "refused";
	readonly reason: "unauthenticated" | "no_organization" | "stale_scope";
};
/** Missing, foreign and forbidden look the same on purpose. */
export type NotFound = { readonly status: "not_found" };

export type DocumentAnswer =
	| { readonly status: "ok"; readonly document: DocumentView }
	| NotFound
	| Refused;

export type PeopleAnswer =
	| {
			readonly status: "ok";
			readonly people: readonly { readonly id: string; readonly name: string }[];
	  }
	| NotFound
	| Refused;
