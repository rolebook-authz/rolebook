import { expect, test } from "bun:test";
import { canonicalPolicyJson } from "@rolebook/core";
import { policyDigest } from "../src/index.js";
import {
	authorizeManagedFields,
	getVersionedTransactionRuntime,
	getStaticTransactionRuntime,
	evaluateLoadedAccess,
} from "../src/internal/transaction-runtime.js";
import { contractPolicy, createPolicyLab, editor, owner, projectRef } from "./policy-harness.js";

async function loaded(lab: Awaited<ReturnType<typeof createPolicyLab>>) {
	const pointer = await lab.inner.readActivePointer();
	return {
		tenantId: "tenant_a",
		pointer,
		version: pointer.digest ? await lab.inner.readVersion({ digest: pointer.digest }) : undefined,
		tenantRoles: await lab.inner.readTenantRoles({ tenantId: "tenant_a" }),
		evaluatedAt: lab.now().toISOString(),
	};
}

test("transaction runtime uses supplied authority without refreshing or mutating cached policy", async () => {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: editor, role: "viewer" }]);
	const before = lab.sharing.current();
	expect(getStaticTransactionRuntime(lab.sharing)).toBeUndefined();
	const bridge = getVersionedTransactionRuntime(lab.sharing);
	expect(bridge.policyStore).toBe(lab.store);
	const input = await loaded(lab);
	const v2 = contractPolicy("contract-v2");
	const digest = policyDigest(v2);
	const counts = { ...lab.counts };
	const built = bridge.buildFromStoredState({
		...input,
		pointer: { generation: "2", digest },
		version: { ...required(input.version), digest, document: canonicalPolicyJson(v2) },
	});
	expect(lab.counts).toEqual(counts);
	expect(lab.sharing.current()).toEqual(before);
	expect(built.expectedPolicy).toEqual({ generation: "2", tenantRolesRevision: "0" });
	const principal = {
		eligible: true,
		subject: editor,
		tenantScope: { type: "workspace", id: "tenant_a" },
		assignments: [],
	};
	const state = required(
		await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [editor],
		}),
	);
	expect(
		evaluateLoadedAccess(
			built.runtime.access,
			{ tenantId: "tenant_a", actor: editor },
			{ resource: projectRef, action: "comment" },
			principal,
			state,
		).allowed,
	).toBe(false);
	expect(
		(await lab.tenant(editor).authorize({ resource: projectRef, action: "comment" })).allowed,
	).toBe(true);
	expect(() => getVersionedTransactionRuntime({ ...lab.sharing })).toThrow("original");
	expect(() =>
		bridge.buildFromStoredState({
			...input,
			version: { ...required(input.version), digest: `sha256:${"0".repeat(64)}` },
		}),
	).toThrow();
	expect(() => bridge.buildFromStoredState({ ...input, evaluatedAt: "bad" })).toThrow();
});

test("transaction and ordinary paths classify custom roles and evaluate identically", async () => {
	const lab = await createPolicyLab();
	const result = await lab.sharing.customRoles.define({
		tenantId: "tenant_a",
		resourceType: "project",
		name: "custom:updater",
		template: "editor",
		rules: [{ effect: "allow", permission: "project:update" }],
		expectedRevision: "0",
		actor: owner,
	});
	expect(result.ok).toBe(true);
	lab.seed(undefined, [{ subject: editor, role: "custom:updater" }]);
	const input = await loaded(lab);
	const built = getVersionedTransactionRuntime(lab.sharing).buildFromStoredState(input);
	expect(built.expectedPolicy.tenantRolesRevision).toBe("1");
	expect(built.policyVersion).toContain(";tenant-roles:1");
	const principal = {
		eligible: true,
		subject: editor,
		tenantScope: { type: "workspace", id: "tenant_a" },
		assignments: [],
	};
	const state = required(
		await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [editor],
		}),
	);
	for (const action of ["update", "read"]) {
		const tx = evaluateLoadedAccess(
			built.runtime.access,
			{ tenantId: "tenant_a", actor: editor },
			{ resource: projectRef, action },
			principal,
			state,
		);
		const ordinary = await lab.tenant(editor).authorize({ resource: projectRef, action });
		expect(tx).toEqual(ordinary);
	}
	expect(() =>
		getVersionedTransactionRuntime(lab.sharing).buildFromStoredState({
			...input,
			tenantRoles: {
				...input.tenantRoles,
				roles: [...input.tenantRoles.roles, ...input.tenantRoles.roles],
			},
		}),
	).toThrow();
	const retired = { ...required(input.tenantRoles.roles[0]), deletedAt: lab.now() };
	const unavailable = getVersionedTransactionRuntime(lab.sharing).buildFromStoredState({
		...input,
		tenantRoles: { revision: "2", roles: [retired] },
	});
	expect(
		evaluateLoadedAccess(
			unavailable.runtime.access,
			{ tenantId: "tenant_a", actor: editor },
			{ resource: projectRef, action: "update" },
			principal,
			state,
		).allowed,
	).toBe(false);
});

