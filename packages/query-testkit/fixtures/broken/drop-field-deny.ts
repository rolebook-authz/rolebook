/**
 * drop-field-deny: the list ignores a deny that is restricted to fields.
 *
 * Fixture: documents in project `p-1`, ordered by title then key. The actor `u-1` holds a project
 * reader role that allows reading documents resource-wide. On `d-2` ("beta") the actor also holds
 * a document role that denies reading its `body` field. Rolebook applies a field-restricted deny
 * to a resource-wide request too. On `d-3` ("gamma") the actor holds a document role that denies
 * reading it outright. The point endpoint grants `d-1` ("alpha") only.
 *
 * The mutant applies only denies without a field list: UNEXPECTED_KEY `d-2`, with wrong totals.
 * It still applies the resource-wide deny on `d-3`, so a list that ignored every deny would differ.
 */
import { type BrokenExample, keysetList } from "./application.ts";

/** doc, title, project_id */
type Document = readonly [doc: string, title: string, project: string];

const DOCUMENTS: readonly Document[] = [
	["d-3", "gamma", "p-1"],
	["d-2", "beta", "p-1"],
	["d-1", "alpha", "p-1"],
];

/** The role table: what each role does to `document:read`, and whether it names fields. */
const ROLES: Readonly<
	Record<string, { readonly effect: "allow" | "deny"; readonly fields: boolean }>
> = {
	project_reader: { effect: "allow", fields: false },
	body_redacted: { effect: "deny", fields: true },
	withheld: { effect: "deny", fields: false },
};

/** subject, role, scope type, scope id */
const GRANTS: readonly (readonly [string, string, "project" | "document", string])[] = [
	["u-1", "project_reader", "project", "p-1"],
	["u-1", "body_redacted", "document", "d-2"],
	["u-1", "withheld", "document", "d-3"],
];

const ACTOR = "u-1";

function list(denyApplies: (fields: boolean) => boolean) {
	const held = (type: "project" | "document", id: string, effect: "allow" | "deny") =>
		GRANTS.some(([subject, role, scopeType, scopeId]) => {
			const rule = ROLES[role];
			return (
				subject === ACTOR &&
				scopeType === type &&
				scopeId === id &&
				rule !== undefined &&
				rule.effect === effect &&
				(effect === "allow" ? !rule.fields : denyApplies(rule.fields))
			);
		});
	return keysetList({
		rows: () =>
			DOCUMENTS.filter(
				([doc, , project]) => held("project", project, "allow") && !held("document", doc, "deny"),
			).map(([doc, title]) => ({ sort: title, key: doc })),
	});
}

/** Every deny on the document excludes it, field-restricted or not. */
export function control() {
	return list(() => true);
}

/** Only resource-wide denies exclude; a deny with a field list is dropped. */
export function broken() {
	return list((fields) => !fields);
}

export const example: BrokenExample = {
	name: "drop-field-deny",
	fault: "The list ignores a deny restricted to fields, which also denies a resource-wide read.",
	size: 10,
	maxPages: 10,
	expected: [
		{ code: "UNEXPECTED_KEY", operation: "page", key: "d-2" },
		{ code: "TOTAL", operation: "count" },
		{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-2" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	],
};
