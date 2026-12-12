/**
 * lost-inheritance: the list does not expand inherited roles.
 *
 * Fixture: documents in projects, ordered by title then key. The actor `u-1` belongs to team
 * `team-1`, which holds the `lead` role on project `p-1`. `lead` grants nothing on documents
 * itself; it inherits `viewer`, which allows reading documents. That inherited allow is the
 * actor's only route to `d-1` ("alpha"). `d-2` ("beta") is in project `p-2`, where nobody holds a
 * role. The point endpoint grants `d-1`.
 *
 * The mutant reads only the roles held directly: MISSING_KEY `d-1` on page and wrong totals. The
 * exact traversal stops at its empty first page (PAGE_SHAPE).
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** doc, title, project_id */
const DOCUMENTS: readonly (readonly [string, string, string])[] = [
	["d-2", "beta", "p-2"],
	["d-1", "alpha", "p-1"],
];

/** The roles that allow reading documents directly, and each role's inherited roles. */
const READS_DOCUMENTS = new Set(["viewer"]);
const INHERITS: Readonly<Record<string, readonly string[]>> = { lead: ["viewer"], viewer: [] };

/** The actor and the teams it belongs to. */
const PRINCIPALS = ["u-1", "team-1"];

/** holder, role, project_id */
const PROJECT_ROLES: readonly (readonly [string, string, string])[] = [["team-1", "lead", "p-1"]];

function expand(role: string): readonly string[] {
	return [role, ...(INHERITS[role] ?? []).flatMap(expand)];
}

function list(rolesOf: (role: string) => readonly string[]) {
	const readable = (project: string) =>
		PROJECT_ROLES.some(
			([holder, role, scope]) =>
				PRINCIPALS.includes(holder) &&
				scope === project &&
				rolesOf(role).some((effective) => READS_DOCUMENTS.has(effective)),
		);
	return keysetList({
		rows: () =>
			DOCUMENTS.filter(([, , project]) => readable(project)).map(([doc, title]) => ({
				sort: title,
				key: doc,
			})),
	});
}

/** A held role counts with every role it inherits, transitively. */
export function control() {
	return list(expand);
}

/** Only the held role itself counts. */
export function broken() {
	return list((role) => [role]);
}

export const example: BrokenExample = {
	name: "lost-inheritance",
	fault: "The list ignores roles inherited from a base role held through a team.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "MISSING_KEY", operation: "page", key: "d-1" },
		{ code: "TOTAL", operation: "count" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
