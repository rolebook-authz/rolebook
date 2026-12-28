import { baseScopeKey, scopeKey } from "@rolebook/react/core";
import { queryOptions } from "@tanstack/react-query";
import type { DocumentAnswer, PeopleAnswer } from "../shared/answers.ts";
import { DOCUMENT_TYPE } from "../shared/document.ts";
import { type ExpectedScope, expectedScope, type ViewScope } from "../shared/scope.ts";

/** Calls one server function. `getDocument` and `getPeople` both fit. */
export type Load<T> = (options: {
	readonly data: { readonly id: string; readonly expected: ExpectedScope };
	readonly signal: AbortSignal;
}) => Promise<T>;

/**
 * One document as one viewer sees it. The key holds the actor, the organization and the policy
 * version, so two organizations' `launch-plan` are two entries. `expected` makes the server refuse
 * the read if the session has moved on since this view was made, so an answer for one organization
 * is never stored under another's key.
 */
export function documentQuery(load: Load<DocumentAnswer>, scope: ViewScope, id: string) {
	return queryOptions({
		queryKey: ["document", scopeKey(scope, { type: DOCUMENT_TYPE, id })],
		queryFn: ({ signal }) => load({ data: { id, expected: expectedScope(scope) }, signal }),
	});
}

/** The organization's people, for the people allowed to share the document. */
export function peopleQuery(load: Load<PeopleAnswer>, scope: ViewScope, id: string) {
	return queryOptions({
		queryKey: ["people", baseScopeKey(scope), id],
		queryFn: ({ signal }) => load({ data: { id, expected: expectedScope(scope) }, signal }),
	});
}
