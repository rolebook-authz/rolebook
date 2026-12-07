/**
 * Frozen Q8 worlds used by the Teams graph evidence.
 *
 * Reads `fixtures/relationship-semantics-v1.json` and nothing else. It does not run Core
 * and it does not add these cases to the acceptance delegation.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DIAMOND_WITHIN_ID = "q8-unequal-diamond-within-limit";
export const DIAMOND_PAST_ID = "q8-unequal-diamond-past-limit";
export const PRINCIPALS_64_ID = "q8-principals-64-accepted";
export const PRINCIPALS_65_ID = "q8-principals-65-refused";

export interface FrozenGapRef {
	readonly type: string;
	readonly id: string;
}

export interface FrozenGapLink {
	readonly child: FrozenGapRef;
	readonly parent: FrozenGapRef;
}

export interface FrozenGapGrant {
	readonly subject: FrozenGapRef;
	readonly role: string;
	readonly resource: FrozenGapRef;
}

export interface FrozenDiamondCase {
	readonly id: string;
	readonly tenant: "t1";
	readonly subject: FrozenGapRef;
	readonly permission: "document:read";
	readonly resource: FrozenGapRef;
	readonly groups: readonly FrozenGapRef[];
	readonly direct: readonly FrozenGapRef[];
	readonly parents: readonly FrozenGapLink[];
	readonly grant: FrozenGapGrant;
	readonly expected:
		| { readonly allowed: true; readonly code: "ALLOWED" }
		| { readonly unavailable: "lineage_depth_exceeded" };
}

export interface FrozenPrincipalCase {
	readonly id: string;
	readonly tenant: "t1";
	readonly subject: FrozenGapRef;
	readonly permission: "document:read";
	readonly resource: FrozenGapRef;
	readonly groups: readonly FrozenGapRef[];
	readonly memberships: readonly FrozenGapRef[];
	readonly parents: readonly [];
	readonly grant: FrozenGapGrant;
	readonly expected:
		| { readonly allowed: true; readonly code: "ALLOWED" }
		| { readonly unavailable: "principal_cap" };
}

export interface FrozenLineageGapCases {
	readonly diamondWithin: FrozenDiamondCase;
	readonly diamondPast: FrozenDiamondCase;
	readonly principals64: FrozenPrincipalCase;
	readonly principals65: FrozenPrincipalCase;
}

function fail(message: string): never {
	throw new Error(`Frozen lineage gap cases: ${message}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		fail(`${label} is not an object`);
	return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) fail(`${label} is not text`);
	return value;
}

function ref(value: unknown, label: string): FrozenGapRef {
	const row = object(value, label);
	return Object.freeze({ type: text(row.type, `${label} type`), id: text(row.id, `${label} id`) });
}

function worldOf(cases: readonly unknown[], id: string): Record<string, unknown> {
	const found = cases.find((entry) => object(entry, id).id === id);
	if (found === undefined) fail(`missing ${id}`);
	const row = object(found, id);
	const world = object(row.world, `${id} world`);
	if (!Array.isArray(world.tenants) || world.tenants.length !== 1 || world.tenants[0] !== "t1")
		fail(`${id} tenant`);
	const request = object(row.request, `${id} request`);
	if (request.kind !== "check") fail(`${id} request`);
	if (text(request.permission, `${id} permission`) !== "document:read") fail(`${id} permission`);
	return row;
}

function grantOf(world: Record<string, unknown>, id: string): FrozenGapGrant {
	if (!Array.isArray(world.memberships) || world.memberships.length !== 1) fail(`${id} grant`);
	const row = object(world.memberships[0], `${id} grant`);
	return Object.freeze({
		subject: ref(row.principal, `${id} grant principal`),
		role: text(row.role, `${id} grant role`),
		resource: ref(row.resource, `${id} grant resource`),
	});
}

function diamond(cases: readonly unknown[], id: string, past: boolean): FrozenDiamondCase {
	const row = worldOf(cases, id);
	const world = object(row.world, `${id} world`);
	const request = object(row.request, `${id} request`);
	const expected = object(row.expected, `${id} expected`);
	if (!Array.isArray(world.groupParents)) fail(`${id} parents`);
	if (!Array.isArray(world.groups)) fail(`${id} groups`);
	if (!Array.isArray(world.groupMemberships) || world.groupMemberships.length !== 1)
		fail(`${id} membership`);
	const membership = object(world.groupMemberships[0], `${id} membership`);
	const parsed = Object.freeze({
		id,
		tenant: "t1" as const,
		subject: ref(request.subject, `${id} subject`),
		permission: "document:read" as const,
		resource: ref(request.resource, `${id} resource`),
		groups: Object.freeze(world.groups.map((entry, index) => ref(entry, `${id} group ${index}`))),
		direct: Object.freeze([ref(membership.group, `${id} direct`)]),
		parents: Object.freeze(
			world.groupParents.map((entry, index) => {
				const link = object(entry, `${id} parent ${index}`);
				return Object.freeze({
					child: ref(link.child, `${id} child ${index}`),
					parent: ref(link.parent, `${id} parent ${index}`),
				});
			}),
		),
		grant: grantOf(world, id),
		expected: past
			? Object.freeze({ unavailable: "lineage_depth_exceeded" as const })
			: Object.freeze({ allowed: true as const, code: "ALLOWED" as const }),
	});
	if (past) {
		if (expected.outcome !== "unavailable" || expected.reason !== "lineage_depth_exceeded")
			fail(`${id} expected`);
	} else if (
		expected.outcome !== "decision" ||
		expected.allowed !== true ||
		expected.code !== "ALLOWED"
	)
		fail(`${id} expected`);
	if (parsed.subject.id !== "alice" || parsed.grant.role !== "document_viewer") fail(`${id} shape`);
	return parsed;
}

function principals(cases: readonly unknown[], id: string, refused: boolean): FrozenPrincipalCase {
	const row = worldOf(cases, id);
	const world = object(row.world, `${id} world`);
	const request = object(row.request, `${id} request`);
	const expected = object(row.expected, `${id} expected`);
	if (!Array.isArray(world.groupParents) || world.groupParents.length !== 0) fail(`${id} parents`);
	if (!Array.isArray(world.groups)) fail(`${id} groups`);
	if (!Array.isArray(world.groupMemberships)) fail(`${id} memberships`);
	const parsed = Object.freeze({
		id,
		tenant: "t1" as const,
		subject: ref(request.subject, `${id} subject`),
		permission: "document:read" as const,
		resource: ref(request.resource, `${id} resource`),
		groups: Object.freeze(world.groups.map((entry, index) => ref(entry, `${id} group ${index}`))),
		memberships: Object.freeze(
			world.groupMemberships.map((entry, index) =>
				ref(object(entry, `${id} membership ${index}`).group, `${id} membership ${index}`),
			),
		),
		parents: Object.freeze([]) as readonly [],
		grant: grantOf(world, id),
		expected: refused
			? Object.freeze({ unavailable: "principal_cap" as const })
			: Object.freeze({ allowed: true as const, code: "ALLOWED" as const }),
	});
	if (refused) {
		if (expected.outcome !== "unavailable" || expected.reason !== "principal_cap")
			fail(`${id} expected`);
	} else if (
		expected.outcome !== "decision" ||
		expected.allowed !== true ||
		expected.code !== "ALLOWED"
	)
		fail(`${id} expected`);
	return parsed;
}

/** The frozen diamond and principal-union worlds. */
export function frozenLineageGapCases(): FrozenLineageGapCases {
	const fixture = object(
		JSON.parse(
			readFileSync(join(import.meta.dir, "../../fixtures/relationship-semantics-v1.json"), "utf8"),
		) as unknown,
		"fixture",
	);
	if (!Array.isArray(fixture.cases)) fail("cases");
	const diamondWithin = diamond(fixture.cases, DIAMOND_WITHIN_ID, false);
	const diamondPast = diamond(fixture.cases, DIAMOND_PAST_ID, true);
	const principals64 = principals(fixture.cases, PRINCIPALS_64_ID, false);
	const principals65 = principals(fixture.cases, PRINCIPALS_65_ID, true);
	if (diamondWithin.parents.length !== 5 || diamondPast.parents.length !== 6) fail("diamond links");
	if (principals64.groups.length !== 64 || principals64.memberships.length !== 65) fail("64 union");
	if (principals65.groups.length !== 65 || principals65.memberships.length !== 65) fail("65 union");
	return Object.freeze({ diamondWithin, diamondPast, principals64, principals65 });
}
