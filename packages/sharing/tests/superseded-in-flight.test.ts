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
const comment = { resource: projectRef, action: "comment" } as const;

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

type Source = "publish" | "define" | "execute";
const sources: readonly Source[] = ["publish", "define", "execute"];

interface Scenario {
	readonly lab: PolicyLab;
	readonly starter: ReturnType<ReturnType<PolicyLab["tenant"]>["authorize"]>;
	readonly joiner: ReturnType<ReturnType<PolicyLab["tenant"]>["authorize"]>;
	/** Lets the held pointer read return the generation-1 pointer it read before the mark. */
	readonly releaseRead: () => void;
}

/**
 * The viewer may comment under generation 1 only. A pointer read starts and is held after it has
 * read generation 1; a peer publishes generation 2; then `source` tells this instance that
 * generation 1 is superseded while the read is still held. A starter and a joiner share the read.
 */
async function markDuringHeldRead(source: Source): Promise<Scenario> {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
	expect((await lab.tenant(viewer).authorize(comment)).allowed).toBe(true);
	const peer = await lab.open();
	const saved = await peer.policies.saveDraft({
		policy: contractPolicy("contract-v2"),
		actor: owner,
	});
	if (!saved.ok) throw new Error(saved.code);

	// define and execute resolve generation 1 before the read starts and are held before the store.
	const held = latch();
	let entered = false;
	let marking: Promise<unknown> | undefined;
	if (source === "define") {
		lab.hooks.readTenantRoles = async (input) => {
			delete lab.hooks.readTenantRoles;
			entered = true;
			await held.promise;
			return lab.inner.readTenantRoles(input);
		};
		marking = lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [readRule],
			expectedRevision: "0",
			actor: owner,
		});
		await until(() => entered);
	}
	if (source === "execute") {
		const fence = lab.fenceEligibleSubjects;
		lab.fenceEligibleSubjects = async (input) => {
			lab.fenceEligibleSubjects = fence;
			entered = true;
			await held.promise;
			return fence(input);
		};
		marking = lab.tenant(owner).execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "superseded-in-flight",
		});
		await until(() => entered);
	}

	lab.advance(1_000);
	const read = latch();
	let started = false;
	lab.hooks.readActivePointer = async () => {
		delete lab.hooks.readActivePointer;
		const snapshot = await lab.inner.readActivePointer();
		started = true;
		await read.promise;
		return snapshot;
	};
	const starter = lab.tenant(viewer).authorize(comment);
	await until(() => started);
	expect(
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner }),
	).toMatchObject({ ok: true, generation: "2" });

	if (source === "publish") {
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "2" });
	} else {
		held.release();
		expect(await marking).toMatchObject({
			ok: false,
			code: source === "define" ? "GENERATION_CONFLICT" : "POLICY_GENERATION_CHANGED",
		});
	}
	const joiner = lab.tenant(viewer).authorize(comment);
	return { lab, starter, joiner, releaseRead: read.release };
}

function underGenerationTwo(result: { allowed: boolean; decision?: { policyVersion?: string } }) {
	expect(result.allowed).toBe(false);
	expect(result.decision?.policyVersion?.startsWith("2:")).toBe(true);
}

describe("a pointer read that started before the instance learned its generation is superseded", () => {
	for (const source of sources) {
		test(`cannot revive generation 1 for a later call during an outage (${source})`, async () => {
			const { lab, starter, joiner, releaseRead } = await markDuringHeldRead(source);
			releaseRead();
			underGenerationTwo(await starter);
			underGenerationTwo(await joiner);
			lab.inner.failWith(new Error("store down"));
			const later = await lab.tenant(viewer).authorize(comment);
			underGenerationTwo(later);
		});

		test(`fails the starter and the joiner closed when the store is down (${source})`, async () => {
			const { lab, starter, joiner, releaseRead } = await markDuringHeldRead(source);
			lab.inner.failWith(new Error("store down"));
			releaseRead();
			const settled = await Promise.allSettled([starter, joiner]);
			for (const outcome of settled) {
				expect(outcome.status).toBe("rejected");
				if (outcome.status === "rejected") {
					expect(outcome.reason).toBeInstanceOf(PolicyUnavailableError);
					expect(outcome.reason).toMatchObject({ reason: "STORE_UNREACHABLE" });
				}
			}
			await expect(lab.tenant(viewer).authorize(comment)).rejects.toMatchObject({
				reason: "STORE_UNREACHABLE",
			});
			lab.inner.failWith(undefined);
			underGenerationTwo(await lab.tenant(viewer).authorize(comment));
			expect(lab.sharing.current().generation).toBe("2");
		});
	}

	test("only a pointer read that started after the report can confirm the generation again", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const one = lab.sharing.current();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
		// A store that, after the report, still answers generation 1 confirms it: the read began later.
		lab.hooks.readActivePointer = async () => ({ generation: one.generation, digest: one.digest });
		const confirmed = await lab.tenant(viewer).authorize(comment);
		expect(confirmed.allowed).toBe(true);
		expect(confirmed.decision?.policyVersion?.startsWith("1:")).toBe(true);
	});

	test("fails closed with STALE when every read is overtaken by a new report, then recovers", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect((await lab.tenant(viewer).authorize(comment)).allowed).toBe(true);
		const one = lab.sharing.current();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
		lab.advance(1_000);
		let reads = 0;
		// Every pointer read answers generation 1, and a new conflict report arrives during each.
		lab.hooks.readActivePointer = async () => {
			reads += 1;
			const conflict = await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			});
			expect(conflict).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
			return { generation: one.generation, digest: one.digest };
		};
		const failed = lab.tenant(viewer).authorize(comment);
		await expect(failed).rejects.toBeInstanceOf(PolicyUnavailableError);
		await expect(failed).rejects.toMatchObject({ reason: "STALE" });
		expect(reads).toBeGreaterThan(0);
		expect(reads).toBeLessThanOrEqual(6);
		delete lab.hooks.readActivePointer;
		underGenerationTwo(await lab.tenant(viewer).authorize(comment));
	});
});

