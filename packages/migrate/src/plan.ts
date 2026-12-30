import {
	definePolicy,
	prepareAssignments,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type RoleDefinition,
} from "@rolebook/core";
import { canonicalDigest, compareText, DIGEST, policyDigestOf } from "./hash.js";
import type { ImportIssue } from "./issues.js";
import { type IssueList, issueList } from "./issues.js";

export interface PlannedAssignment {
	/**
	 * Deterministic SHA-256 of `{ importId, assignment }`. Does not include a tenant identifier;
	 * multi-tenant stores must key stored records by `(tenant, importId, recordId)`.
	 */
	readonly recordId: string;
	readonly assignment: RoleAssignment;
}

export interface ImportPlan {
	readonly version: 1;
	readonly importId: string;
	readonly sourceDigest: string;
	readonly policyDigest: string;
	readonly policy: RolebookPolicy;
	readonly assignments: readonly PlannedAssignment[];
}

export type ImportPlanResult =
	| { readonly ok: true; readonly plan: ImportPlan }
	| { readonly ok: false; readonly issues: readonly ImportIssue[]; readonly truncated: boolean };

/** Core's limit on one binding's assignments (`MAX.assignments` in Rolebook Core). */
export const MAX_ASSIGNMENTS_PER_SUBJECT = 256;
/**
 * The most rows and distinct assignments one plan may hold. Accepted by the owner as a protective
 * starting limit, not a performance guarantee: raising it requires memory and timing measurements.
 */
export const MAX_PLANNED_ASSIGNMENTS = 100_000;

const IMPORT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ROLE_TABLE_SOURCE = "rolebook/role-table/v1";

export function readImportId(value: unknown, what = "importId"): string {
	if (typeof value !== "string" || !IMPORT_ID.test(value))
		throw new TypeError(`${what} must be 1 to 128 characters of [A-Za-z0-9._-]`);
	return value;
}

/** Own enumerable data properties of a plain object, read without invoking accessors. */
export function dataRecord(value: unknown, what: string): Map<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new TypeError(`${what} must be a plain object`);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		throw new TypeError(`${what} must be a plain object`);
	const result = new Map<string, unknown>();
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (
			typeof key !== "string" ||
			!descriptor ||
			!("value" in descriptor) ||
			!descriptor.enumerable
		)
			throw new TypeError(`${what} must hold only enumerable data properties`);
		result.set(key, descriptor.value);
	}
	return result;
}

/**
 * Record `key` as naming `identity`. Returns false when the key already names a different
 * identity: two records would collide, and the import is refused.
 */
export function claimName(names: Map<string, string>, key: string, identity: string): boolean {
	const existing = names.get(key);
	if (existing !== undefined && existing !== identity) return false;
	names.set(key, identity);
	return true;
}

/** Version 1 hashes JSON.stringify of this exact key order, even after a store reorders keys. */
function selfAssignment(value: unknown): RoleAssignment | undefined {
	const assignment = prepareAssignments([value])?.[0];
	if (assignment?.scope.appliesTo !== "self") return undefined;
	const {
		subject,
		role,
		scope: { resource },
	} = assignment;
	return Object.freeze({
		subject: Object.freeze({ type: subject.type, id: subject.id }),
		role,
		scope: Object.freeze({
			resource: Object.freeze({ type: resource.type, id: resource.id }),
			appliesTo: "self" as const,
		}),
	});
}

function roleTableDigest(policyDigest: string, rows: string[]): string {
	return canonicalDigest({ source: ROLE_TABLE_SOURCE, policyDigest, rows: rows.sort(compareText) });
}

function recordIdOf(importId: string, assignment: RoleAssignment): string {
	return canonicalDigest({ importId, assignment });
}

/** An assignment with its JSON text, which identifies it within one plan. */
interface KeyedAssignment {
	readonly key: string;
	readonly assignment: RoleAssignment;
}

/**
 * Give each assignment its record id, sorted by it. A record id two different assignments share
 * is a collision and refuses the import.
 */
function planned(
	importId: string,
	entries: readonly KeyedAssignment[],
	issues: IssueList,
): PlannedAssignment[] {
	const claimed = new Map<string, string>();
	const records: PlannedAssignment[] = [];
	for (const { key, assignment } of entries) {
		const recordId = recordIdOf(importId, assignment);
		if (!claimName(claimed, recordId, key)) issues.add("NAME_COLLISION");
		records.push(Object.freeze({ recordId, assignment }));
	}
	return records.sort((left, right) => compareText(left.recordId, right.recordId));
}

function subjectKey(subject: ResourceRef): string {
	return JSON.stringify([subject.type, subject.id]);
}

/**
 * Core's reference validation, once per subject: each subject's assignments must be accepted as
 * one binding by `prepareAssignments`. The subjects are validated separately, never as one
 * binding for every user.
 */
