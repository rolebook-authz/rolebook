import { describe, expect, test } from "bun:test";
import { PolicyUnavailableError } from "../src/index.js";
import {
	contractPolicy,
	createPolicyLab,
	owner,
	type PolicyLab,
	projectRef,
	viewer,
} from "./policy-harness.js";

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

const reads = (lab: PolicyLab) => lab.counts.readActivePointer ?? 0;

/**
 * Generation 1 and 3 hold the v1 policy (the viewer may comment), generation 2 the v2 policy (the
 * viewer may not). A pointer read is held after it has read generation 2; meanwhile a peer
 * publishes generation 3 and a local publish conflict reports it. `start` begins the operation
 * whose `ensureFresh` starts the held read. Later pointer reads pass through unless `down` is set.
 */
async function heldReadBelowReport<T>(
	start: (lab: PolicyLab, digests: { readonly v2: string }) => Promise<T>,
) {
	const lab = await createPolicyLab();
	lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
	expect((await lab.tenant(viewer).authorize(comment)).allowed).toBe(true);
	const one = lab.sharing.current();
	if (one.digest === null) throw new Error("no active digest");
	const peer = await lab.open();
	const saved = await peer.policies.saveDraft({
		policy: contractPolicy("contract-v2"),
		actor: owner,
	});
	if (!saved.ok) throw new Error(saved.code);
	await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
	lab.advance(1_000);
	const read = latch();
	let held = false;
	let started = false;
	const control = { down: false };
	lab.hooks.readActivePointer = async () => {
		if (control.down) throw new Error("store down");
		if (held) return lab.inner.readActivePointer();
		held = true;
		const snapshot = await lab.inner.readActivePointer();
		started = true;
		await read.promise;
		return snapshot;
	};
	const before = reads(lab);
	const pending = start(lab, { v2: saved.digest });
	pending.then(
		() => undefined,
		() => undefined,
	);
	await until(() => started);
	await peer.policies.publish({ digest: one.digest, expectedGeneration: "2", actor: owner });
	expect(
		await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor: owner,
		}),
	).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "3" });
	return { lab, pending, release: read.release, control, before, v1: one.digest, v2: saved.digest };
}

describe("ensureFresh without runtimeFor while the active generation is superseded", () => {
	test("refresh() does not resolve with a generation below the reported one", async () => {
		const { lab, pending, release, before } = await heldReadBelowReport((lab) =>
			lab.sharing.refresh(),
		);
		release();
		expect((await pending).generation).toBe("3");
		// The held read installed generation 2; one more read found generation 3.
		expect(reads(lab) - before).toBe(2);
	});

	test("diff from the active generation uses the reported generation", async () => {
		const { lab, pending, release, before, v1, v2 } = await heldReadBelowReport((lab, { v2 }) =>
			lab.sharing.policies.diff({ from: "active", to: v2 }),
		);
		release();
		const diffed = await pending;
		expect(reads(lab) - before).toBe(2);
		expect(lab.sharing.current().generation).toBe("3");
		expect(diffed).toEqual(await lab.sharing.policies.diff({ from: v1, to: v2 }));
		expect(diffed).not.toEqual(await lab.sharing.policies.diff({ from: v2, to: v2 }));
	});

	test("refresh() fails closed with STORE_UNREACHABLE when the store is down", async () => {
		const { lab, pending, release, control } = await heldReadBelowReport((lab) =>
			lab.sharing.refresh(),
		);
		control.down = true;
		release();
		await expect(pending).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		expect(lab.sharing.current().generation).toBe("2");
		control.down = false;
		expect((await lab.sharing.refresh()).generation).toBe("3");
	});

	test("refresh() fails closed with STALE after exactly three overtaken refreshes", async () => {
		const lab = await createPolicyLab();
		const one = lab.sharing.current();
		if (one.digest === null) throw new Error("no active digest");
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor: owner });
		const v1 = one.digest;
		// Every read answers generation 1, and a new conflict report arrives during each.
		lab.hooks.readActivePointer = async () => {
			expect(
				await lab.sharing.policies.publish({
					digest: saved.digest,
					expectedGeneration: "1",
					actor: owner,
				}),
			).toMatchObject({ ok: false, code: "GENERATION_CONFLICT" });
			return { generation: "1", digest: v1 };
		};
		const before = reads(lab);
		const failed = lab.sharing.refresh();
		await expect(failed).rejects.toBeInstanceOf(PolicyUnavailableError);
		await expect(failed).rejects.toMatchObject({ reason: "STALE" });
		// Three refreshes, each a read and the one reread a report during it forces.
		expect(reads(lab) - before).toBe(6);
		delete lab.hooks.readActivePointer;
		expect((await lab.sharing.refresh()).generation).toBe("2");
	});
});

describe("a generation installed below the reported one and confirmed inside the interval", () => {
	/** Ends with generation 2 installed, not marked stale, just confirmed, and below generation 3. */
	async function installedBelowReport() {
		const scenario = await heldReadBelowReport((lab) => lab.tenant(viewer).authorize(comment));
		scenario.control.down = true;
		scenario.release();
		await expect(scenario.pending).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		expect(scenario.lab.sharing.current().generation).toBe("2");
		return scenario;
	}

	test("the next operation reads the pointer and fails closed while the store is down", async () => {
		const { lab } = await installedBelowReport();
		const before = reads(lab);
		await expect(lab.tenant(viewer).authorize(comment)).rejects.toMatchObject({
			reason: "STORE_UNREACHABLE",
		});
		expect(reads(lab) - before).toBe(1);
	});

	test("the next operation reads the pointer and decides under the reported generation", async () => {
		const { lab, control } = await installedBelowReport();
		control.down = false;
		const before = reads(lab);
		const decided = await lab.tenant(viewer).authorize(comment);
		expect(reads(lab) - before).toBe(1);
		expect(decided.allowed).toBe(true);
		expect(decided.decision?.policyVersion?.startsWith("3:")).toBe(true);
	});

	test("the next listVersions reads the pointer instead of returning under generation 2", async () => {
		const { lab } = await installedBelowReport();
		const before = reads(lab);
		await expect(lab.sharing.policies.listVersions({ limit: 10 })).rejects.toMatchObject({
			reason: "STORE_UNREACHABLE",
		});
		expect(reads(lab) - before).toBe(1);
	});
});

describe("a conflict on the generation this instance already has", () => {
	test("lets a pointer read in flight confirm that generation with one read", async () => {
		const lab = await createPolicyLab();
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(saved.code);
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
		const before = reads(lab);
		const pending = lab.sharing.refresh();
		await until(() => started);
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "0",
				actor: owner,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "1" });
		release(read);
		expect((await pending).generation).toBe("1");
		expect(reads(lab) - before).toBe(1);
	});
});

function release(gate: ReturnType<typeof latch>): void {
	gate.release();
}
