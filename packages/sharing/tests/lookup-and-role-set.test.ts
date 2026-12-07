import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	assertPolicyAuditEventFields,
	PolicyAdministrationError,
	type PolicyAuditEvent,
} from "../src/index.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const tenantId = "tenant_a";
const reader = {
	resourceType: "project",
	name: "custom:reader" as const,
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
};

describe("customRoles.set", () => {
	test("is present only when the policy store implements writeTenantRoleSet", async () => {
		// The lab's default store is a counting wrapper that lists the store methods it forwards,
		// without writeTenantRoleSet.
		const wrapped = await createPolicyLab();
		expect(typeof wrapped.store.writeTenantRoleSet).toBe("undefined");
		expect(wrapped.sharing.customRoles.set).toBeUndefined();
		const original = await createPolicyLab({ originalPolicyStore: true });
		expect(typeof original.sharing.customRoles.set).toBe("function");
	});

	test("refuses roles that are each valid but do not compile together, and writes nothing", async () => {
		// A base policy one role short of Core's 128: one custom role compiles beside it, two do
		// not, although each compiles on its own (TOO_MANY_ROLES, a limit).
		const base = contractPolicy("contract-v1");
		const filler = Object.fromEntries(
			Array.from({ length: 128 - 1 - Object.keys(base.roles).length }, (_, index) => [
				`filler_${index}`,
				{ scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			]),
		);
		const policy = definePolicy({
			version: "contract-v1",
			resources: base.resources,
			roles: { ...base.roles, ...filler },
		} as never) as ReturnType<typeof contractPolicy>;
		const lab = await createPolicyLab({ originalPolicyStore: true, policy });
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		const one = await set({ tenantId, roles: [reader], expectedRevision: "0", actor: owner });
		expect(one).toMatchObject({ ok: true, code: "SET" });
		const two = ["custom:a", "custom:b"].map((name) => ({
			...reader,
			name: name as `custom:${string}`,
		}));
		const refused = await set({ tenantId, roles: two, expectedRevision: "1", actor: owner });
		expect(refused).toEqual({ ok: false, code: "CUSTOM_ROLE_INVALID", reason: "limits" });
		expect(await lab.store.readTenantRolesRevision({ tenantId })).toBe("1");
	});

	test("answers GENERATION_CONFLICT for a set decided under another generation", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		const listed = await lab.sharing.customRoles.list({ tenantId });
		if (!listed.ok) throw new Error("no roles");
		const base = { tenantId, roles: [reader], expectedRevision: "0", actor: owner };
		expect(await set({ ...base, expectedGeneration: `${listed.generation}0` })).toEqual({
			ok: false,
			code: "GENERATION_CONFLICT",
		});
		expect(await set({ ...base, expectedGeneration: 7 as never })).toEqual({
			ok: false,
			code: "GENERATION_CONFLICT",
		});
		expect(await lab.store.readTenantRolesRevision({ tenantId })).toBe("0");
		expect(await set({ ...base, expectedGeneration: listed.generation })).toMatchObject({
			ok: true,
			code: "SET",
		});
	});

	for (const direction of ["widening", "narrowing"] as const) {
		const publishedThroughPeer = async () => {
			// Narrowing: v1 (viewer may comment) to v2 (it may not). Widening: the reverse.
			const [from, to] =
				direction === "narrowing"
					? (["contract-v1", "contract-v2"] as const)
					: (["contract-v2", "contract-v1"] as const);
			const lab = await createPolicyLab({
				originalPolicyStore: true,
				refreshIntervalMs: 60_000,
				policy: contractPolicy(from),
			});
			const peer = await lab.open({ refreshIntervalMs: 60_000 });
			const set = lab.sharing.customRoles.set;
			if (!set) throw new Error("set is present");
			const listed = await lab.sharing.customRoles.list({ tenantId });
			if (!listed.ok) throw new Error("no roles");
			const saved = await peer.policies.saveDraft({ policy: contractPolicy(to), actor: owner });
			if (!saved.ok) throw new Error(saved.code);
			const published = await peer.policies.publish({
				digest: saved.digest,
				expectedGeneration: listed.generation,
				actor: owner,
			});
			// Valid under one of the two policies only: read and comment on the viewer template.
			const commenter = {
				...reader,
				name: "custom:commenter" as const,
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:comment" },
				],
			};
			if (!published.ok) throw new Error(published.code);
			return { lab, set, listed, published, commenter };
		};

		test(`a stale instance told the generation another instance published (${direction}) validates under it`, async () => {
			const { lab, set, listed, published, commenter } = await publishedThroughPeer();
			const result = await set({
				tenantId,
				roles: [commenter],
				expectedRevision: listed.revision,
				expectedGeneration: published.generation,
				actor: owner,
			});
			if (direction === "widening") expect(result).toMatchObject({ ok: true, code: "SET" });
			else expect(result).toMatchObject({ ok: false, code: "CEILING_EXCEEDED" });
			expect(await lab.store.readTenantRolesRevision({ tenantId })).toBe(
				direction === "widening" ? "1" : "0",
			);
		});

		test(`a publish through another instance (${direction}) answers GENERATION_CONFLICT, never a validation refusal`, async () => {
			const { lab, set, listed, commenter } = await publishedThroughPeer();
			const result = await set({
				tenantId,
				roles: [commenter],
				expectedRevision: listed.revision,
				expectedGeneration: listed.generation,
				actor: owner,
			});
			expect(result).toEqual({ ok: false, code: "GENERATION_CONFLICT" });
			expect(await lab.store.readTenantRolesRevision({ tenantId })).toBe("0");
			// Read again: the answer is now computed against the generation the caller names.
			const again = await lab.sharing.customRoles.list({ tenantId });
			if (!again.ok) throw new Error("no roles");
			expect(again.generation).not.toBe(listed.generation);
			const retried = await set({
				tenantId,
				roles: [commenter],
				expectedRevision: again.revision,
				expectedGeneration: again.generation,
				actor: owner,
			});
			if (direction === "widening") expect(retried).toMatchObject({ ok: true, code: "SET" });
			else expect(retried).toMatchObject({ ok: false, code: "CEILING_EXCEEDED" });
		});
	}

	test("a revision conflict drops the instance's cached view of the tenant's roles", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true, refreshIntervalMs: 60_000 });
		const peer = await lab.open({ refreshIntervalMs: 60_000 });
		const first = await lab.sharing.customRoles.list({ tenantId });
		expect(first.ok && first.revision).toBe("0");
		const local = await peer.customRoles.define({
			tenantId,
			...reader,
			expectedRevision: "0",
			actor: owner,
		});
		expect(local).toMatchObject({ ok: true, revision: "1" });
		// This instance still serves its cached view.
		const cached = await lab.sharing.customRoles.list({ tenantId });
		expect(cached.ok && cached.revision).toBe("0");
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		const conflict = await set({
			tenantId,
			roles: [{ ...reader, name: "custom:other" }],
			expectedRevision: "0",
			actor: owner,
		});
		expect(conflict).toEqual({ ok: false, code: "REVISION_CONFLICT" });
		const fresh = await lab.sharing.customRoles.list({ tenantId });
		expect(fresh.ok && fresh.revision).toBe("1");
	});
});