describe("a tenant load in flight when the instance learns its generation is superseded", () => {
	async function heldTenantLoad() {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect((await lab.tenant(viewer).authorize(comment)).allowed).toBe(true);
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		lab.advance(1_000);
		const held = latch();
		let entered = false;
		lab.hooks.readTenantRolesRevision = async (input) => {
			delete lab.hooks.readTenantRolesRevision;
			const revision = await lab.inner.readTenantRolesRevision(input);
			entered = true;
			await held.promise;
			return revision;
		};
		// Confirms generation 1, then waits in the tenant load.
		const pending = lab.tenant(viewer).authorize(comment);
		await until(() => entered);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
		return { lab, pending, release: held.release };
	}

	test("is not decided under the superseded generation", async () => {
		const { pending, release } = await heldTenantLoad();
		release();
		underGenerationTwo(await pending);
	});

	test("fails closed when the store is down", async () => {
		const { lab, pending, release } = await heldTenantLoad();
		lab.inner.failWith(new Error("store down"));
		release();
		await expect(pending).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		lab.inner.failWith(undefined);
		underGenerationTwo(await lab.tenant(viewer).authorize(comment));
	});

	test("fails closed with STALE when every tenant load is overtaken by a new report", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const one = lab.sharing.current();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		let loads = 0;
		// During every tenant load a peer publishes the next generation and this instance is told so.
		lab.hooks.readTenantRolesRevision = async (input) => {
			loads += 1;
			const active = lab.sharing.current().generation;
			const next = loads % 2 === 1 ? saved.digest : one.digest;
			await peer.policies.publish({ digest: next, expectedGeneration: active, actor: owner });
			expect(
				await lab.sharing.policies.publish({
					digest: next,
					expectedGeneration: active,
					actor: owner,
				}),
			).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
			return lab.inner.readTenantRolesRevision(input);
		};
		const failed = lab.tenant(viewer).authorize(comment);
		await expect(failed).rejects.toBeInstanceOf(PolicyUnavailableError);
		await expect(failed).rejects.toMatchObject({ reason: "STALE" });
		expect(loads).toBe(3);
		delete lab.hooks.readTenantRolesRevision;
		const quiet = await lab.tenant(viewer).authorize(comment);
		expect(quiet.decision?.policyVersion?.startsWith("4:")).toBe(true);
	});
});

describe("a pointer read that installs a generation older than the one a report named", () => {
	/**
	 * Generation 2 denies the viewer `comment`; generation 3 allows it again. The held read saw
	 * generation 2; a publish conflict then reports generation 3 as active.
	 */
	async function heldReadOfGenerationTwo() {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const one = lab.sharing.current();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
		lab.advance(1_000);
		const read = latch();
		let started = false;
		lab.hooks.readActivePointer = async () => {
			delete lab.hooks.readActivePointer;
			const snapshot = await lab.inner.readActivePointer();
			started = true;
			await read.promise;
			return snapshot;
		};
		const starter = lab.tenant(viewer).authorize(comment);
		await until(() => started);
		if (one.digest === null) throw new Error("no active digest");
		await peer.policies.publish({ digest: one.digest, expectedGeneration: "2", actor: owner });
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "3" });
		return { lab, starter, release: read.release };
	}

	test("decides under the reported generation, also during a later outage", async () => {
		const { lab, starter, release } = await heldReadOfGenerationTwo();
		release();
		const decided = await starter;
		expect(decided.allowed).toBe(true);
		expect(decided.decision?.policyVersion?.startsWith("3:")).toBe(true);
		lab.inner.failWith(new Error("store down"));
		const later = await lab.tenant(viewer).authorize(comment);
		expect(later.decision?.policyVersion?.startsWith("3:")).toBe(true);
	});

	test("fails closed when the store is down", async () => {
		const { lab, starter, release } = await heldReadOfGenerationTwo();
		lab.inner.failWith(new Error("store down"));
		release();
		await expect(starter).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		lab.inner.failWith(undefined);
		const recovered = await lab.tenant(viewer).authorize(comment);
		expect(recovered.decision?.policyVersion?.startsWith("3:")).toBe(true);
	});
});
