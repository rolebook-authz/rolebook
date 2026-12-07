import { describe, expect, test } from "bun:test";
import { diffPolicies } from "@rolebook/core";
import { InvalidCursorError } from "../src/index.js";
import {
	contractPolicy,
	createPolicyLab,
	owner,
	type PolicyLab,
	projectRef,
	viewer,
} from "./policy-harness.js";

const actor = owner;

async function savedV2(lab: PolicyLab): Promise<string> {
	const saved = await lab.sharing.policies.saveDraft({
		policy: contractPolicy("contract-v2"),
		actor,
	});
	if (!saved.ok) throw new Error(saved.code);
	return saved.digest;
}

/** Publish `digest` over generation 1 on the lab's own instance, which installs it in place. */
async function publishOn(lab: PolicyLab, digest: string): Promise<void> {
	const result = await lab.sharing.policies.publish({ digest, expectedGeneration: "1", actor });
	if (!result.ok) throw new Error(result.code);
}

function refused(pending: Promise<unknown>, code: string) {
	return expect(pending).rejects.toMatchObject({ code });
}

describe("versioned listing and audit request capture", () => {
	const malformedCursors: readonly unknown[] = [42, null, false, {}, ["cursor"]];

	test("a cursor that is not a string is INVALID_CURSOR, as plain sharing answers", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const api = lab.tenant(owner);
		for (const value of malformedCursors) {
			const cursor = value as never;
			const listed = api.listAccessible({ type: "project", action: "read", limit: 1, cursor });
			await expect(listed).rejects.toBeInstanceOf(InvalidCursorError);
			const access = api.listAccess({ type: "project", limit: 1, cursor });
			await expect(access).rejects.toBeInstanceOf(InvalidCursorError);
			const audit = api.auditHistory({ resource: projectRef, limit: 1, cursor });
			await expect(audit).rejects.toBeInstanceOf(InvalidCursorError);
		}
		// Refused before identity or any resource read.
		expect(lab.principalEntered).toBe(false);
		expect(lab.adapterReads).toBe(0);
	});

	test("limit, type and action are still checked before the cursor", async () => {
		const lab = await createPolicyLab();
		const api = lab.tenant(owner);
		const cursor = 42 as never;
		const ghost = { type: "ghost", id: "x" };
		await refused(
			api.listAccessible({ type: "project", action: "read", limit: 0, cursor }),
			"INVALID_LIMIT",
		);
		await refused(
			api.listAccessible({ type: "ghost", action: "read", limit: 1, cursor }),
			"UNKNOWN_RESOURCE_TYPE",
		);
		await refused(
			api.listAccessible({ type: "project", action: "ghost", limit: 1, cursor }),
			"UNKNOWN_ACTION",
		);
		await refused(api.listAccess({ type: "project", limit: 0, cursor }), "INVALID_LIMIT");
		await refused(api.listAccess({ type: "ghost", limit: 1, cursor }), "UNKNOWN_RESOURCE_TYPE");
		await refused(api.auditHistory({ resource: projectRef, limit: 0, cursor }), "INVALID_LIMIT");
		await refused(api.auditHistory({ resource: ghost, limit: 1, cursor }), "UNKNOWN_RESOURCE_TYPE");
	});

	test("an audit resource of a configured type with a malformed id is denied", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const api = lab.tenant(owner);
		const resource = { type: "project", id: 7 } as never;
		expect(await api.auditHistory({ resource, limit: 1 })).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		// The cursor is still opened first.
		await refused(api.auditHistory({ resource, limit: 1, cursor: 42 as never }), "INVALID_CURSOR");
	});

	test("audit input is captured before the policy refresh it awaits", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.advance(2_000); // Past refreshIntervalMs: the call reads the pointer first.
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		lab.hooks.readActivePointer = async () => {
			await gate;
			return lab.inner.readActivePointer();
		};
		const input: { resource: { type: string; id: string }; limit: number; cursor?: unknown } = {
			resource: { type: "project", id: projectRef.id },
			limit: 10,
		};
		const pending = lab.tenant(owner).auditHistory(input as never);
		input.limit = 0;
		input.resource.type = "ghost";
		input.cursor = 42;
		release();
		expect(await pending).toMatchObject({ ok: true, code: "LISTED" });
	});
});

