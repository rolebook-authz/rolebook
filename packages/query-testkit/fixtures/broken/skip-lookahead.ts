/**
 * skip-lookahead: the cursor seals the lookahead row instead of the last returned row.
 *
 * Fixture: six documents, ordered by title then key. The actor reads the five in project `p-1`
 * (`d-1` to `d-5`); `d-6` is in project `p-2`. `d-2` and `d-3` share the title "b", so the key
 * breaks the tie, and with pages of two keys they fall on different pages.
 *
 * Each page fetches one extra row to tell `more` from `end`. The mutant puts that extra row in
 * the cursor, so the next page starts after it and the first candidate of every following page is
 * never returned: MISSING_KEY `d-3` on page. The exact traversal stops at its second page, which
 * ends early (PAGE_SHAPE).
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** doc, title, project_id */
const DOCUMENTS: readonly (readonly [string, string, string])[] = [
	["d-4", "d", "p-1"],
	["d-6", "c", "p-2"],
	["d-1", "a", "p-1"],
	["d-5", "e", "p-1"],
	["d-3", "b", "p-1"],
	["d-2", "b", "p-1"],
];

const rows = () =>
	DOCUMENTS.filter((row) => row[2] === "p-1").map(([doc, title]) => ({ sort: title, key: doc }));

/** The cursor seals the last key on the page. */
export function control() {
	return keysetList({ rows });
}

/** The cursor seals the lookahead row. */
export function broken() {
	return keysetList({ rows, cursorAt: "lookahead" });
}

export const example: BrokenExample = {
	name: "skip-lookahead",
	fault: "The continuation skips the row fetched to detect another page.",
	size: 2,
	maxPages: 10,
	expected: [
		{ code: "MISSING_KEY", operation: "page", key: "d-3" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
