/**
 * swap-owner-actor: the list compares the actor with the wrong identity column.
 *
 * Fixture: four tickets of tenant `acme`, readable by their owner, ordered by subject then key.
 * `t-1` ("alpha") is owned by the actor `u-1` and was created by `u-2`; `t-2` ("beta") is owned by
 * `u-2` and was created by `u-1`. `t-3` ("gamma") was both created and owned by `u-1`; `t-4`
 * ("delta") was created by `u-3` and is owned by `u-2`. The point endpoint grants `t-1` and `t-3`.
 *
 * The mutant filters on `creator_id` instead of `owner_id`: UNEXPECTED_KEY `t-2` and MISSING_KEY
 * `t-1` on both traversals. `t-3` and `t-4` are listed alike by both columns, and the total is the
 * same, so only the keys of `t-1` and `t-2` reveal it.
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** ticket, subject, owner_id, creator_id */
type Ticket = readonly [ticket: string, subject: string, owner: string, creator: string];

const TICKETS: readonly Ticket[] = [
	["t-4", "delta", "u-2", "u-3"],
	["t-2", "beta", "u-2", "u-1"],
	["t-3", "gamma", "u-1", "u-1"],
	["t-1", "alpha", "u-1", "u-2"],
];

const ACTOR = "u-1";

const listed = (rows: readonly Ticket[]) =>
	rows.map(([ticket, subject]) => ({ sort: subject, key: ticket }));

/** `WHERE owner_id = $actor` */
export function control() {
	return keysetList({ rows: () => listed(TICKETS.filter((row) => row[2] === ACTOR)) });
}

/** `WHERE creator_id = $actor`: owner and creator swapped. */
export function broken() {
	return keysetList({ rows: () => listed(TICKETS.filter((row) => row[3] === ACTOR)) });
}

export const example: BrokenExample = {
	name: "swap-owner-actor",
	fault: "The list compares the actor with the creator column instead of the owner column.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "UNEXPECTED_KEY", operation: "page", key: "t-2" },
		{ code: "MISSING_KEY", operation: "page", key: "t-1" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "t-2" },
		{ code: "MISSING_KEY", operation: "pageWithTotal", key: "t-1" },
	],
};