describe("policies.diff resolves active once", () => {
	test("a publish between the two version reads does not change active-to-active", async () => {
		const lab = await createPolicyLab();
		const v2 = await savedV2(lab);
		expect(lab.sharing.current().generation).toBe("1");
		let armed = true;
		lab.hooks.readVersion = async (input) => {
			if (armed) {
				armed = false;
				// Deterministic interleaving: the diff's first read completes only after this
				// instance installed another generation.
				await publishOn(lab, v2);
			}
			return lab.inner.readVersion(input);
		};
		const reads = lab.counts.readVersion ?? 0;
		const result = await lab.sharing.policies.diff({ from: "active", to: "active" });
		expect(lab.sharing.current()).toMatchObject({ generation: "2", digest: v2 });
		const v1 = contractPolicy("contract-v1");
		expect(result).toEqual({ ok: true, code: "DIFFED", diff: diffPolicies(v1, v1) });
		// One read for the diff (both endpoints share it) and one for the publish.
		expect((lab.counts.readVersion ?? 0) - reads).toBe(2);
	});

	test("an explicit digest equal to the active one shares the same read", async () => {
		const lab = await createPolicyLab();
		const active = lab.sharing.current().digest;
		const reads = lab.counts.readVersion ?? 0;
		const result = await lab.sharing.policies.diff({ from: "active", to: active });
		expect(result).toMatchObject({ ok: true, code: "DIFFED" });
		expect((lab.counts.readVersion ?? 0) - reads).toBe(1);
	});
});

describe("previews and custom-role administration keep the generation they pinned", () => {
	const commenter = [
		{ effect: "allow" as const, permission: "project:read" },
		{ effect: "allow" as const, permission: "project:comment" },
	];

	test("customRoles.define checked under one generation never writes under the next", async () => {
		const lab = await createPolicyLab();
		const v2 = await savedV2(lab);
		let armed = true;
		lab.hooks.readTenantRoles = async (input) => {
			if (armed) {
				armed = false;
				await publishOn(lab, v2);
			}
			return lab.inner.readTenantRoles(input);
		};
		const define = () =>
			lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: commenter,
				expectedRevision: "0",
				actor,
			});
		// Checked against generation 1, where the viewer template still allows commenting, and
		// fenced on it: the store refuses the write because generation 2 is active.
		expect(await define()).toEqual({ ok: false, code: "GENERATION_CONFLICT" });
		expect(await lab.inner.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe("0");
		// Checked again under generation 2, the role is over its template.
		expect(await define()).toEqual({
			ok: false,
			code: "CEILING_EXCEEDED",
			permissions: ["project:comment"],
		});
	});

	test("customRoles.list reports the generation of the entry it returns", async () => {
		const lab = await createPolicyLab();
		await publishOn(lab, await savedV2(lab));
		expect(await lab.sharing.customRoles.list({ tenantId: "tenant_a" })).toMatchObject({
			ok: true,
			code: "LISTED",
			revision: "0",
			generation: "2",
		});
	});

	test("previewCustomRoles compares every tenant on a page with one generation", async () => {
		const lab = await createPolicyLab();
		for (const tenantId of ["tenant_a", "tenant_c"] as const) {
			const defined = await lab.sharing.customRoles.define({
				tenantId,
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: commenter,
				expectedRevision: "0",
				actor,
			});
			expect(defined).toMatchObject({ ok: true });
		}
		const v2 = await savedV2(lab);
		let armed = true;
		lab.hooks.readTenantRoles = async (input) => {
			if (armed) {
				armed = false;
				await publishOn(lab, v2);
			}
			return lab.inner.readTenantRoles(input);
		};
		const preview = await lab.sharing.policies.previewCustomRoles({ candidate: v2, limit: 10 });
		expect(lab.sharing.current().generation).toBe("2");
		expect(preview.ok).toBe(true);
		if (!preview.ok) return;
		const tenantIds = preview.tenants.map((tenant) => tenant.tenantId).sort();
		expect(tenantIds).toEqual(["tenant_a", "tenant_c"]);
		for (const tenant of preview.tenants) {
			expect(tenant.roles).toEqual([
				{
					resourceType: "project",
					name: "custom:commenter",
					activeStatus: "available",
					candidateStatus: "exceeds_template",
					// Unavailable under the candidate: its holders lose everything it granted.
					permissions: { gained: [], lost: ["project:comment", "project:read"] },
					permissionsAboveTemplate: ["project:comment"],
				},
			]);
		}
	});

	test("previewImpact evaluates the pinned generation when a publish lands mid-preview", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const v1 = lab.sharing.current().digest;
		const v2 = await savedV2(lab);
		let armed = true;
		lab.hooks.onResolvePrincipal = async () => {
			if (!armed) return;
			armed = false;
			await publishOn(lab, v2);
		};
		const impact = await lab.sharing.policies.previewImpact({
			candidate: v2,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(lab.sharing.current().generation).toBe("2");
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.active).toEqual({ generation: "1", digest: v1 });
		const changes = impact.changes.map((change) => [change.permission, change.after.allowed]);
		expect(changes).toEqual([["project:comment", false]]);
		expect(impact.summary).toMatchObject({ pairsEvaluated: 1, grantsLost: 1, subjectsLosing: 1 });
	});
});
