/**
 * collapse-presence: the list treats a missing fact as a present null.
 *
 * Fixture: unassigned tickets are readable, that is, tickets whose `ownerId` fact does not exist.
 * The table stores the owner in a nullable `owner_id` with a separate `has_owner` presence flag:
 * `t-1` ("alpha") has no owner fact, `t-2` ("beta") has a present null owner and `t-3` ("gamma")
 * a non-null owner. The point endpoint grants `t-1` only: a present null still exists.
 *
 * The mutant reads only `owner_id`, so every row has an owner fact, null or not, and no row
 * qualifies: MISSING_KEY `t-1` on page and wrong totals. The exact traversal stops at its empty
 * first page (PAGE_SHAPE), which suppresses its missing keys.
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** ticket, subject, owner_id, has_owner */
type Ticket = readonly [ticket: string, subject: string, owner: string | null, hasOwner: boolean];

const TICKETS: readonly Ticket[] = [
	["t-3", "gamma", "u-2", true],
	["t-2", "beta", null, true],
	["t-1", "alpha", null, false],
];

const listed = (rows: readonly Ticket[]) =>
	rows.map(([ticket, subject]) => ({ sort: subject, key: ticket }));

/** `WHERE NOT has_owner`: the owner fact is absent. */
export function control() {
	return keysetList({ rows: () => listed(TICKETS.filter((row) => !row[3])) });
}

/**
 * The fact is taken to be the `owner_id` column itself, which every row has, so "absent" never
 * holds. Absence and a present null collapse into one state.
 */
export function broken() {
	const ownerFactPresent = (row: Ticket) => row[2] !== undefined;
	return keysetList({ rows: () => listed(TICKETS.filter((row) => !ownerFactPresent(row))) });
}

export const example: BrokenExample = {
	name: "collapse-presence",
	fault: "The list cannot tell a missing owner fact from a present null owner.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "MISSING_KEY", operation: "page", key: "t-1" },
		{ code: "TOTAL", operation: "count" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
