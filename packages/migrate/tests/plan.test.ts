import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalValueJson, definePolicy, type RolebookPolicy } from "@rolebook/core";
import {
	diffImportPlans,
	type ImportPlan,
	MAX_PLANNED_ASSIGNMENTS,
	planRoleTableImport,
	rollbackOfImportPlan,
} from "../src/index.js";
import { claimName } from "../src/plan.js";

const POLICY = definePolicy({
	version: "plan-test-1",
	resources: {
		document: { actions: ["read", "write"] },
		folder: { actions: ["list"] },
	},
	roles: {
		doc_reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		doc_editor: {
			scope: "document",
			inherits: ["doc_reader"],
			rules: [{ effect: "allow", permission: "document:write" }],
		},
		doc_diamond: {
			scope: "document",
			inherits: ["doc_reader", "doc_editor"],
			rules: [],
		},
		folder_lister: {
			scope: "folder",
			rules: [{ effect: "allow", permission: "folder:list" }],
		},
	},
});

type RoleTableInput = Parameters<typeof planRoleTableImport>[0];

const BASE: RoleTableInput = {
	policy: POLICY,
	importId: "roles-2026-11",
	rows: [
		{
			subject: { type: "user", id: "alice" },
			role: "doc_editor",
			resource: { type: "document", id: "d-1" },
		},
		{
			subject: { type: "user", id: "alice" },
			role: "folder_lister",
			resource: { type: "folder", id: "f-1" },
		},
		{
			subject: { type: "user", id: "bob" },
			role: "doc_reader",
			resource: { type: "document", id: "d-1" },
		},
		{
			subject: { type: "user", id: "bob" },
			role: "doc_reader",
			resource: { type: "document", id: "d-2" },
		},
		{
			subject: { type: "user", id: "carol" },
			role: "doc_diamond",
			resource: { type: "document", id: "d-1" },
		},
	],
};

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function planOf(input: RoleTableInput): ImportPlan {
	const result = planRoleTableImport(input);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.plan;
}

describe("plan identity, record ids, and safety", () => {
	test("record ids are deterministic SHA-256 digests and sorted, and plans are frozen", () => {
		const plan = planOf(BASE);
		expect(plan.version).toBe(1);
		expect(plan.importId).toBe("roles-2026-11");
		expect(plan.assignments).toHaveLength(5);
		expect(MAX_PLANNED_ASSIGNMENTS).toBe(100_000);
		for (const { recordId, assignment } of plan.assignments) {
			expect(assignment.scope.appliesTo).toBe("self");
			expect(recordId).toBe(sha256(canonicalValueJson({ importId: plan.importId, assignment })));
		}
		const ids = plan.assignments.map((record) => record.recordId);
		expect(ids).toEqual([...ids].sort());
		expect(Object.isFrozen(plan)).toBe(true);
		expect(Object.isFrozen(plan.assignments)).toBe(true);
		expect(Object.isFrozen(plan.assignments[0]?.assignment.scope.resource)).toBe(true);
	});

	test("claimName refuses two different identities claiming the same key", () => {
		const names = new Map<string, string>();
		expect(claimName(names, "k", "first")).toBe(true);
		expect(claimName(names, "k", "first")).toBe(true);
		expect(claimName(names, "k", "second")).toBe(false);
	});

	test("non-plain rows, accessor properties, and more than 128 issues are refused and truncated", () => {
		class RowClass {
			subject = { type: "user", id: "alice" };
			role = "doc_reader";
			resource = { type: "document", id: "d-1" };
		}
		const withGetter = Object.defineProperty(
			{ role: "doc_reader", resource: { type: "document", id: "d-1" } },
			"subject",
			{ enumerable: true, get: () => ({ type: "user", id: "alice" }) },
		);
		const invalid = planRoleTableImport({
			policy: POLICY,
			importId: "roles-2026-11",
			rows: [new RowClass(), withGetter] as never,
		});
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) {
			expect(invalid.truncated).toBe(false);
			expect(invalid.issues).toEqual([
				{ code: "ROW_REJECTED", line: 1 },
				{ code: "ROW_REJECTED", line: 2 },
			]);
		}
		const many = planRoleTableImport({
			policy: POLICY,
			importId: "roles-2026-11",
			rows: Array.from({ length: 130 }, () => null) as never,
		});
		expect(many.ok).toBe(false);
		if (!many.ok) {
			expect(many.truncated).toBe(true);
			expect(many.issues).toHaveLength(128);
		}
	});
});