test("ordinary authorization preserves the request captured before identity I/O", async () => {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: editor, role: "viewer" }]);
	let release!: () => void;
	lab.principalWait = new Promise<void>((done) => {
		release = done;
	});
	const input = { resource: { ...projectRef }, action: "comment" };
	const result = lab.tenant(editor).authorize(input);
	// Wait until the request has been captured and the configured resolver is suspended.
	while (!lab.principalEntered) await Promise.resolve();
	input.action = "update";
	release();
	expect((await result).allowed).toBe(true);
	const built = getVersionedTransactionRuntime(lab.sharing).buildFromStoredState(await loaded(lab));
	await expect(
		built.runtime.access.callbacks.identity.resolvePrincipal({
			tenantId: "tenant_a",
			subject: editor,
		}),
	).rejects.toThrow("transaction-loaded");
	expect(built.runtime.access.clock.now().toISOString()).toBe(lab.now().toISOString());
	expect(() => built.runtime.access.callbacks.invitationTokens.digest("unused")).toThrow(
		"transaction-loaded",
	);
	await expect(
		built.runtime.access.callbacks.identity.matchesInvitationRecipient({
			tenantId: "tenant_a",
			principal: {
				eligible: true,
				subject: editor,
				tenantScope: { type: "workspace", id: "tenant_a" },
				assignments: [],
			},
			recipient: { type: "subject", subject: editor },
		}),
	).rejects.toThrow("transaction-loaded");

	expect(() => built.runtime.access.callbacks.invitationTokens.issue()).toThrow(
		"transaction-loaded",
	);
});

test("managed field evaluator rejects empty, nested, and case-colliding declarations", () => {
	const base = {
		access: {} as never,
		context: { tenantId: "tenant_a", actor: editor },
		request: { resource: projectRef, action: "update" },
		principal: {} as never,
		before: {} as never,
		after: {} as never,
	};
	for (const fields of [[], [{ field: "title.name" }], [{ field: "title" }, { field: "TITLE" }]]) {
		expect(() => authorizeManagedFields({ ...base, fields })).toThrow();
	}
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("Missing test fixture value");
	return value;
}

test("managed field evaluator checks every before field and then authoritative after state", async () => {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: editor, role: "editor" }]);
	const built = getVersionedTransactionRuntime(lab.sharing).buildFromStoredState(await loaded(lab));
	const before = required(
		await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [editor],
		}),
	);
	const input = {
		access: built.runtime.access,
		context: { tenantId: "tenant_a", actor: editor },
		request: { resource: projectRef, action: "update" },
		principal: {
			eligible: true,
			subject: editor,
			tenantScope: { type: "workspace", id: "tenant_a" },
			assignments: [],
		},
		before,
		after: before,
		fields: [{ field: "title" }, { field: "visibility" }],
	};
	const allowed = authorizeManagedFields(input);
	expect(allowed.allowed).toBe(true);
	if (allowed.allowed)
		expect(allowed.decisions.map((x) => x.field)).toEqual(["title", "visibility"]);
	const revoked = { ...before, memberships: [] };
	expect(authorizeManagedFields({ ...input, before: revoked })).toMatchObject({
		allowed: false,
		phase: "before",
		field: "title",
	});
	expect(authorizeManagedFields({ ...input, after: revoked })).toMatchObject({
		allowed: false,
		phase: "after",
		field: "title",
	});
	expect(() =>
		authorizeManagedFields({ ...input, fields: [{ field: "title" }, { field: "TITLE" }] }),
	).toThrow("unique");
});
