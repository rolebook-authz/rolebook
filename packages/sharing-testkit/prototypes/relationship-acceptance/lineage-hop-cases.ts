/**
 * Frozen inputs for the two public group-lineage cases.
 *
 * Reads `fixtures/relationship-acceptance-v1.json` through the acceptance loader and nothing else.
 * It does not run Core. The acceptance manifest delegates these two cases to the Teams owner tests.
 */
import {
	type AcceptanceFixture,
	type DecisionCase,
	type DecisionCheck,
	loadAcceptanceFixture,
	parseRef,
	readAcceptanceFixture,
} from "./fixture.js";

export const FOUR_HOP_CASE_ID = "a71-lineage-four-hops-reach-subject";
export const FIVE_HOP_CASE_ID = "a71-lineage-five-hops-refused";

export interface FrozenRef {
	readonly type: string;
	readonly id: string;
}

export interface FrozenLineageLink {
	readonly child: FrozenRef;
	readonly parent: FrozenRef;
}

export interface FrozenAssignment {
	readonly subject: FrozenRef;
	readonly role: string;
	readonly on: FrozenRef;
	readonly appliesTo: "self" | "descendants";
}

export interface FrozenAllowed {
	readonly code: "ALLOWED";
	readonly role: string;
	readonly via: FrozenRef;
}

export interface FrozenLineageHopCase {
	readonly id: string;
	readonly policyName: "flat-org";
	readonly resource: FrozenRef;
	readonly ancestors: readonly FrozenRef[];
	readonly assignment: FrozenAssignment;
	readonly subject: FrozenRef;
	readonly permission: string;
	readonly principals: readonly FrozenRef[];
	readonly lineage: {
		readonly direct: readonly FrozenRef[];
		readonly parents: readonly FrozenLineageLink[];
	};
	readonly expected: FrozenAllowed | { readonly unavailable: "lineage_depth_exceeded" };
}

export interface FrozenLineageHopCases {
	readonly policy: {
		readonly version?: string;
		readonly resources: Readonly<Record<string, unknown>>;
		readonly roles: Readonly<Record<string, unknown>>;
	};
	readonly four: FrozenLineageHopCase;
	readonly five: FrozenLineageHopCase;
}

function fail(message: string): never {
	throw new Error(`Frozen lineage hop cases: ${message}`);
}

function ref(value: string): FrozenRef {
	return Object.freeze(parseRef(value));
}

function decision(fixture: AcceptanceFixture, id: string): DecisionCase {
	const found = fixture.cases.find((entry) => entry.id === id);
	if (found?.kind !== "decision") fail(`missing ${id}`);
	return found;
}

function assignmentOf(row: DecisionCase): FrozenAssignment {
	const [only, ...rest] = row.assignments;
	if (rest.length > 0 || only === undefined || "grid" in only) fail(`${row.id} assignments`);
	return Object.freeze({
		subject: ref(only.subject),
		role: only.role,
		on: ref(only.on),
		appliesTo: only.appliesTo,
	});
}

function checkOf(
	row: DecisionCase,
): DecisionCheck & { readonly lineage: NonNullable<DecisionCheck["lineage"]> } {
	const [only, ...rest] = row.checks;
	if (rest.length > 0 || only === undefined || only.lineage === undefined) fail(`${row.id} checks`);
	return { ...only, lineage: only.lineage };
}

function outcome(
	id: string,
	check: DecisionCheck,
	kind: "allow" | "refusal",
): FrozenLineageHopCase["expected"] {
	const expected = check.expected;
	if (kind === "refusal") {
		if (!("unavailable" in expected) || expected.unavailable !== "lineage_depth_exceeded")
			fail(`${id} is not a refusal`);
		return Object.freeze({ unavailable: "lineage_depth_exceeded" });
	}
	if (
		!("code" in expected) ||
		expected.code !== "ALLOWED" ||
		expected.role === undefined ||
		expected.via === undefined
	)
		fail(`${id} is not an allow`);
	return Object.freeze({ code: "ALLOWED", role: expected.role, via: ref(expected.via) });
}

function hop(
	fixture: AcceptanceFixture,
	id: string,
	kind: "allow" | "refusal",
): FrozenLineageHopCase {
	const row = decision(fixture, id);
	if (row.policy !== "flat-org") fail(`${id} policy`);
	const check = checkOf(row);
	const lineage = check.lineage;
	return Object.freeze({
		id,
		policyName: "flat-org",
		resource: ref(row.resource),
		ancestors: Object.freeze(row.ancestors.map(ref)),
		assignment: assignmentOf(row),
		subject: ref(check.subject),
		permission: check.permission,
		principals: Object.freeze((check.principals ?? []).map(ref)),
		lineage: Object.freeze({
			direct: Object.freeze(lineage.direct.map(ref)),
			parents: Object.freeze(
				lineage.parents.map((link) =>
					Object.freeze({ child: ref(link.child), parent: ref(link.parent) }),
				),
			),
		}),
		expected: outcome(id, check, kind),
	});
}

function project(fixture: AcceptanceFixture): FrozenLineageHopCases {
	const policy = fixture.policies["flat-org"];
	if (policy === undefined || "sameAs" in policy) fail("flat-org is derived");
	const four = hop(fixture, FOUR_HOP_CASE_ID, "allow");
	const five = hop(fixture, FIVE_HOP_CASE_ID, "refusal");
	return Object.freeze({
		policy: Object.freeze({
			...(policy.version === undefined ? {} : { version: policy.version }),
			resources: policy.resources as Readonly<Record<string, unknown>>,
			roles: policy.roles as Readonly<Record<string, unknown>>,
		}),
		four,
		five,
	});
}

/** Projects one parsed acceptance document. It does not read or write a file. */
export function decodeFrozenLineageHopCases(document: unknown): FrozenLineageHopCases {
	return project(loadAcceptanceFixture(document));
}

/** The two frozen cases and the flat-org policy document they name. */
export function frozenLineageHopCases(): FrozenLineageHopCases {
	return project(readAcceptanceFixture());
}