function coreAcceptsEachSubject(assignments: readonly RoleAssignment[]): boolean {
	const groups = new Map<string, RoleAssignment[]>();
	for (const assignment of assignments) {
		const key = subjectKey(assignment.subject);
		const group = groups.get(key) ?? [];
		group.push(assignment);
		groups.set(key, group);
	}
	for (const group of groups.values()) if (prepareAssignments(group) === undefined) return false;
	return true;
}

function freezePlan(
	importId: string,
	sourceDigest: string,
	policyDigest: string,
	policy: RolebookPolicy,
	assignments: readonly PlannedAssignment[],
): ImportPlanResult {
	return Object.freeze({
		ok: true as const,
		plan: Object.freeze({
			version: 1 as const,
			importId,
			sourceDigest,
			policyDigest,
			policy,
			assignments: Object.freeze([...assignments]),
		}),
	});
}

/** A role-table row as an assignment, or `undefined` when Core's shape validation refuses it. */
function rowAssignment(row: unknown): RoleAssignment | undefined {
	let fields: Map<string, unknown>;
	try {
		fields = dataRecord(row, "a row");
	} catch {
		return undefined;
	}
	if (fields.size !== 3 || !fields.has("subject") || !fields.has("role") || !fields.has("resource"))
		return undefined;
	return selfAssignment({
		subject: fields.get("subject"),
		role: fields.get("role"),
		scope: { resource: fields.get("resource"), appliesTo: "self" },
	});
}

/**
 * Whether every effective rule of `role` (its own and every inherited role's) targets the role's
 * own scope type. Rules on another type would apply below the resource, which a direct
 * self-resource membership does not express.
 */
function selfOnly(policy: RolebookPolicy, role: string): boolean {
	const scope = (policy.roles[role] as RoleDefinition).scope;
	const pending = [role];
	const visited = new Set<string>();
	while (pending.length > 0) {
		const current = pending.pop() as string;
		if (visited.has(current)) continue;
		visited.add(current);
		const definition = policy.roles[current] as RoleDefinition;
		if (definition.rules.some((rule) => rule.permission.split(":")[0] !== scope)) return false;
		pending.push(...(definition.inherits ?? []));
	}
	return true;
}

/**
 * Plan an import of application role-table rows against an existing policy. A supported row is a
 * direct role membership on exactly its resource. Each row is shape-checked by Core's
 * `prepareAssignments` and checked against the validated policy: an unknown role, a role whose
 * scope type differs from the row's resource type, or a malformed row is `ROW_REJECTED`, and a
 * role whose effective rules (inherited ones included) target another resource type is
 * `ROW_NOT_SELF_ONLY`; either refuses the whole import. Identical rows collapse. The plan carries
 * `policy` itself, unchanged.
 */
export function planRoleTableImport(input: {
	readonly policy: RolebookPolicy;
	readonly importId: string;
	readonly rows: readonly {
		readonly subject: ResourceRef;
		readonly role: string;
		readonly resource: ResourceRef;
	}[];
}): ImportPlanResult {
	if (input === null || typeof input !== "object")
		throw new TypeError("role-table import input must be an object");
	const importId = readImportId(input.importId);
	const rows: unknown = input.rows;
	if (!Array.isArray(rows)) throw new TypeError("rows must be an array");
	const issues = issueList();
	if (rows.length > MAX_PLANNED_ASSIGNMENTS) {
		issues.add("TOO_LARGE");
		return issues.result();
	}
	// Read once, so the plan carries the policy its digest and rows were checked against.
	let policy: RolebookPolicy;
	let compiled: RolebookPolicy;
	let policyDigest: string;
	try {
		policy = input.policy;
		compiled = definePolicy(policy as never) as RolebookPolicy;
		policyDigest = policyDigestOf(compiled);
	} catch {
		issues.add("POLICY_REJECTED");
		return issues.result();
	}
	const unique = new Map<string, KeyedAssignment & { readonly line: number }>();
	// Many rows name the same role, and the answer depends only on the role and this policy.
	const selfOnlyRoles = new Map<string, boolean>();
	for (let index = 0; index < rows.length; index++) {
		const line = index + 1;
		const assignment = rowAssignment(rows[index]);
		const role =
			assignment === undefined || !Object.hasOwn(compiled.roles, assignment.role)
				? undefined
				: compiled.roles[assignment.role];
		if (
			assignment === undefined ||
			role === undefined ||
			!Object.hasOwn(compiled.resources, assignment.scope.resource.type) ||
			role.scope !== assignment.scope.resource.type
		) {
			issues.add("ROW_REJECTED", { line });
			continue;
		}
		let direct = selfOnlyRoles.get(assignment.role);
		if (direct === undefined) {
			direct = selfOnly(compiled, assignment.role);
			selfOnlyRoles.set(assignment.role, direct);
		}
		if (!direct) {
			issues.add("ROW_NOT_SELF_ONLY", { line });
			continue;
		}
		const key = JSON.stringify(assignment);
		if (!unique.has(key)) unique.set(key, { key, assignment, line });
	}
	if (!issues.empty) return issues.result();
	const entries = [...unique.values()];
	// Distinct assignments per subject, reported once at the subject's first row.
	const counts = new Map<string, { count: number; readonly line: number }>();
	for (const { assignment, line } of entries) {
		const key = subjectKey(assignment.subject);
		const entry = counts.get(key) ?? { count: 0, line };
		entry.count++;
		counts.set(key, entry);
	}
	for (const { count, line } of counts.values())
		if (count > MAX_ASSIGNMENTS_PER_SUBJECT) issues.add("ASSIGNMENT_LIMIT", { line });
	if (!issues.empty) return issues.result();
	if (!coreAcceptsEachSubject(entries.map((entry) => entry.assignment)))
		issues.add("POLICY_REJECTED");
	const records = planned(importId, entries, issues);
	if (!issues.empty) return issues.result();
	const sourceDigest = roleTableDigest(
		policyDigest,
		entries.map((entry) => entry.key),
	);
	return freezePlan(importId, sourceDigest, policyDigest, policy, records);
}

