import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import {
	diffImportPlans,
	type ImportIssue,
	type ImportPlan,
	type ImportPlanResult,
	planRoleTableImport,
} from "../src/index.js";
import { countCalls } from "./operations.js";

const policy = definePolicy({
	version: "app-roles-1",
	resources: {
		workspace: { actions: ["read", "manage"] },
		project: { actions: ["read", "write"], parent: "workspace" },
	},
	roles: {
		owner: { scope: "workspace", rules: [{ effect: "allow", permission: "workspace:*" }] },
		editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:write" },
			],
		},
		// Rules on the child type: a membership on a workspace that reaches its projects.
		manager: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "deny", permission: "project:write" },
			],
		},
		// Self-only rules of its own, but it inherits manager's project rule.
		lead: { scope: "workspace", inherits: ["manager"], rules: [] },
	},
});

const alice = { type: "user", id: "alice" };
const bob = { type: "user", id: "bob" };
const ws = { type: "workspace", id: "w1" };
const proj = { type: "project", id: "p1" };

function planOf(rows: unknown[], importId = "roles-1"): ImportPlan {
	const result = planRoleTableImport({ policy, importId, rows: rows as never });
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.plan;
}

function issuesOf(result: ImportPlanResult): readonly ImportIssue[] {
	if (result.ok) throw new Error("expected the import to be refused");
	return result.issues;
}

