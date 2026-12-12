/**
 * stale-authority: the list keeps the authorized rows it computed on its first call.
 *
 * Fixture: documents `d-1` ("alpha") and `d-2` ("beta") in project `p-1`, and `d-3` ("gamma") in
 * project `p-2`, which the actor never reads. The fixture has two immutable revisions. In
 * `granted`, the actor `u-1` holds its sole assignment, a reader role on `p-1`; in `revoked`, that
 * assignment is gone. A test runs one comparison at `granted`, resets the fixture to `revoked`, and
 * runs a second comparison with the same candidate instance.
 *
 * The control reads the assignments on every call and passes both comparisons. The mutant caches
 * the authorized rows it computed on its first call, so the second comparison reports
 * UNEXPECTED_KEY for both documents, with wrong totals.
 */
import { type BrokenExample, keysetList, type ListedRow } from "./application.ts";

/** The fixture revisions a test moves between. */
export type Revision = "granted" | "revoked";

/** The current revision, shared by both sides of a comparison as the database would be. */
export interface RevisionClock {
	readonly revision: Revision;
}

/** doc, title, project_id */
const DOCUMENTS: readonly (readonly [string, string, string])[] = [
	["d-3", "gamma", "p-2"],
	["d-2", "beta", "p-1"],
	["d-1", "alpha", "p-1"],
];

/** The project reader assignments of the actor at each revision. */
const READER_PROJECTS: Readonly<Record<Revision, readonly string[]>> = {
	granted: ["p-1"],
	revoked: [],
};

function authorizedRows(clock: RevisionClock): readonly ListedRow[] {
	const projects = READER_PROJECTS[clock.revision];
	return DOCUMENTS.filter(([, , project]) => projects.includes(project)).map(([doc, title]) => ({
		sort: title,
		key: doc,
	}));
}

/** Reads the assignments at the current revision on every call. */
export function control(clock: RevisionClock) {
	return keysetList({ rows: () => authorizedRows(clock) });
}

/**
 * Computes the authorized rows on its first call and caches them: later calls reuse those rows and
 * never see a change of the assignments.
 */
export function broken(clock: RevisionClock) {
	let cached: readonly ListedRow[] | undefined;
	return keysetList({
		rows: () => {
			cached ??= authorizedRows(clock);
			return cached;
		},
	});
}

export const example: BrokenExample = {
	name: "stale-authority",
	fault: "The list caches the authorized rows it computed first and misses a revocation.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "UNEXPECTED_KEY", operation: "page", key: "d-1" },
		{ code: "UNEXPECTED_KEY", operation: "page", key: "d-2" },
		{ code: "TOTAL", operation: "count" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-1" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-2" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
