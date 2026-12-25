import { expect, test } from "bun:test";
import {
	planSharingImport,
	planSharingImportRollback,
	policyDigestOf,
	type SharingImportSource,
} from "../src/index.js";
const allow = { effect: "allow", permission: "doc:read" } as const;
const deny = { effect: "deny", permission: "doc:write" } as const;
const policy = {
	version: "one",
	resources: { doc: { actions: ["read", "write"] } },
	roles: {
		owner: { scope: "doc", rules: [allow] },
		base: { scope: "doc", rules: [deny] },
		reader: { scope: "doc", inherits: ["base"], rules: [allow] },
	},
};
const alice = { type: "user", id: "a" },
	bob = { type: "user", id: "b" };
const row = { tenantId: "t", resourceId: "d", subject: bob, role: "legacy" };
const owner = { tenantId: "t", resourceId: "d", owner: alice, eligible: true };
const assignment = {
	resourceId: "d",
	subject: bob,
	rules: [allow, { ...allow, permission: "doc:write" }],
	expiresAt: null,
};
const source: SharingImportSource = {
	importId: "batch",
	missingExpiry: "permanent",
	target: {
		tenantId: "t",
		resourceType: "doc",
		policy,
		policyVersion: "one",
		policyDigest: policyDigestOf(policy),
		configurationGeneration: "1",
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
		configurationDigest: "a".repeat(64),
		restoreEpoch: "first",
		customRoleRevisions: { a: "1" },
		memberRoles: { reader: "reader", viewer: "reader" },
		ownershipRole: "owner",
		groupSubjectTypes: ["team"],
		inheritingTypes: [],
		governedTypes: [],
		incarnations: {},
		priorMemberships: [],
		unrelatedAssignments: [assignment],
	},
	roleMap: {
		legacy: { label: "reader", rules: [allow, deny] },
		alias: { label: "viewer", rules: [deny, allow] },
	},
	owners: [owner],
	rows: [row],
};
function getPlan(input = source) {
	const result = planSharingImport(input);
	if (!result.ok) throw Error(JSON.stringify(result));
	return result.plan;
}
test("equivalent effective rules collapse deterministically with no expiry or deny loss", () => {
	const rows = [{ ...row, subject: { ...bob, id: "z" } }, { ...row, role: "alias" }, row, row];
	const plan = getPlan({ ...source, rows });
	const assignments = [assignment, { ...assignment, subject: alice }];
	const withAssignments = (unrelatedAssignments: typeof assignments) =>
		getPlan({ ...source, target: { ...source.target, unrelatedAssignments } });
	expect(withAssignments(assignments).planDigest).toBe(
		withAssignments(assignments.toReversed()).planDigest,
	);
	expect(
		getPlan({ ...source, owners: [{ ...owner, resourceId: "z" }, owner] }).chunks.map(
			(c) => c.body.resourceId,
		),
	).toEqual(["d", "z"]);
	expect(plan.chunks[0]?.body.members).toHaveLength(2);
	expect(getPlan({ ...source, rows: rows.toReversed() }).planDigest).toBe(plan.planDigest);
	expect(
		getPlan({
			...source,
			rows: [{ ...row, subject: { ...bob, type: "team" } }],
			acknowledgeGroupDenies: true,
		}).planDigest,
	).not.toBe(plan.planDigest);
});
test("the assignment limit counts one binding, not every resource a subject reaches", () => {
	const resourceIds = Array.from({ length: 257 }, (_, i) => `d${i}`);
	const owners = resourceIds.map((resourceId) => ({ ...owner, resourceId }));
	expect(getPlan({ ...source, owners, rows: [] }).chunks).toHaveLength(257);
	const rows = resourceIds.map((resourceId) => ({ ...row, resourceId }));
	expect(getPlan({ ...source, owners, rows }).chunks).toHaveLength(257);
	const priorMemberships = resourceIds.map((id) => ({ ...assignment, resourceId: `prior-${id}` }));
	expect(
		getPlan({ ...source, target: { ...source.target, priorMemberships } }).chunks,
	).toHaveLength(1);
	expect(getPlan({ ...source, rows: Array(257).fill(row) }).chunks[0]?.body.members).toHaveLength(
		1,
	);
	// One organization-wide assignment arrives expanded: one row on each resource.
	const admin = { type: "user", id: "admin" };
	const everywhere = (subject: typeof admin) =>
		resourceIds.map((resourceId) => ({ ...assignment, resourceId, subject }));
	for (const subject of [admin, alice, bob]) {
		const target = { ...source.target, unrelatedAssignments: everywhere(subject) };
		expect(getPlan({ ...source, target, owners, rows }).chunks).toHaveLength(257);
		const existing = { ...target, priorMemberships: everywhere(subject) };
		expect(
			getPlan({ ...source, target: existing, owners: [{ ...owner, resourceId: "new" }], rows: [] })
				.chunks,
		).toHaveLength(1);
	}
	// 255 other assignments on the same resource leave room for the imported one. One more does not.
	const held = (length: number) =>
		planSharingImport({
			...source,
			target: { ...source.target, unrelatedAssignments: Array(length).fill(assignment) },
		});
	expect(held(255).ok).toBe(true);
	expect(held(256)).toMatchObject({ ok: false, issues: [{ code: "ASSIGNMENT_LIMIT" }] });
	// Prior memberships of a resource outside the import count towards the same binding.
	const outside = (unrelated: number, prior: number) => {
		const existing = { ...assignment, resourceId: "outside" };
		return planSharingImport({
			...source,
			target: {
				...source.target,
				unrelatedAssignments: Array(unrelated).fill(existing),
				priorMemberships: Array(prior).fill(existing),
			},
		});
	};
	const refused = { ok: false, issues: [{ code: "ASSIGNMENT_LIMIT" }] };
	expect(outside(0, 257)).toMatchObject(refused);
	expect(outside(255, 2)).toMatchObject(refused);
	expect(outside(255, 1).ok).toBe(true);
});
test("every permission Core accepts is accepted in existing assignments", () => {
	const withPermission = (permission: string) => {
		const existing = {
			...assignment,
			resourceId: "other",
			rules: [{ effect: "allow", permission } as const],
		};
		return [{ unrelatedAssignments: [existing] }, { priorMemberships: [existing] }].map(
			(rows) => planSharingImport({ ...source, target: { ...source.target, ...rows } }).ok,
		);
	};
	for (const permission of ["doc:readAll", "doc:read-all", "doc:read.all", "Doc:*"])
		expect([permission, withPermission(permission)]).toEqual([permission, [true, true]]);
	for (const permission of [
		"doc",
		"doc:",
		":read",
		"doc:1read",
		"doc:read:all",
		"*:read",
		"doc:re ad",
		"constructor:read",
		"doc:constructor",
		"prototype:read",
		"doc:prototype",
		"constructor:*",
	])
		expect([permission, withPermission(permission)]).toEqual([permission, [false, false]]);
});
test("invalid inputs and changes of authority refuse without source text", () => {
	const secret = "secret-to-redact";
	for (const changes of [
		{ owners: [] },
		{ owners: [{ ...owner, unknown: secret }] },
		{ owners: [owner, owner] },
		{ owners: [{ ...owner, eligible: false }] },
		{ owners: [{ ...owner, tenantId: secret }] },
		{ owners: [{ ...owner, owner: { type: "team", id: secret } }] },
		{ rows: [{ ...row, role: secret }] },
		{ rows: [{ ...row, subject: alice }] },
		{ rows: [{ ...row, subject: { ...bob, type: "team" } }] },
		{ rows: [row, { ...row, expiresAt: "2030-01-01T00:00:00.000Z" }] },
		{ rows: [{ ...row, expiresAt: "2026-02-29T00:00:00.000Z" }] },
		{ roleMap: { legacy: { label: "reader", rules: [allow] } } },
		{ target: { ...source.target, unrelatedAssignments: Array(256).fill(assignment) } },
		{ target: { ...source.target, unrelatedAssignments: Array(257).fill(assignment) }, rows: [] },
		{ rows: Array(100001).fill(row) },
		{ target: { ...source.target, inheritingTypes: ["doc"] } },
		{ target: { ...source.target, governedTypes: ["doc"] } },
		{ target: { ...source.target, incarnations: { d: secret } } },
		{ target: { ...source.target, priorMemberships: [assignment] } },
		{
			rows: [
				{
					get subject() {
						throw Error(secret);
					},
				},
			],
		},
		{
			rows: new Proxy([], {
				ownKeys() {
					throw Error(secret);
				},
			}),
		},
		{ rows: [{ ...row, role: "constructor" }] },
	]) {
		const result = planSharingImport({ ...source, ...changes } as SharingImportSource);
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain(secret);
	}
	const { missingExpiry: _missing, ...implicit } = source;
	expect(planSharingImport(implicit).ok).toBe(false);
});
test("rollback binds the receipt, active deny overlap, time and restore epoch", () => {
	const plan = getPlan(),
		commit = {
			incarnation: "fresh",
			chunkDigest: plan.chunks[0]?.chunkDigest ?? "",
			planDigest: plan.planDigest,
			revision: "1",
			appliedAt: "2026-01-01T00:00:00.000Z",
		};
	const review = {
		plan,
		chunkIndex: 0,
		commit,
		revision: "1",
		incarnation: "fresh",
		restoreEpoch: "first",
		reviewedAt: commit.appliedAt,
		unrelatedAssignments: [assignment],
	};
	const result = planSharingImportRollback(review);
	expect(result.ok && result.plan.body.members.map((member) => member.subject)).toEqual([bob]);
	expect(result.ok && result.plan.body.denyLifting).toEqual(["doc:write"]);
	for (const changed of [{ revision: "2" }, { restoreEpoch: "next" }, { incarnation: "recreated" }])
		expect(planSharingImportRollback({ ...review, ...changed }).ok).toBe(false);
	const expired = planSharingImportRollback({
		...review,
		unrelatedAssignments: [{ ...assignment, expiresAt: commit.appliedAt }],
	});
	expect(expired.ok && expired.plan.body.denyLifting).toEqual([]);
	const wildcard = { ...deny, permission: "doc:*" };
	const p = { ...policy, roles: { ...policy.roles, base: { scope: "doc", rules: [wildcard] } } };
	const wider = getPlan({
		...source,
		target: { ...source.target, policy: p, policyDigest: policyDigestOf(p) },
		roleMap: { legacy: { label: "reader", rules: [allow, wildcard] } },
	});
	const wildcardReview = planSharingImportRollback({
		...review,
		plan: wider,
		commit: {
			...commit,
			chunkDigest: wider.chunks[0]?.chunkDigest ?? "",
			planDigest: wider.planDigest,
		},
	});
	expect(wildcardReview.ok && wildcardReview.plan.body.denyLifting).toEqual(["doc:*"]);
});