describe("lookupExecution on a versioned instance", () => {
	const grant = {
		kind: "grantRole" as const,
		resource: projectRef,
		subject: editor,
		role: "viewer",
		idempotencyKey: "lookup-grant",
	};

	test("answers committed with the replay's result, and nothing else as proof", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const tenant = lab.tenant(owner);
		const lookup = tenant.lookupExecution;
		if (!lookup) throw new Error("versioned tenants offer lookupExecution");
		expect(await lookup(grant)).toEqual({ status: "not_found" });
		const applied = await tenant.execute(grant);
		expect(applied.ok).toBe(true);
		const reads = lab.adapterReads;
		const committed = await lookup(grant);
		const replay = await tenant.execute(grant);
		expect(replay).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		expect(committed).toEqual({ status: "committed", result: replay as never });
		expect(committed.status === "committed" && committed.result.policyVersion).toBeTruthy();
		expect(await lookup({ ...grant, role: "editor" })).toEqual({ status: "different_command" });
		// An eligible actor without access learns nothing about the record.
		expect(await lab.tenant(viewer).lookupExecution?.(grant)).toEqual({ status: "not_found" });
		expect(lab.adapterReads).toBeGreaterThan(reads);
		expect(await lookup({ ...grant, idempotencyKey: "" })).toEqual({
			status: "refused",
			code: "NOT_FOUND_OR_DENIED",
		});
		const malformed = lab.sharing.forTenant({
			tenantId: "tenant_a",
			actor: { type: "user", id: "" },
		});
		expect(await malformed.lookupExecution?.(grant)).toEqual({
			status: "refused",
			code: "NOT_TENANT_MEMBER",
		});
	});

	test("an actor without access gets the same answer for a recorded key and an unused one, even when the access check fails", async () => {
		let failReads = false;
		const lab = await createPolicyLab({
			wrapAdapter: (adapter) => ({
				...adapter,
				async readAccess(input) {
					if (failReads) throw new Error("read-only connection");
					return adapter.readAccess(input);
				},
			}),
		});
		lab.seed();
		const owners = lab.tenant(owner);
		expect((await owners.execute(grant)).ok).toBe(true);
		const outsiderLookup = lab.tenant(viewer).lookupExecution;
		if (!outsiderLookup) throw new Error("versioned tenants offer lookupExecution");
		failReads = true;
		expect(await outsiderLookup(grant)).toEqual({ status: "not_found" });
		expect(await outsiderLookup({ ...grant, idempotencyKey: "never-used" })).toEqual({
			status: "not_found",
		});
		// Even an actor with access gets not_found rather than an error when the check cannot run.
		expect(await owners.lookupExecution?.({ ...grant, role: "editor" })).toEqual({
			status: "not_found",
		});
		// The committing actor's own command needs no access check: it still answers committed.
		expect((await owners.lookupExecution?.(grant))?.status).toBe("committed");
	});

	test("answers POLICY_UNAVAILABLE, as execute does, when the tenant's policy cannot load", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.advance(5_001);
		lab.inner.failWith(new Error("store down"));
		const reads = lab.adapterReads;
		expect(await lab.tenant().lookupExecution?.(grant)).toEqual({
			status: "refused",
			code: "POLICY_UNAVAILABLE",
		});
		expect(lab.adapterReads).toBe(reads);
	});

	test("passes through a diagnostics-enabled tenant without being counted", async () => {
		const lab = await createPolicyLab({ diagnostics: {} });
		lab.seed();
		const tenant = lab.tenant(owner);
		expect((await tenant.execute(grant)).ok).toBe(true);
		const before = JSON.stringify(lab.sharing.diagnostics());
		const found = await tenant.lookupExecution?.(grant);
		expect(found?.status).toBe("committed");
		const after = lab.sharing.diagnostics();
		expect(JSON.stringify(after)).toBe(before);
		expect(Object.keys(after.operations)).not.toContain("lookupExecution");
	});
});