/** Check each record and the entire set before returning any diff or rollback instructions. */
function readPlan(
	plan: unknown,
	what: string,
): { importId: string; policyDigest: string; records: PlannedAssignment[] } {
	if (plan === null || typeof plan !== "object") throw new TypeError(`${what} must be a plan`);
	const { version, importId, assignments, policy, policyDigest, sourceDigest } = plan as Record<
		string,
		unknown
	>;
	if (version !== 1 || typeof importId !== "string" || !Array.isArray(assignments))
		throw new TypeError(`${what} must be a version 1 import plan`);
	readImportId(importId);
	let actualDigest: string | undefined;
	try {
		actualDigest = policyDigestOf(policy as RolebookPolicy);
	} catch {
		actualDigest = undefined;
	}
	if (
		typeof policyDigest !== "string" ||
		!DIGEST.test(policyDigest) ||
		policyDigest !== actualDigest
	)
		throw new TypeError(`${what} has a policyDigest that does not match its policy`);
	const seen = new Set<string>();
	const records: PlannedAssignment[] = [];
	const rows: string[] = [];
	for (const record of assignments as unknown[]) {
		const { recordId, assignment: raw } = (record ?? {}) as Record<string, unknown>;
		const assignment = selfAssignment(raw);
		if (!assignment || recordId !== recordIdOf(importId, assignment) || seen.has(recordId))
			throw new TypeError(`${what} holds a record whose recordId does not match its assignment`);
		seen.add(recordId);
		rows.push(JSON.stringify(assignment));
		records.push(Object.freeze({ recordId, assignment }));
	}
	if (sourceDigest !== roleTableDigest(policyDigest, rows))
		throw new TypeError(
			`${what} has a sourceDigest that does not match its policy and assignments`,
		);
	return { importId, policyDigest, records };
}

/**
 * What moves a store from `applied` (or nothing) to `next`: the assignment records to create and
 * remove, compared by `recordId`, and whether the policy changed, by content digest. Identical
 * assignments under a changed policy report `policyChanged: true`. With no applied plan,
 * `fromPolicyDigest` is absent, `policyChanged` is true and every record is created. Both plans
 * must carry the same `importId`; a forged plan or mismatched ids throw `TypeError`.
 */
export function diffImportPlans(
	applied: ImportPlan | undefined,
	next: ImportPlan,
): {
	readonly create: readonly PlannedAssignment[];
	readonly remove: readonly PlannedAssignment[];
	readonly unchanged: number;
	readonly policyChanged: boolean;
	readonly fromPolicyDigest?: string;
	readonly toPolicyDigest: string;
} {
	const target = readPlan(next, "next");
	const current = applied === undefined ? undefined : readPlan(applied, "applied");
	if (current !== undefined && current.importId !== target.importId)
		throw new TypeError("applied and next must carry the same importId");
	const currentRecords = current?.records ?? [];
	const currentIds = new Set(currentRecords.map((record) => record.recordId));
	const targetIds = new Set(target.records.map((record) => record.recordId));
	const byId = (left: PlannedAssignment, right: PlannedAssignment) =>
		compareText(left.recordId, right.recordId);
	return Object.freeze({
		create: Object.freeze(
			target.records.filter((record) => !currentIds.has(record.recordId)).sort(byId),
		),
		remove: Object.freeze(
			currentRecords.filter((record) => !targetIds.has(record.recordId)).sort(byId),
		),
		unchanged: target.records.filter((record) => currentIds.has(record.recordId)).length,
		policyChanged: current?.policyDigest !== target.policyDigest,
		...(current === undefined ? {} : { fromPolicyDigest: current.policyDigest }),
		toPolicyDigest: target.policyDigest,
	});
}

/**
 * Every assignment record the applied import owns, and nothing else, to remove it again. It does
 * not restore whatever policy the caller ran before the import.
 */
export function rollbackOfImportPlan(applied: ImportPlan): {
	readonly remove: readonly PlannedAssignment[];
} {
	const { records } = readPlan(applied, "applied");
	return Object.freeze({
		remove: Object.freeze(
			[...records].sort((left, right) => compareText(left.recordId, right.recordId)),
		),
	});
}
