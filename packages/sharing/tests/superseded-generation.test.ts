import { describe, expect, test } from "bun:test";
import type { PolicyRule } from "@rolebook/core";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	owner,
	type PolicyLab,
	projectRef,
	viewer,
} from "./policy-harness.js";

const readRule: PolicyRule = { effect: "allow", permission: "project:read" };

/**
 * The viewer may comment under generation 1 only. A peer instance publishes generation 2 after
 * this instance has cached generation 1 and the tenant.
 */
async function labBehindPeer(): Promise<PolicyLab & { readonly digest: string }> {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
	const cached = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
	expect(cached.allowed).toBe(true);
	const peer = await lab.open();
	const saved = await peer.policies.saveDraft({
		policy: contractPolicy("contract-v2"),
		actor: owner,
	});
	if (!saved.ok) throw new Error(saved.code);
	expect(
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner }),
	).toMatchObject({ ok: true, generation: "2" });
	return Object.assign(lab, { digest: saved.digest });
}

async function expectOutageFailsClosedThenGenerationTwo(lab: PolicyLab): Promise<void> {
	lab.inner.failWith(new Error("store down"));
	await expect(
		lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" }),
	).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
	lab.inner.failWith(undefined);
	const recovered = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
	expect(recovered.allowed).toBe(false);
	expect(lab.sharing.current().generation).toBe("2");
}

describe("a generation this instance knows is superseded", () => {
	test("is not served from the staleness window after a publish conflict", async () => {
		const lab = await labBehindPeer();
		expect(
			await lab.sharing.policies.publish({
				digest: lab.digest,
				expectedGeneration: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "2" });
		await expectOutageFailsClosedThenGenerationTwo(lab);
	});

	test("is not served from the staleness window after POLICY_GENERATION_CHANGED", async () => {
		const lab = await labBehindPeer();
		expect(
			await lab.tenant(owner).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "superseded-generation",
			}),
		).toMatchObject({ ok: false, code: "POLICY_GENERATION_CHANGED" });
		await expectOutageFailsClosedThenGenerationTwo(lab);
	});

	test("is not served from the staleness window after a custom-role generation conflict", async () => {
		const lab = await labBehindPeer();
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [readRule],
				expectedRevision: "0",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
		await expectOutageFailsClosedThenGenerationTwo(lab);
	});

	test("a conflict on the generation this instance already has keeps the staleness window", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "0",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "1" });
		lab.inner.failWith(new Error("store down"));
		const served = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(served.allowed).toBe(true);
	});

	test("a remote publish this instance has not seen keeps the staleness window", async () => {
		const lab = await labBehindPeer();
		lab.advance(1_000);
		lab.inner.failWith(new Error("store down"));
		const served = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(served.allowed).toBe(true);
		expect(served.decision?.policyVersion?.startsWith("1:")).toBe(true);
	});
});
