/**
 * count-join-duplicates: a join with the share table counts a document once per matching share.
 *
 * Fixture: documents shared through a share table, ordered by title then key. The actor `u-1`
 * belongs to team `team-1`. `d-1` ("alpha") is shared with both `u-1` and `team-1`, so two share
 * rows match it; `d-2` ("beta") is shared with `u-1` only; `d-3` ("gamma") only with an unrelated
 * user, `u-7`. The point endpoint grants `d-1` and `d-2`.
 *
 * `brokenCount` pages with a semi-join (`EXISTS`) but counts the plain join: TOTAL on count and on
 * pageWithTotal. `broken` also pages the plain join and so returns `d-1` twice: DUPLICATE as well.
 */
import { type BrokenExample, keysetList, type ListedRow } from "./application.ts";

/** doc, title */
const DOCUMENTS: readonly (readonly [string, string])[] = [
	["d-3", "gamma"],
	["d-2", "beta"],
	["d-1", "alpha"],
];

/** doc, shared with */
const SHARES: readonly (readonly [string, string])[] = [
	["d-1", "u-1"],
	["d-2", "u-1"],
	["d-1", "team-1"],
	["d-3", "u-7"],
];

/** The actor and its teams. */
const PRINCIPALS = ["u-1", "team-1"];

const listed = ([doc, title]: readonly [string, string]): ListedRow => ({ sort: title, key: doc });

/** `documents JOIN shares ON shares.doc = documents.doc WHERE shares.principal IN (...)` */
const joined = () =>
	DOCUMENTS.flatMap((document) =>
		SHARES.filter(([doc, principal]) => doc === document[0] && PRINCIPALS.includes(principal)).map(
			() => listed(document),
		),
	);

/** `documents WHERE EXISTS (SELECT 1 FROM shares WHERE ...)` */
const semiJoined = () =>
	DOCUMENTS.filter((document) =>
		SHARES.some(([doc, principal]) => doc === document[0] && PRINCIPALS.includes(principal)),
	).map(listed);

/** Pages and counts the semi-join. */
export function control() {
	return keysetList({ rows: semiJoined });
}

/** Pages the semi-join but counts the plain join. */
export function brokenCount() {
	return keysetList({ rows: semiJoined, count: () => joined().length });
}

/** Pages and counts the plain join. */
export function broken() {
	return keysetList({ rows: joined });
}

export const example: BrokenExample = {
	name: "count-join-duplicates",
	fault: "The list joins the share table without collapsing several matching shares.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "DUPLICATE", operation: "page", key: "d-1" },
		{ code: "TOTAL", operation: "count" },
		{ code: "DUPLICATE", operation: "pageWithTotal", key: "d-1" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};

/** The findings of `brokenCount` under the same fixture. */
export const expectedCount: BrokenExample["expected"] = [
	{ code: "TOTAL", operation: "count" },
	{ code: "TOTAL", operation: "pageWithTotal" },
];
