/** The state-store contract every store meets: memory, SQLite and PostgreSQL run the same checks. */
import { expect } from "bun:test";
import {
	type ConnectorAdmission,
	type ConnectorStateStore,
	MAX_SEQUENCE_STEP,
} from "../src/index.js";

export const H1 = "1".repeat(64);
export const H2 = "2".repeat(64);

export const admission = (
	commandId: string,
	seq: number,
	extra: Partial<ConnectorAdmission> = {},
): ConnectorAdmission => ({
	tenantId: "t",
	commandId,
	seq,
	payloadHash: H1,
	resourceType: "project",
	resourceId: "prj_1",
	expiresAt: 1_000_000,
	...extra,
});

/**
 * `store` and `other` are two stores of one database for two environments; `twin`, when given, is
 * a second store of the same environment through another connection.
 */
export async function storeContract(
	store: ConnectorStateStore,
	other: ConnectorStateStore,
	twin: ConnectorStateStore = store,
) {
	expect(store.environmentId).not.toBe(other.environmentId);
	expect(await store.highestCommittedSeq()).toBe(0);
	await expect(store.admitCommand(admission("zero", 0))).rejects.toThrow("sequence");
	expect(await store.admitCommand(admission("c5", 5))).toBe("admitted");
	// The command ID is bound once per environment: from either connection, any tenant or hash.
	expect(await twin.admitCommand(admission("c5", 5, { payloadHash: H2 }))).toBe("exists");
	expect(await twin.admitCommand(admission("c5", 9, { tenantId: "u" }))).toBe("exists");
	expect(await store.readReceipt("c5")).toEqual({
		tenantId: "t",
		seq: 5,
		payloadHash: H1,
		resourceType: "project",
		resourceId: "prj_1",
		expiresAt: 1_000_000,
		state: "pending",
		outcome: undefined,
	});
	// An equal or lower sequence of another command is refused; a higher one is admitted.
	expect(await twin.admitCommand(admission("c4", 4))).toBe("stale");
	expect(await twin.admitCommand(admission("c5b", 5))).toBe("stale");
	expect(await store.readReceipt("c4")).toBeUndefined();
	expect(await twin.admitCommand(admission("c7", 7))).toBe("admitted");
	// A step beyond the bound is refused and moves nothing: the next sequence is still admitted.
	expect(await store.admitCommand(admission("far", 7 + MAX_SEQUENCE_STEP + 1))).toBe("jump");
	expect(await store.readReceipt("far")).toBeUndefined();
	expect(await store.admitCommand(admission("c8", 8))).toBe("admitted");
	expect(await store.admitCommand(admission("edge", 8 + MAX_SEQUENCE_STEP))).toBe("admitted");
	// The other environment has its own sequence and command IDs.
	expect(await other.admitCommand(admission("c5", 1))).toBe("admitted");
	expect((await other.readReceipt("c5"))?.seq).toBe(1);
	// Every unresolved admission below a sequence counts, not only the lowest.
	expect(await store.hasUnresolvedBefore(8)).toBe(true);
	expect(await store.hasUnresolvedBefore(5)).toBe(false);
	// Exactly one transition from `pending` wins, and only while the expiry holds.
	const own = { commandId: "c5", payloadHash: H1 };
	expect(
		await store.transition({ ...own, from: ["pending"], to: "started", notAfterExpiry: 1_000_001 }),
	).toBe(false);
	expect(
		await store.transition({ ...own, payloadHash: H2, from: ["pending"], to: "started" }),
	).toBe(false);
	expect(
		await store.transition({ ...own, from: ["pending"], to: "started", notAfterExpiry: 1_000_000 }),
	).toBe(true);
	expect(await twin.transition({ ...own, from: ["pending"], to: "started" })).toBe(false);
	expect((await store.readReceipt("c5"))?.state).toBe("started");
	// Completion: only the admitted hash, the first revision kept, and it must be recorded.
	await expect(
		store.completeReceipt({ commandId: "c5", payloadHash: H2, sharingRevision: "x" }),
	).rejects.toThrow("not recorded");
	await expect(
		store.completeReceipt({ commandId: "nope", payloadHash: H1, sharingRevision: "x" }),
	).rejects.toThrow("not recorded");
	await store.completeReceipt({ commandId: "c5", payloadHash: H1, sharingRevision: "r1" });
	await twin.completeReceipt({ commandId: "c5", payloadHash: H1, sharingRevision: "r2" });
	expect(await store.readReceipt("c5")).toMatchObject({ state: "committed", outcome: "r1" });
	expect(await store.highestCommittedSeq()).toBe(5);
	expect(await other.highestCommittedSeq()).toBe(0);
	// A terminal state does not change; a refusal carries its code.
	expect(await store.transition({ ...own, from: ["started"], to: "refused", outcome: "X" })).toBe(
		false,
	);
	expect(
		await store.transition({
			commandId: "c7",
			payloadHash: H1,
			from: ["pending", "started"],
			to: "refused",
			outcome: "FORBIDDEN",
		}),
	).toBe(true);
	expect(await store.readReceipt("c7")).toMatchObject({ state: "refused", outcome: "FORBIDDEN" });
	// A refusal keeps its sequence: nothing lower is admitted after it.
	expect(await twin.admitCommand(admission("c6", 6))).toBe("stale");
	// A commit recorded after `unknown` is a fact and wins.
	expect(
		await store.transition({ commandId: "c8", payloadHash: H1, from: ["pending"], to: "unknown" }),
	).toBe(true);
	await twin.completeReceipt({ commandId: "c8", payloadHash: H1, sharingRevision: "r8" });
	expect(await store.readReceipt("c8")).toMatchObject({ state: "committed", outcome: "r8" });
	// Sweep: a pending admission past its expiry is `expired`; a started one past its grace is
	// `unknown`; neither earlier.
	expect(await store.admitCommand(admission("p1", 9 + MAX_SEQUENCE_STEP, { expiresAt: 500 }))).toBe(
		"admitted",
	);
	expect(
		await store.admitCommand(admission("s1", 10 + MAX_SEQUENCE_STEP, { expiresAt: 500 })),
	).toBe("admitted");
	expect(
		await store.transition({ commandId: "s1", payloadHash: H1, from: ["pending"], to: "started" }),
	).toBe(true);
	await store.sweep(500, 100);
	expect((await store.readReceipt("p1"))?.state).toBe("pending");
	await store.sweep(501, 100);
	expect((await store.readReceipt("p1"))?.state).toBe("expired");
	expect((await store.readReceipt("s1"))?.state).toBe("started");
	await twin.sweep(601, 100);
	expect((await store.readReceipt("s1"))?.state).toBe("unknown");
	// A started admission with a recorded owner wait is left alone until that wait (plus the skew)
	// has passed, whatever its expiry.
	expect(
		await store.admitCommand(admission("w1", 11 + MAX_SEQUENCE_STEP, { expiresAt: 500 })),
	).toBe("admitted");
	expect(
		await store.transition({
			commandId: "w1",
			payloadHash: H1,
			from: ["pending"],
			to: "started",
			waitUntil: 5_000,
		}),
	).toBe(true);
	await twin.sweep(5_050, 100);
	expect((await store.readReceipt("w1"))?.state).toBe("started");
	await twin.sweep(5_101, 100);
	expect((await store.readReceipt("w1"))?.state).toBe("unknown");
	// Terminal admissions are kept, however old: the committed sequence never falls and a command ID
	// stays bound.
	await store.sweep(500 + 400 * 86_400_000, 100);
	expect(await store.readReceipt("p1")).toMatchObject({ state: "expired" });
	expect(await store.readReceipt("c5")).toMatchObject({ state: "committed" });
	expect(await store.highestCommittedSeq()).toBe(8);
	expect(await twin.admitCommand(admission("c5", 20 + MAX_SEQUENCE_STEP))).toBe("exists");
	await expect(
		store.transition({
			commandId: "w1",
			payloadHash: H1,
			from: ["started"],
			to: "unknown",
			waitUntil: 1.5,
		}),
	).rejects.toThrow("transition");
	// Admissions are refused once the store is at the top of its sequence; nothing else breaks.
	expect(await store.highestCommittedSeq()).toBe(8);
	await expect(store.admitCommand(admission("bad", 9, { expiresAt: 1.5 }))).rejects.toThrow(
		"expiry",
	);
	await expect(store.admitCommand(admission("bad", 9, { payloadHash: "x" }))).rejects.toThrow(
		"hash",
	);
	await expect(
		store.transition({ commandId: "c5", payloadHash: "x", from: ["pending"], to: "unknown" }),
	).rejects.toThrow("hash");
	await expect(
		store.transition({ commandId: "c5", payloadHash: H1, from: [], to: "unknown" }),
	).rejects.toThrow("transition");
	await expect(
		store.completeReceipt({ commandId: "c6", payloadHash: "x", sharingRevision: "r" }),
	).rejects.toThrow("hash");
	await expect(store.sweep(Number.NaN, 0)).rejects.toThrow("sweep");
	// Values.
	await store.write("tenantRoles/b", "2");
	await store.write("tenantRoles/a", "1");
	await store.write("tenantRoles/a", "3");
	await store.write("other", "x");
	expect(await store.read("tenantRoles/a")).toBe("3");
	expect(await store.read("missing")).toBeUndefined();
	expect(await store.list("tenantRoles/")).toEqual([
		["tenantRoles/a", "3"],
		["tenantRoles/b", "2"],
	]);
	expect(await other.list("tenantRoles/")).toEqual([]);
	// Write-once keeps the first value; compare-and-set moves only from the expected one.
	expect(await store.writeOnce("intent", "first")).toBe("first");
	expect(await twin.writeOnce("intent", "second")).toBe("first");
	expect(await store.compareAndSet("cas", "x", "y")).toBe(false);
	expect(await store.compareAndSet("cas", undefined, "a")).toBe(true);
	expect(await twin.compareAndSet("cas", undefined, "b")).toBe(false);
	expect(await twin.compareAndSet("cas", "a", "b")).toBe(true);
	expect(await store.compareAndSet("cas", "a", "c")).toBe(false);
	expect(await store.read("cas")).toBe("b");
	await expect(store.write("", "x")).rejects.toThrow("key");
	await expect(store.read("x".repeat(513))).rejects.toThrow("key");
}
