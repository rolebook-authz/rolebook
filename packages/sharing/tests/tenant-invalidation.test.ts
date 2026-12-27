import { describe, expect, test } from "bun:test";
import type { PolicyRule } from "@rolebook/core";
import { PolicyUnavailableError } from "../src/index.js";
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

describe("concurrent tenant loads in a cache of one", () => {
	const projectC = { type: "project", id: "project_c" };

	/** Tenants A and C on an instance that caches one entry per tier. */
	async function crowdedLab(withRoles: boolean): Promise<PolicyLab> {
		const lab = await createPolicyLab({ tenantCacheSize: 1 });
		lab.seed("project_1", [], "tenant_a");
		lab.seed("project_c", [], "tenant_c");
		if (withRoles) {
			const peer = await lab.open();
			for (const [tenantId, name] of [
				["tenant_a", "custom:a"],
				["tenant_c", "custom:c"],
			] as const)
				expect(
					await peer.customRoles.define({
						tenantId,
						resourceType: "project",
						name,
						template: "viewer",
						rules: [readRule],
						expectedRevision: "0",
						actor: owner,
					}),
				).toMatchObject({ ok: true });
		}
		lab.counts.readTenantRoles = 0;
		return lab;
	}

	/** Holds the role reads of both tenants until both have started, then releases them together. */
	function lockstep(lab: PolicyLab): void {
		const gate = latch();
		let arrived = 0;
		lab.hooks.readTenantRoles = async (input) => {
			const roles = await lab.inner.readTenantRoles(input);
			arrived += 1;
			if (arrived === 2) gate.release();
			await gate.promise;
			return roles;
		};
	}

	for (const withRoles of [false, true]) {
		const tier = withRoles ? "with custom roles" : "without custom roles";
		test(`two tenants ${tier} that load in lockstep both decide on their own data`, async () => {
			const lab = await crowdedLab(withRoles);
			lockstep(lab);
			const [a, c] = await Promise.all([
				lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" }),
				lab.tenant(owner, "tenant_c").authorize({ resource: projectC, action: "read" }),
			]);
			expect([a.allowed, c.allowed]).toEqual([true, true]);
			// Each load is used directly, so the eviction costs no extra read.
			expect(lab.counts.readTenantRoles).toBe(2);
		});
	}

	test("two lists that load in lockstep each return their own tenant's roles", async () => {
		const lab = await crowdedLab(true);
		lockstep(lab);
		const [a, c] = await Promise.all([
			lab.sharing.customRoles.list({ tenantId: "tenant_a" }),
			lab.sharing.customRoles.list({ tenantId: "tenant_c" }),
		]);
		expect(a.ok && a.roles.map((role) => role.name)).toEqual(["custom:a"]);
		expect(c.ok && c.roles.map((role) => role.name)).toEqual(["custom:c"]);
	});

	test("a cold load that two invalidations overtake loads again and sees both changes", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "custom:reader" }]);
		const reads = holdRevisionReads(lab);
		const first = reads.hold();
		const cold = lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		await until(() => reads.held() === 1);
		expect(await define(lab.sharing, "custom:reader", "0")).toMatchObject({ ok: true });
		const second = reads.hold();
		first.release();
		await until(() => reads.held() === 2);
		expect(await define(lab.sharing, "custom:other", "1")).toMatchObject({ ok: true });
		second.release();
		const decided = await cold;
		expect(decided.allowed).toBe(true);
		expect(decided.decision?.policyVersion?.endsWith(";tenant-roles:2")).toBe(true);
	});

	test("an outage never serves an entry another tenant evicted", async () => {
		const lab = await crowdedLab(true);
		const readA = () =>
			lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" });
		expect((await readA()).allowed).toBe(true);
		lab.advance(1_000);
		let outage = latch();
		let entered = false;
		let down = true;
		lab.hooks.readTenantRolesRevision = async (input) => {
			if (input.tenantId !== "tenant_a" || !down) return lab.inner.readTenantRolesRevision(input);
			entered = true;
			await outage.promise;
			throw new Error("store down");
		};
		// Still cached: the outage is tolerated within the staleness window.
		const tolerated = readA();
		await until(() => entered);
		outage.release();
		expect((await tolerated).allowed).toBe(true);
		// Evicted while the failing read runs: nothing may stand in for the store.
		outage = latch();
		entered = false;
		const refused = readA();
		await until(() => entered);
		expect(
			(await lab.tenant(owner, "tenant_c").authorize({ resource: projectC, action: "read" }))
				.allowed,
		).toBe(true);
		outage.release();
		await expect(refused).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		down = false;
		expect((await readA()).allowed).toBe(true);
	});
});

describe("a generation installed while a tenant load finishes", () => {
	test("the caller loads again and decides under the newer generation", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);

		// A publish whose activation is stored, but not yet reported to this instance.
		const activation = latch();
		let activated = false;
		const activate = lab.store.activate;
		lab.store.activate = async (input) => {
			const result = await activate(input);
			activated = true;
			await activation.promise;
			return result;
		};
		const publishing = lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor: owner,
		});
		await until(() => activated);

		// A cold load under generation 1 that waits for its role rows.
		const rows = await lab.inner.readTenantRoles({ tenantId: "tenant_a" });
		const readTenantRoles = lab.store.readTenantRoles;
		const held = latch();
		const firstRead = held.promise.then(() => rows);
		let reads = 0;
		lab.store.readTenantRoles = (input) => {
			reads += 1;
			return reads === 1 ? firstRead : readTenantRoles(input);
		};
		const deciding = lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		await until(() => reads === 1);
		expect(lab.sharing.current().generation).toBe("1");

		// The load registered on the rows first, so it installs its entry under generation 1. The
		// publish then installs generation 2 before the finished load reaches its caller.
		void firstRead.then(() => activation.release());
		held.release();
		const decided = await deciding;
		expect(await publishing).toMatchObject({ ok: true, generation: "2" });

		// Generation 1 lets a viewer comment; generation 2 does not.
		expect(decided.allowed).toBe(false);
		expect(decided.decision?.policyVersion?.startsWith("2:")).toBe(true);
		// The second read is the retry: the first load finished under generation 1.
		expect(reads).toBe(2);
	});
});