describe("assertPolicyAuditEventFields", () => {
	const valid: PolicyAuditEvent = {
		id: "evt",
		tenantId: "tenant_a",
		action: "custom_role.defined",
		resourceType: "project",
		roleName: "custom:a",
		digest: `sha256:${"ab".repeat(32)}`,
		generation: "3",
		actor: { type: "user", id: "owner" },
		occurredAt: new Date("2025-01-01T00:00:00.000Z"),
	};

	test("accepts every field as PolicyAuditEvent declares it, and only that", () => {
		expect(() => assertPolicyAuditEventFields(valid)).not.toThrow();
		const { digest: _d, generation: _g, resourceType: _r, roleName: _n, ...bare } = valid;
		expect(() => assertPolicyAuditEventFields(bare)).not.toThrow();
		expect(() =>
			assertPolicyAuditEventFields({ ...valid, generation: "9223372036854775807" }),
		).not.toThrow();
		const broken: readonly Partial<Record<keyof PolicyAuditEvent, unknown>>[] = [
			{ id: "" },
			{ tenantId: "" },
			{ action: "custom_role.renamed" },
			{ actor: null },
			{ actor: { type: "user" } },
			{ occurredAt: 0 },
			{ occurredAt: new Date(Number.NaN) },
			{ digest: "sha256:AB" },
			{ generation: "-1" },
			{ generation: "9223372036854775808" },
			{ resourceType: 1 },
			{ roleName: null },
		];
		for (const change of broken) {
			expect(() => assertPolicyAuditEventFields({ ...valid, ...change } as never)).toThrow(
				PolicyAdministrationError,
			);
		}
	});
});