describe("A7: role-table import", () => {
	test("supported rows: Core decides exactly as direct self-resource membership", () => {
		const subjects = [alice, bob, { type: "user", id: "carol" }];
		const resources = [ws, { type: "workspace", id: "w2" }, proj, { type: "project", id: "p2" }];
		const rows = [
			{ subject: alice, role: "owner", resource: ws },
			{ subject: bob, role: "editor", resource: proj },
			{ subject: alice, role: "editor", resource: { type: "project", id: "p2" } },
		];
		const plan = planOf(rows);
		const authorizer = createAuthorizer(plan.policy);
		const assignments = plan.assignments.map((record) => record.assignment);
		// Reference: a row grants exactly its role's rules on exactly its resource.
		const permitted = (
			subject: { id: string },
			ref: { type: string; id: string },
			action: string,
		) =>
			rows.some(
				(row) =>
					row.subject.id === subject.id &&
					row.resource.type === ref.type &&
					row.resource.id === ref.id &&
					(row.role === "owner" || ["read", "write"].includes(action)),
			);
		let checks = 0;
		for (const subject of subjects)
			for (const ref of resources)
				for (const action of ref.type === "workspace" ? ["read", "manage"] : ["read", "write"]) {
					const ancestors = ref.type === "project" ? [ws] : [];
					const decision = authorizer.check({
						subject,
						assignments,
						permission: `${ref.type}:${action}`,
						resource: trustedResource(ref, ancestors),
					});
					expect(decision.allowed).toBe(permitted(subject, ref, action));
					checks++;
				}
		expect(checks).toBe(24);
	});

	test("the source identity covers the rows and the policy content", () => {
		const rows = [{ subject: alice, role: "owner", resource: ws }];
		const base = planOf(rows);
		expect(planOf(rows, "another-id").sourceDigest).toBe(base.sourceDigest);
		expect(planOf([...rows, { subject: bob, role: "owner", resource: ws }]).sourceDigest).not.toBe(
			base.sourceDigest,
		);
		const relabelled = planRoleTableImport({
			policy: { ...policy, version: "app-roles-2" } as RolebookPolicy,
			importId: "roles-1",
			rows,
		});
		if (!relabelled.ok) throw new Error("expected a plan");
		expect(relabelled.plan.sourceDigest).not.toBe(base.sourceDigest);
		expect(relabelled.plan.policyDigest).not.toBe(base.policyDigest);
	});

	test("a policy-only change is reported by the diff, never as unchanged", () => {
		const rows = [{ subject: alice, role: "owner", resource: ws }];
		const applied = planOf(rows);
		const widened = definePolicy({
			...policy,
			roles: {
				...policy.roles,
				editor: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:*" }],
				},
			},
		} as never) as RolebookPolicy;
		const result = planRoleTableImport({ policy: widened, importId: "roles-1", rows });
		if (!result.ok) throw new Error("expected a plan");
		const diff = diffImportPlans(applied, result.plan);
		expect(diff.create).toEqual([]);
		expect(diff.remove).toEqual([]);
		expect(diff.unchanged).toBe(1);
		expect(diff.policyChanged).toBe(true);
		expect(diff.fromPolicyDigest).toBe(applied.policyDigest);
		expect(diff.toPolicyDigest).toBe(result.plan.policyDigest);
		expect(diff.fromPolicyDigest).not.toBe(diff.toPolicyDigest);
	});

	test("rows become self-scoped assignments; the plan carries the policy unchanged", () => {
		const plan = planOf([
			{ subject: alice, role: "owner", resource: ws },
			{ subject: bob, role: "editor", resource: proj },
		]);
		expect(plan.policy).toBe(policy);
		expect(plan.assignments.map((record) => record.assignment)).toEqual(
			expect.arrayContaining([
				{ subject: alice, role: "owner", scope: { resource: ws, appliesTo: "self" } },
				{ subject: bob, role: "editor", scope: { resource: proj, appliesTo: "self" } },
			]),
		);
		expect(plan.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
		const decision = createAuthorizer(plan.policy).check({
			subject: bob,
			assignments: plan.assignments.map((record) => record.assignment),
			permission: "project:write",
			resource: trustedResource(proj, [ws]),
		});
		expect(decision.code).toBe("ALLOWED");
	});

	test("the policy is read once, so the plan's digest names the policy it carries", () => {
		const relabelled = definePolicy({ ...policy, version: "app-roles-2" } as never);
		let reads = 0;
		const result = planRoleTableImport({
			get policy() {
				return (reads++ === 0 ? policy : relabelled) as RolebookPolicy;
			},
			importId: "roles-1",
			rows: [{ subject: alice, role: "owner", resource: ws }],
		});
		if (!result.ok) throw new Error("expected a plan");
		expect(reads).toBe(1);
		expect(result.plan.policy).toBe(policy);
		expect(diffImportPlans(undefined, result.plan).create).toHaveLength(1);
	});

	test("duplicate rows collapse, and row order does not change the plan", () => {
		const rows = [
			{ subject: alice, role: "owner", resource: ws },
			{ subject: bob, role: "editor", resource: proj },
			{
				subject: { id: "alice", type: "user" },
				role: "owner",
				resource: { id: "w1", type: "workspace" },
			},
		];
		const plan = planOf(rows);
		expect(plan.assignments).toHaveLength(2);
		expect(planOf([...rows].reverse())).toEqual(plan);
		expect(diffImportPlans(plan, planOf([...rows].reverse()))).toEqual({
			create: [],
			remove: [],
			unchanged: 2,
			policyChanged: false,
			fromPolicyDigest: plan.policyDigest,
			toPolicyDigest: plan.policyDigest,
		});
	});

	test("each rejection, with its 1-based row index, rejects the whole import", () => {
		const rows = [
			{ subject: alice, role: "owner", resource: ws }, // 1 accepted
			{ subject: alice, role: "admin", resource: ws }, // 2 unknown role
			{ subject: alice, role: "owner", resource: proj }, // 3 scope type differs
			{ subject: alice, role: "editor", resource: { type: "folder", id: "f1" } }, // 4 undeclared type
			{ subject: { type: "user" }, role: "owner", resource: ws }, // 5 malformed subject
			{ subject: alice, role: "owner", resource: { type: "workspace", id: "" } }, // 6 malformed resource
			{ subject: alice, role: "owner", resource: ws, appliesTo: "descendants" }, // 7 broader scope
			{ subject: alice, role: "owner" }, // 8 missing resource
			"alice,owner,w1", // 9 not a row
			{ subject: alice, role: "toString", resource: ws }, // 10 inherited name, not a role
			{ subject: { ...alice, extra: 1 }, role: "owner", resource: ws }, // 11 extra key
			{ subject: alice, role: "manager", resource: ws }, // 12 rules on another type
			{ subject: alice, role: "lead", resource: ws }, // 13 inherited rules on another type
		];
		expect(
			issuesOf(planRoleTableImport({ policy, importId: "roles-1", rows: rows as never })),
		).toEqual<ImportIssue[]>([
			...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((line) => ({ code: "ROW_REJECTED" as const, line })),
			{ code: "ROW_NOT_SELF_ONLY", line: 12 },
			{ code: "ROW_NOT_SELF_ONLY", line: 13 },
		]);
	});

	test("an invalid policy is POLICY_REJECTED and too many rows TOO_LARGE", () => {
		expect(
			issuesOf(
				planRoleTableImport({
					policy: { resources: {}, roles: {} } as never,
					importId: "roles-1",
					rows: [],
				}),
			),
		).toEqual([{ code: "POLICY_REJECTED" }]);
		expect(
			issuesOf(
				planRoleTableImport({ policy, importId: "roles-1", rows: Array(100_001).fill(null) }),
			),
		).toEqual([{ code: "TOO_LARGE" }]);
	});

	test("100,000 rows are accepted", () => {
		const rows = Array.from({ length: 100_000 }, (_, index) => ({
			subject: { type: "user", id: `u${index % 1000}` },
			role: "editor",
			resource: { type: "project", id: `p${Math.floor(index / 1000)}` },
		}));
		expect(planOf(rows).assignments).toHaveLength(100_000);
	}, 120_000);

	test("a subject with more than 256 assignments is ASSIGNMENT_LIMIT", () => {
		const rows = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				subject: alice,
				role: "editor",
				resource: { type: "project", id: `p${index}` },
			}));
		expect(planOf(rows(256)).assignments).toHaveLength(256);
		expect(issuesOf(planRoleTableImport({ policy, importId: "roles-1", rows: rows(257) }))).toEqual(
			[{ code: "ASSIGNMENT_LIMIT", line: 1 }],
		);
	});

	test("the plan's digests and record order are fixed", () => {
		const plan = planOf([
			{ subject: alice, role: "owner", resource: ws },
			{ subject: bob, role: "editor", resource: proj },
			{ subject: alice, role: "owner", resource: ws },
		]);
		expect([
			plan.policyDigest,
			plan.sourceDigest,
			...plan.assignments.map((record) => record.recordId),
		]).toEqual([
			"ade3d02bbc8f44066ded49d7b97e003568fd7af8a42f6d90fc2ec80de70c5ad1",
			"bec2a4df143d36ab9b130f06c5337a1e68a84baf8e88993bf7a1e2d43a57c09c",
			"2f0842685b8c6fab8d89c5c27dd792a271d410deeeae0a716d1d0d5048cbd127",
			"40fa95bed0826c7e630f5492f898d3fac104964259695d38d183df166393fe6d",
		]);
	});

	test("rows that share a role share one inheritance walk and one serialization each", () => {
		const depth = 20;
		const roles = Object.fromEntries(
			Array.from({ length: depth }, (_, index) => [
				`r${index}`,
				{
					scope: "workspace",
					...(index + 1 < depth ? { inherits: [`r${index + 1}`] } : {}),
					rules: [{ effect: "allow", permission: "workspace:read" }],
				},
			]),
		);
		const deep = (last: string) =>
			definePolicy({
				resources: policy.resources,
				roles: {
					...roles,
					[`r${depth - 1}`]: {
						scope: "workspace",
						rules: [{ effect: "allow", permission: last }],
					},
				},
			} as never) as RolebookPolicy;
		const rows = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				subject: { type: "user", id: `u${index}` },
				role: "r0",
				resource: ws,
			}));
		const plan = (count: number, last = "workspace:read") =>
			planRoleTableImport({ policy: deep(last), importId: "roles-1", rows: rows(count) });
		const splits = (count: number, last?: string) =>
			countCalls(
				String.prototype,
				"split",
				(receiver) => /^(workspace|project):read$/.test(String(receiver)),
				() => plan(count, last),
			);
		expect(splits(500)).toBe(splits(1));
		expect(splits(500, "project:read")).toBe(splits(1, "project:read"));
		const serialized = countCalls(
			JSON,
			"stringify",
			(_, value) => value !== null && typeof value === "object" && Object.hasOwn(value, "scope"),
			() => plan(500),
		);
		expect(serialized).toBe(500);

		// The remembered answer belongs to one call: the same role under another policy is checked anew.
		expect(plan(2).ok).toBe(true);
		expect(issuesOf(plan(2, "project:read"))).toEqual([
			{ code: "ROW_NOT_SELF_ONLY", line: 1 },
			{ code: "ROW_NOT_SELF_ONLY", line: 2 },
		]);
	});

	test("arguments of the wrong shape throw TypeError", () => {
		for (const input of [
			null,
			{ policy, importId: "bad id", rows: [] },
			{ policy, importId: "roles-1", rows: {} },
		])
			expect(() => planRoleTableImport(input as never)).toThrow(TypeError);
	});

	test("issues never echo row values", () => {
		const marker = "MARKER42ab";
		const result = planRoleTableImport({
			policy,
			importId: "roles-1",
			rows: [
				{
					subject: { type: marker, id: marker },
					role: marker,
					resource: { type: marker, id: marker },
				},
			],
		});
		expect(JSON.stringify(result)).not.toContain(marker);
	});
});