describe("diff and rollback", () => {
	test("diff and rollback refuse a partial or mixed saved plan even when each record is valid", () => {
		const plan = planOf(BASE);
		const saved: ImportPlan = JSON.parse(JSON.stringify(plan));
		const extra = planOf({
			...BASE,
			rows: [
				{
					subject: { type: "user", id: "dan" },
					role: "doc_reader",
					resource: { type: "document", id: "d-3" },
				},
			],
		});
		const remaining = saved.assignments.slice(1);
		for (const bad of [
			{ ...saved, assignments: remaining },
			{ ...saved, assignments: [] },
			{ ...saved, assignments: [...remaining, ...extra.assignments] },
			{ ...saved, sourceDigest: extra.sourceDigest },
		]) {
			expect(() => diffImportPlans(plan, bad)).toThrow(TypeError);
			expect(() => diffImportPlans(bad, plan)).toThrow(TypeError);
			expect(() => rollbackOfImportPlan(bad)).toThrow(TypeError);
		}
	});

	test("version 1 plans survive record and JSON key reordering, including an empty plan", () => {
		for (const plan of [planOf(BASE), planOf({ ...BASE, rows: [] })]) {
			const saved: ImportPlan = JSON.parse(
				canonicalValueJson({
					...plan,
					assignments: plan.assignments.toReversed(),
				}),
			);
			expect(diffImportPlans(saved, plan)).toMatchObject({
				create: [],
				remove: [],
				unchanged: plan.assignments.length,
			});
			expect(rollbackOfImportPlan(saved).remove).toEqual(plan.assignments);
		}
	});

	test("a first apply creates everything; applying it and diffing again is empty", () => {
		const plan = planOf(BASE);
		const first = diffImportPlans(undefined, plan);
		expect(first.create).toEqual(plan.assignments);
		expect(first.remove).toEqual([]);
		expect(first.unchanged).toBe(0);
		expect(first.policyChanged).toBe(true);
		expect("fromPolicyDigest" in first).toBe(false);
		expect(first.toPolicyDigest).toBe(plan.policyDigest);
		expect(diffImportPlans(plan, plan)).toEqual({
			create: [],
			remove: [],
			unchanged: 5,
			policyChanged: false,
			fromPolicyDigest: plan.policyDigest,
			toPolicyDigest: plan.policyDigest,
		});
	});

	test("a changed source produces exactly the expected create and remove sets", () => {
		const applied = planOf(BASE);
		const next = planOf({
			...BASE,
			rows: [
				...BASE.rows.filter((row) => row.subject.id !== "bob"),
				{
					subject: { type: "user", id: "dan" },
					role: "doc_editor",
					resource: { type: "document", id: "d-1" },
				},
			],
		});
		const diff = diffImportPlans(applied, next);
		const describe = (
			records: readonly {
				assignment: { subject: { id: string }; role: string; scope: { resource: { id: string } } };
			}[],
		) =>
			records
				.map(
					({ assignment }) =>
						`${assignment.subject.id}@${assignment.scope.resource.id}:${assignment.role}`,
				)
				.sort();
		expect(describe(diff.create)).toEqual(["dan@d-1:doc_editor"]);
		expect(describe(diff.remove)).toEqual(["bob@d-1:doc_reader", "bob@d-2:doc_reader"]);
		expect(diff.unchanged).toBe(3);
		expect(diff.policyChanged).toBe(false);
		expect(diff.fromPolicyDigest).toBe(applied.policyDigest);
		expect(diff.toPolicyDigest).toBe(next.policyDigest);
		const store = new Map(applied.assignments.map((record) => [record.recordId, record]));
		for (const record of diff.remove) store.delete(record.recordId);
		for (const record of diff.create) store.set(record.recordId, record);
		expect([...store.keys()].sort()).toEqual(next.assignments.map((record) => record.recordId));
		expect(diffImportPlans(next, next).create).toEqual([]);
		expect(diffImportPlans(next, next).remove).toEqual([]);
	});

	test("importId mismatch, forged records and malformed plans throw TypeError", () => {
		const plan = planOf(BASE);
		const other = planOf({ ...BASE, importId: "another-import" });
		expect(() => diffImportPlans(plan, other)).toThrow(TypeError);
		expect(() => diffImportPlans(other, plan)).toThrow(TypeError);
		const first = plan.assignments[0];
		if (!first) throw new Error("expected a record");
		const forged = {
			...plan,
			assignments: [{ ...first, assignment: { ...first.assignment, role: "other" } }],
		};
		const duplicated = { ...plan, assignments: [first, first] };
		const unserialisable = {
			...plan,
			assignments: [{ ...first, assignment: { role: undefined } }],
		};
		const swappedPolicy = { ...plan, policy: other.policy, policyDigest: "0".repeat(64) };
		const invalidPolicy = { ...plan, policy: { resources: {}, roles: {} } as RolebookPolicy };
		for (const bad of [
			swappedPolicy,
			invalidPolicy,
			{ ...plan, policyDigest: undefined },
			{ ...plan, sourceDigest: undefined },
			forged,
			duplicated,
			unserialisable,
			{ ...plan, assignments: [null] },
			{ ...plan, version: 2 },
			{ ...plan, importId: "bad id" },
			{ ...plan, assignments: "none" },
			null,
		]) {
			expect(() => diffImportPlans(undefined, bad as ImportPlan)).toThrow(TypeError);
			expect(() => rollbackOfImportPlan(bad as ImportPlan)).toThrow(TypeError);
		}
	});

	test("two imports of the same source own disjoint records", () => {
		const first = planOf(BASE);
		const second = planOf({ ...BASE, importId: "roles-second" });
		const firstIds = new Set(rollbackOfImportPlan(first).remove.map((record) => record.recordId));
		expect(
			rollbackOfImportPlan(second).remove.some((record) => firstIds.has(record.recordId)),
		).toBe(false);
		expect(second.policyDigest).toBe(first.policyDigest);
	});

	test("rollback lists every record the import owns and nothing else", () => {
		const plan = planOf(BASE);
		const rollback = rollbackOfImportPlan(plan);
		expect(rollback.remove).toEqual(plan.assignments);
		expect(Object.isFrozen(rollback.remove)).toBe(true);
		const reversed = { ...plan, assignments: [...plan.assignments].reverse() };
		expect(rollbackOfImportPlan(reversed).remove).toEqual(plan.assignments);
	});
});
