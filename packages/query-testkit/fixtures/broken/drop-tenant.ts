/**
 * drop-tenant: the list forgets its tenant predicate.
 *
 * Fixture: tickets of tenant `acme` and tenant `globex`, ordered by subject then key, readable by
 * their owner. The actor `u-1` owns acme's `t-1` and `t-3`; acme's `t-2` belongs to `u-2`. Globex
 * reuses the key `t-2` with the opposite owner (`u-1`) and has a key acme does not have, `t-9`,
 * also owned by `u-1`. The fixture tenant is `acme`.
 *
 * The mutant selects by owner alone, so globex's `t-2` and `t-9` look allowed: UNEXPECTED_KEY on
 * page (and on pageWithTotal), with a wrong total.
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** tenant, ticket, subject, owner_id */
type Ticket = readonly [tenant: string, ticket: string, subject: string, owner: string];

const TICKETS: readonly Ticket[] = [
	["globex", "t-9", "aardvark", "u-1"],
	["acme", "t-3", "gamma", "u-1"],
	["globex", "t-2", "bravo", "u-1"],
	["acme", "t-1", "alpha", "u-1"],
	["acme", "t-2", "beta", "u-2"],
];

const TENANT = "acme";
const ACTOR = "u-1";

const listed = (rows: readonly Ticket[]) =>
	rows.map(([, ticket, subject]) => ({ sort: subject, key: ticket }));

/** `WHERE tenant = $1 AND owner_id = $2` */
export function control() {
	return keysetList({
		rows: () => listed(TICKETS.filter((row) => row[0] === TENANT && row[3] === ACTOR)),
	});
}

/** `WHERE owner_id = $2`: the tenant clause is gone. */
export function broken() {
	return keysetList({ rows: () => listed(TICKETS.filter((row) => row[3] === ACTOR)) });
}

export const example: BrokenExample = {
	name: "drop-tenant",
	fault: "The list query has no tenant predicate.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "UNEXPECTED_KEY", operation: "page", key: "t-9" },
		{ code: "UNEXPECTED_KEY", operation: "page", key: "t-2" },
		{ code: "TOTAL", operation: "count" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "t-9" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "t-2" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
