import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import {
	planSharingImport,
	planSharingImportRollback,
	policyDigestOf,
	type SharingImportSource,
} from "../src/index.js";
import { countCalls } from "./operations.js";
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
test("the 256-assignment budget includes every group that could overlap a direct member or owner", () => {
	const teams = ["editors", "reviewers"].map((id) => ({
		...row,
		subject: { type: "team", id },
	}));
	const outsider = { type: "user", id: "c" };
	for (const subject of [alice, bob, outsider]) {
		for (const count of [1, 2]) {
			const groups = teams.slice(0, count);
			// Duplicate source rows collapse. A group can reach someone with no direct row too.
			const rows = [...groups, row, ...groups, row];
			const plan = (held: number) =>
				planSharingImport({
					...source,
					rows,
					acknowledgeGroupDenies: true,
					target: {
						...source.target,
						unrelatedAssignments: Array(held).fill({ ...assignment, subject }),
					},
				});
			const room = 256 - count - (subject === outsider ? 0 : 1);
			expect(plan(room).ok).toBe(true);
			expect(plan(room + 1)).toMatchObject({ ok: false, issues: [{ code: "ASSIGNMENT_LIMIT" }] });
		}
	}
});
test("existing group rows overlap by resource across unrelated assignments and prior memberships", () => {
	const group = { ...assignment, subject: { type: "team", id: "editors" } };
	const prior = { ...assignment, subject: { type: "department", id: "design" } };
	const plan = (held: number, resourceId: string) =>
		planSharingImport({
			...source,
			target: {
				...source.target,
				groupSubjectTypes: ["team", "department"],
				unrelatedAssignments: [...Array(held).fill(assignment), group],
				priorMemberships: [{ ...prior, resourceId }],
			},
			owners: [{ ...owner, resourceId: "new" }],
			rows: [],
		});
	expect(plan(254, "d").ok).toBe(true);
	expect(plan(255, "d")).toMatchObject({ ok: false, issues: [{ code: "ASSIGNMENT_LIMIT" }] });
	expect(plan(255, "elsewhere").ok).toBe(true);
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

/** A rollback review of the plan's first resource, with what already holds access to it. */
function rollbackOf(
	input: SharingImportSource,
	unrelatedAssignments: SharingImportSource["target"]["unrelatedAssignments"],
) {
	const plan = getPlan(input);
	const appliedAt = "2026-01-01T00:00:00.000Z";
	return {
		plan,
		chunkIndex: 0,
		commit: {
			incarnation: "fresh",
			chunkDigest: plan.chunks[0]?.chunkDigest ?? "",
			planDigest: plan.planDigest,
			revision: "1",
			appliedAt,
		},
		revision: "1",
		incarnation: "fresh",
		restoreEpoch: "first",
		reviewedAt: appliedAt,
		unrelatedAssignments,
	};
}
/** The source with members whose role denies `permission`. */
function denying(permission: string, rows: SharingImportSource["rows"]): SharingImportSource {
	const denied = { effect: "deny", permission } as const;
	const changed = {
		...policy,
		roles: { ...policy.roles, base: { scope: "doc", rules: [denied] } },
	};
	return {
		...source,
		acknowledgeGroupDenies: true,
		target: { ...source.target, policy: changed, policyDigest: policyDigestOf(changed) },
		roleMap: { legacy: { label: "reader", rules: [allow, denied] } },
		rows,
	};
}
test("the digests of an import plan and its rollback review are fixed", () => {
	const review = rollbackOf(source, [assignment]);
	const rollback = planSharingImportRollback(review);
	expect([
		review.plan.planDigest,
		review.plan.manifest.sourceDigest,
		review.plan.manifest.targetDigest,
		review.plan.chunks[0]?.chunkDigest,
		rollback.ok && rollback.plan.rollbackDigest,
	]).toEqual([
		"38dc71e372e96bc8e1a36a522272bb2bb20e5fc3322b93031df85ac45f501bf3",
		"ad09807a9884327f002802bf7498d45b1c88433b563cc3cc528c2e5f29ed84e1",
		"c02cab8c78718b18ff24a5de3461acb581bd726fb9be85802dc9dcee8b8cf411",
		"391c2d3544de48c100076c2a6fa53720b9b64a1831b6988f45b728ade2d59229",
		"c2f1b01d688b108349db9e81f8efe7e46a487d34c40455051dc387652a5c99a3",
	]);
});
test("rollback review keeps exact and wildcard overlap, and groups and direct subjects, apart", () => {
	const team = { type: "team", id: "x" };
	const lifted = (
		denied: string,
		allowed: string,
		holder = bob,
		member = bob,
		effect: "allow" | "deny" = "allow",
	) => {
		const result = planSharingImportRollback(
			rollbackOf(denying(denied, [{ ...row, subject: member }]), [
				{ ...assignment, subject: holder, rules: [{ effect, permission: allowed }] },
			]),
		);
		return result.ok && result.plan.body.denyLifting;
	};
	const carol = { type: "user", id: "c" };
	// An exact deny overlaps the same permission or its wildcard, not another action.
	expect(lifted("doc:write", "doc:write")).toEqual(["doc:write"]);
	expect(lifted("doc:write", "doc:*")).toEqual(["doc:write"]);
	expect(lifted("doc:write", "doc:read")).toEqual([]);
	// A wildcard deny overlaps every allow on its own resource type only.
	expect(lifted("doc:*", "doc:read")).toEqual(["doc:*"]);
	expect(lifted("doc:*", "docs:read")).toEqual([]);
	expect(lifted("doc:*", "doc:read", bob, bob, "deny")).toEqual([]);
	// Another user's access is not this member's. A group's may be, and any may be a group's.
	expect(lifted("doc:*", "doc:read", carol)).toEqual([]);
	expect(lifted("doc:*", "doc:read", team)).toEqual(["doc:*"]);
	expect(lifted("doc:*", "doc:read", carol, team)).toEqual(["doc:*"]);
	expect(lifted("doc:write", "doc:read", carol, team)).toEqual([]);
});
test("a rollback review refuses a manifest whose group types are not a list", () => {
	const review = rollbackOf(source, []);
	for (const groupSubjectTypes of [undefined, "team"]) {
		const { groupSubjectTypes: _types, ...rest } = review.plan.manifest;
		const manifest = groupSubjectTypes === undefined ? rest : { ...rest, groupSubjectTypes };
		const planDigest = createHash("sha256").update(canonicalValueJson(manifest)).digest("hex");
		expect(
			planSharingImportRollback({
				...review,
				plan: { ...review.plan, manifest, planDigest },
				commit: { ...review.commit, planDigest },
			} as never),
		).toMatchObject({ ok: false, issues: [{ code: "INVALID_INPUT" }] });
	}
});
test("a rollback review reads each allow and each deny a fixed number of times", () => {
	const visits = (members: number, allows: number) => {
		const review = rollbackOf(
			denying(
				"doc:*",
				Array.from({ length: members }, (_, i) => ({ ...row, subject: { ...bob, id: `m${i}` } })),
			),
			[
				{
					...assignment,
					subject: { type: "team", id: "x" },
					rules: Array.from({ length: allows }, (_, i) => ({
						effect: "allow",
						permission: `other:a${i}`,
					})),
				},
			],
		);
		return countCalls(
			String.prototype,
			"split",
			(_, separator) => separator === ":",
			() => expect(planSharingImportRollback(review).ok).toBe(true),
		);
	};
	const base = visits(1, 1);
	const perMember = visits(2, 1) - base;
	const perAllow = visits(1, 2) - base;
	expect(visits(200, 300)).toBe(base + 199 * perMember + 299 * perAllow);
});
test("member order and role aliases cost no repeated serialization", () => {
	const members = Array.from({ length: 256 }, (_, i) => ({
		...row,
		// 77 is odd, so this visits every id once, out of order.
		subject: { ...bob, id: `m${String((i * 77) % 256).padStart(3, "0")}` },
	}));
	const sorted = members.toSorted((a, b) => (a.subject.id < b.subject.id ? -1 : 1));
	const serialized = (rows: typeof members) =>
		countCalls(
			JSON,
			"stringify",
			(_, value) => typeof value === "string" && /^m\d{3}$/.test(value),
			() => getPlan({ ...source, rows }),
		);
	expect(getPlan({ ...source, rows: members })).toEqual(getPlan({ ...source, rows: sorted }));
	expect(serialized(members)).toBe(serialized(sorted));
	// Each more alias adds the cost of reading its own rules, not of the configured role's again.
	const aliased = (count: number) => {
		const roleMap = Object.fromEntries(
			Array.from({ length: count }, (_, i) => [`alias${i}`, { label: "reader", rules: [deny] }]),
		);
		const plain = { ...policy.roles, reader: { scope: "doc", rules: [deny] } };
		const changed = { ...policy, roles: plain };
		const target = { ...source.target, policy: changed, policyDigest: policyDigestOf(changed) };
		return countCalls(
			JSON,
			"stringify",
			(_, value) => value === deny.permission,
			() => getPlan({ ...source, target, roleMap, rows: [] }),
		);
	};
	// Once to compare the alias's rules, once for the source digest.
	expect(aliased(11) - aliased(1)).toBe(20);
});
