import { describe, expect, test } from "bun:test";
import type { PolicyRule } from "@rolebook/core";
import { PolicyUnavailableError } from "../src/index.js";
import { createPolicyLab, editor, owner, type PolicyLab, projectRef } from "./policy-harness.js";

const readRule: PolicyRule = { effect: "allow", permission: "project:read" };

async function until(ready: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200 && !ready(); attempt += 1) await Promise.resolve();
	expect(ready()).toBe(true);
}

function latch() {
	let release: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

function define(
	sharing: PolicyLab["sharing"],
	name: string,
	expectedRevision: string,
): ReturnType<PolicyLab["sharing"]["customRoles"]["define"]> {
	return sharing.customRoles.define({
		tenantId: "tenant_a",
		resourceType: "project",
		name: name as never,
		template: "viewer",
		rules: [readRule],
		expectedRevision,
		actor: owner,
	});
}

/** The editor reads the project only through `custom:reader`, cached at revision 1. */
async function labWithReader(): Promise<PolicyLab> {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: editor, role: "custom:reader" }]);
	expect(await define(lab.sharing, "custom:reader", "0")).toMatchObject({
		ok: true,
		revision: "1",
	});
	const cached = await lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
	expect(cached.allowed).toBe(true);
	return lab;
}

/** Holds the next `readTenantRolesRevision` call on a latch; every later call passes through. */
function holdRevisionReads(lab: PolicyLab) {
	let next: ReturnType<typeof latch> | undefined;
	let held = 0;
	lab.hooks.readTenantRolesRevision = async (input) => {
		const current = next;
		next = undefined;
		if (current) {
			held += 1;
			await current.promise;
		}
		return lab.inner.readTenantRolesRevision(input);
	};
	return {
		hold() {
			const gate = latch();
			next = gate;
			return gate;
		},
		held: () => held,
	};
}

async function removeReader(lab: PolicyLab, expectedRevision: string): Promise<void> {
	expect(
		await lab.sharing.customRoles.remove({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			expectedRevision,
			actor: owner,
		}),
	).toMatchObject({ ok: true, code: "REMOVED" });
}

describe("local tenant invalidation", () => {
	test("a caller that joins a load discarded after two invalidations never gets the removed role", async () => {
		const lab = await labWithReader();
		lab.advance(1_000);
		const reads = holdRevisionReads(lab);
		const first = reads.hold();
		const starter = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		await until(() => reads.held() === 1);
		await removeReader(lab, "1");
		const second = reads.hold();
		first.release();
		await until(() => reads.held() === 2);
		expect(await define(lab.sharing, "custom:other", "2")).toMatchObject({ ok: true });
		// Starts after REMOVED returned, and joins the load that is still running.
		const joiner = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		second.release();
		expect((await joiner).allowed).toBe(false);
		expect((await starter).allowed).toBe(false);
	});

	test("three invalidations during one load: neither the starter nor a joiner sees the removed role", async () => {
		const lab = await labWithReader();
		await removeReader(lab, "1");
		const reads = holdRevisionReads(lab);
		const first = reads.hold();
		// Starts after REMOVED returned and starts the load.
		const starter = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		await until(() => reads.held() === 1);
		expect(await define(lab.sharing, "custom:one", "2")).toMatchObject({ ok: true });
		const second = reads.hold();
		first.release();
		await until(() => reads.held() === 2);
		expect(await define(lab.sharing, "custom:two", "3")).toMatchObject({ ok: true });
		expect(await define(lab.sharing, "custom:three", "4")).toMatchObject({ ok: true });
		const joiner = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		second.release();
		expect((await starter).allowed).toBe(false);
		expect((await joiner).allowed).toBe(false);
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed).toMatchObject({ ok: true, revision: "5" });
		if (listed.ok) {
			expect(listed.roles.find((role) => role.name === "custom:reader")?.status).toBe("retired");
			expect(listed.roles.find((role) => role.name === "custom:three")?.status).toBe("available");
		}
	});

	test("a tenant that keeps being invalidated fails closed with STALE, then the next quiet call loads current roles", async () => {
		const lab = await labWithReader();
		let defined = 0;
		lab.hooks.readTenantRolesRevision = async (input) => {
			defined += 1;
			const revision = await lab.inner.readTenantRolesRevision(input);
			expect(await define(lab.sharing, `custom:churn_${defined}`, revision)).toMatchObject({
				ok: true,
			});
			return lab.inner.readTenantRolesRevision(input);
		};
		// Invalidate the cached entry so that the next call has to load the tenant.
		expect(await define(lab.sharing, "custom:start", "1")).toMatchObject({ ok: true });
		const failed = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		await expect(failed).rejects.toBeInstanceOf(PolicyUnavailableError);
		await expect(failed).rejects.toMatchObject({ reason: "STALE" });
		expect(defined).toBeGreaterThan(0);
		expect(defined).toBeLessThanOrEqual(6);
		delete lab.hooks.readTenantRolesRevision;
		const quiet = await lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		expect(quiet.allowed).toBe(true);
		const revision = await lab.inner.readTenantRolesRevision({ tenantId: "tenant_a" });
		expect(quiet.decision?.policyVersion?.endsWith(`;tenant-roles:${revision}`)).toBe(true);
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed).toMatchObject({ ok: true, revision });
		if (listed.ok) {
			expect(listed.roles.map((role) => role.name)).toContain(`custom:churn_${defined}`);
		}
	});

	test("an entry invalidated by a local remove is not served from the staleness window", async () => {
		const lab = await labWithReader();
		await removeReader(lab, "1");
		lab.inner.failWith(new Error("store down"));
		await expect(
			lab.tenant(editor).authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		lab.inner.failWith(undefined);
		expect(
			(await lab.tenant(editor).authorize({ resource: projectRef, action: "read" })).allowed,
		).toBe(false);
	});

	test("a write under a superseded tenant revision still gets TENANT_ROLES_CHANGED", async () => {
		const lab = await labWithReader();
		const peer = await lab.open();
		expect(await define(peer, "custom:peer", "1")).toMatchObject({ ok: true, revision: "2" });
		const granted = await lab.tenant(owner).execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "superseded-revision",
		});
		expect(granted).toMatchObject({ ok: false, code: "TENANT_ROLES_CHANGED" });
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed).toMatchObject({ ok: true, revision: "2" });
	});
});
