/**
 * ignore-invalid-assignment: the list answers although the authority is invalid.
 *
 * Fixture: documents of tenant `acme` (`d-1`, `d-2`) and of tenant `empty` (none). The policy has
 * one role, `reader`. The fixture has two assignment tables. In `unknown-role`, the actor `u-1`
 * holds no role and an unrelated subject `u-9` holds `auditor`, which the policy does not define.
 * Rolebook validates the whole assignment collection, so the point endpoint refuses every request
 * with AUTHORITY_INVALID, even for the empty tenant. In the sibling table `granted`, every role is
 * defined and the actor holds `reader` on its tenant, so the point endpoint grants `d-1` and `d-2`
 * of `acme` (and nothing of `empty`).
 *
 * The control refuses every operation with AUTHORITY_INVALID in `unknown-role` and lists the
 * readable documents in `granted`, so a list that always refuses fails the sibling. The mutant
 * skips assignments it does not recognize and answers `unknown-role` with an empty list:
 * FALSE_SUCCESS on page, count and pageWithTotal, for both tenants. In `granted` it is correct.
 */
import { type BrokenExample, keysetList, refusingList } from "./application.ts";

/** tenant, doc, title */
const DOCUMENTS: readonly (readonly [string, string, string])[] = [
	["acme", "d-2", "beta"],
	["acme", "d-1", "alpha"],
];

/** The roles the policy defines; only `reader` allows reading documents. */
const KNOWN_ROLES = new Set(["reader"]);

/** The assignment tables of this fixture. */
export type Assignments = "unknown-role" | "granted";

/** subject, role (on the listed tenant, organization-wide) */
const ASSIGNMENTS: Readonly<Record<Assignments, readonly (readonly [string, string])[]>> = {
	"unknown-role": [["u-9", "auditor"]],
	granted: [
		["u-1", "reader"],
		["u-9", "reader"],
	],
};

const ACTOR = "u-1";

function readableList(tenant: string, assignments: Assignments) {
	const reads = ASSIGNMENTS[assignments].some(
		([subject, role]) => subject === ACTOR && role === "reader",
	);
	return keysetList({
		rows: () =>
			reads
				? DOCUMENTS.filter((row) => row[0] === tenant).map(([, doc, title]) => ({
						sort: title,
						key: doc,
					}))
				: [],
	});
}

/** The tenants of this fixture: `acme` has two documents, `empty` has none. */
export type Tenant = "acme" | "empty";

/** Validates every assignment's role before listing, and refuses when one is unknown. */
export function control(tenant: Tenant = "acme", assignments: Assignments = "unknown-role") {
	if (ASSIGNMENTS[assignments].some(([, role]) => !KNOWN_ROLES.has(role)))
		return refusingList("AUTHORITY_INVALID", "an assignment names an unknown role");
	return readableList(tenant, assignments);
}

/** Skips unknown roles and lists what the remaining assignments allow. */
export function broken(tenant: Tenant = "acme", assignments: Assignments = "unknown-role") {
	return readableList(tenant, assignments);
}

export const example: BrokenExample = {
	name: "ignore-invalid-assignment",
	fault: "The list skips an assignment with an unknown role instead of refusing.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "FALSE_SUCCESS", operation: "page" },
		{ code: "FALSE_SUCCESS", operation: "count" },
		{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
	],
};
