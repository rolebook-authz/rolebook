import { expect, test } from "bun:test";
import { generateListingCursorKey } from "../src/cursors.js";
import { createDelegatedAttemptSealer } from "../src/delegated-attempt.js";
import {
	beginDelegatedWrite,
	resolveDelegatedOutcome,
	commitDelegatedWrite,
	lookupDelegatedOutcome,
	recordDelegatedReceipt,
	resolveOutcome,
	type DelegatedOutcomeSession,
} from "../src/delegated-outcome.js";
import {
	RestoreEpochUnavailableError,
	createMemoryRestoreEpochCoordinator,
	createRestoreEpochAuthority,
	MAX_EPOCH_COUNTER,
	toRestoreEpochGate,
	toHierarchyEpochProvider,
	toCheckpointTrustedEpochLease,
	type RestoreEpochLease,
} from "../src/restore-epoch.js";

function required<T>(value: T | null): T {
	if (value === null) throw new Error("Expected an admitted attempt");
	return value;
}

const authority = { application: "app", environment: "prod", tenant: "t", authoritySet: "main" };
const lease: RestoreEpochLease = {
	authority,
	restoreEpoch: "opaque",
	epochSequence: "1",
	generation: "0",
	observedAtMs: 10,
	expiresAtMs: 20,
};
const identity = {
	tenantId: "t",
	actor: { type: "user", id: "d" },
	representedSubject: { type: "user", id: "s" },
	profile: "managed.update",
	idempotencyKey: "key",
} as const;

test("both coordinator indexes survive client reconstruction and every bridge rejects an old identity on advance", async () => {
	expect(new RestoreEpochUnavailableError().reason).toBe("epoch_unavailable");
	const coordinator = createMemoryRestoreEpochCoordinator();
	const options = {
		authority,
		source: createRestoreEpochAuthority(coordinator, () => 10),
		now: () => 10,
	};
	expect(await toCheckpointTrustedEpochLease(options)).toBeNull();
	coordinator.publish(lease);
	expect(await toCheckpointTrustedEpochLease(options)).toEqual({
		authority,
		restoreEpoch: "opaque",
		generation: "0",
		observedAtMs: 10,
		expiresAtMs: 20,
	});
	expect((await toHierarchyEpochProvider(options)())?.epoch).toBe("opaque");
	coordinator.publish({ ...lease, epochSequence: "10", restoreEpoch: "next", generation: "1" });
	for (const bad of [
		lease,
		{ ...lease, epochSequence: "11", generation: "2" },
		{ ...lease, epochSequence: "10", generation: "2" },
	])
		expect(() => coordinator.publish(bad)).toThrow();
	const faulty = createRestoreEpochAuthority(
		{
			async read() {
				return {
					lease: { ...lease, epochSequence: "11" },
					highWater: "11",
					epochAtHighWater: "opaque",
					firstSequenceForEpoch: "1",
				};
			},
		},
		options.now,
	);
	for (const bridge of [
		toCheckpointTrustedEpochLease,
		(o: typeof options) => toHierarchyEpochProvider(o)(),
	]) {
		expect(await bridge({ ...options, source: faulty })).toBeNull();
	}
});

test("admission captures one lease and checks both interval endpoints and the signed counter bounds", async () => {
	let time = 10,
		reads = 0;
	const now = () => time;
	const source = {
		async admitLease() {
			reads++;
			return lease;
		},
	};
	const gate = await toRestoreEpochGate({ source, now, authority });
	expect(await gate?.admitted()).toBe(true);
	for (time of [9, 20]) expect(await gate?.admitted()).toBe(false);
	expect(reads).toBe(1);
	time = 10;
	for (const patch of [
		{ authority: { ...authority, tenant: "other" } },
		{ generation: "01" },
		{ epochSequence: "0" },
		{ epochSequence: "1e1" },
		{ epochSequence: String(BigInt(MAX_EPOCH_COUNTER) + 1n) },
		{ generation: String(BigInt(MAX_EPOCH_COUNTER) + 1n) },
		{ restoreEpoch: "" },
		{ observedAtMs: 11 },
		{ expiresAtMs: 10 },
		{ other: true },
	]) {
		expect(
			await toRestoreEpochGate({
				source: {
					async admitLease() {
						return { ...lease, ...patch };
					},
				},
				now,
				authority,
			}),
		).toBeNull();
	}
	expect(
		await toRestoreEpochGate({ source, now, authority, signal: AbortSignal.abort() }),
	).toBeNull();
});

test("handle authentication, scope, epoch and seal time precede durable effects", async () => {
	let current = lease;
	const key = generateListingCursorKey();
	const factory = (scope = authority) =>
		createDelegatedAttemptSealer({
			authority: scope,
			source: {
				async admitLease() {
					return { ...current, authority: scope };
				},
			},
			now: () => 10,
			key,
		});
	expect(() =>
		createDelegatedAttemptSealer({
			authority,
			source: {
				async admitLease() {
					return null;
				},
			},
			now: () => 10,
			key: undefined,
		}),
	).toThrow();
	const attempts = factory();
	const token = required(await attempts.issue(identity, {}));
	const opened = required(await attempts.openForExecution(token, identity, {}));
	expect(await attempts.openForExecution(token, identity, { different: true })).toBeNull();
	const facade = { resolveOutcome: async () => ({ status: "unavailable" as const }) };
	expect(await (await import("../src/delegated-attempt.js")).resolveOutcome(facade, token)).toEqual(
		{ status: "unavailable" },
	);
	let reads = 0,
		sealTime = 10;
	const session: DelegatedOutcomeSession = {
		async readOutcome() {
			reads++;
		},
		async readProtectedSlot() {
			reads++;
			return undefined;
		},
		async isOutcomeSlotOccupiedByOtherTenant() {
			return false;
		},
		async sealInstant() {
			return sealTime;
		},
		async insertOutcome() {
			throw new Error("unexpected insert");
		},
	};
	const lookup = await lookupDelegatedOutcome({ ...opened, session });
	sealTime = 20;
	if (lookup.status !== "none") throw new Error("expected an empty pair");
	await expect(
		recordDelegatedReceipt({
			...opened,
			session,
			proof: lookup.proof,
			receipt: {},
			witness: {
				schema: "rolebook/delegation-witness/v1",
				chain: [{ id: "g", incarnation: "i", revision: 1, expiresAt: 30 }],
				chainExpiresAt: 30,
			},
			startedAt: 10,
			deadline: 30,
		}),
	).rejects.toThrow("unavailable");
	const request = {
		token,
		tenantId: "t",
		actor: identity.actor,
		eligible: async () => true,
		runFresh: async <T>(fn: (session: DelegatedOutcomeSession) => Promise<T>) => fn(session),
	};
	expect(await resolveOutcome({ ...request, attempts })).toEqual({ status: "unavailable" });
	const prior = reads;
	for (const field of ["application", "environment", "authoritySet"] as const) {
		expect(
			await resolveOutcome({ ...request, attempts: factory({ ...authority, [field]: "changed" }) }),
		).toEqual({ status: "unavailable" });
	}
	expect(await attempts.open(token, { tenantId: "other", actor: identity.actor })).toBeNull();
	expect(
		await attempts.open(token, { tenantId: "t", actor: identity.representedSubject }),
	).toBeNull();
	current = { ...lease, epochSequence: "2", restoreEpoch: "new" };
	expect(await resolveOutcome({ ...request, attempts })).toEqual({ status: "unavailable" });
	expect(reads).toBe(prior);
});

test("resolution rereads both journals on a lost void and rejects unverifiable or inconsistent pairs", async () => {
	const attempts = createDelegatedAttemptSealer({
		authority,
		source: {
			async admitLease() {
				return lease;
			},
		},
		now: () => 10,
		key: generateListingCursorKey(),
	});
	const token = required(await attempts.issue(identity, {}));
	const { handle, gate } = required(
		await attempts.open(token, { tenantId: "t", actor: identity.actor }),
	);
	const sessionWithoutPair = {
		readOutcome: async () => {
			throw new Error("unexpected journal read");
		},
	} as unknown as DelegatedOutcomeSession;
	expect(
		await resolveDelegatedOutcome({
			identity,
			intent: {},
			gate,
			trustedActor: identity.actor,
			eligible: async () => true,
			runFresh: (work) => work(sessionWithoutPair),
		}),
	).toEqual({ status: "unavailable" });
	await expect(
		lookupDelegatedOutcome({ handle, gate, session: sessionWithoutPair }),
	).rejects.toThrow();
	const invalid = { handle } as Parameters<typeof commitDelegatedWrite>[0];
	await expect(
		commitDelegatedWrite({ ...invalid, session: {} as DelegatedOutcomeSession }, {} as never),
	).rejects.toThrow();
	const { captureProtectedBinding, isProtectedReceiptOperation } =
		await import("../src/delegated-receipt.js");
	const slot = {
		tenantId: identity.tenantId,
		actor: identity.actor,
		idempotencyKey: identity.idempotencyKey,
	};
	const binding = captureProtectedBinding(
		{
			dispatchMode: "delegated",
			profile: identity.profile,
			representedSubject: identity.representedSubject,
			delegatedLookupKey: handle.identity.lookupKey,
			intentDigest: handle.intentDigest,
		},
		slot,
		"managed.update.v1",
	);
	expect(isProtectedReceiptOperation("managed.update.v1")).toBe(true);
	expect(() =>
		captureProtectedBinding({ ...binding, delegatedLookupKey: "other" }, slot, "managed.update.v1"),
	).toThrow();
	let reads = 0;
	let row: unknown;
	let protectedSlot: Awaited<ReturnType<NonNullable<DelegatedOutcomeSession["readProtectedSlot"]>>>;
	const session: DelegatedOutcomeSession = {
		async readProtectedSlot() {
			reads++;
			return protectedSlot;
		},
		async readOutcome() {
			return row;
		},
		async isOutcomeSlotOccupiedByOtherTenant() {
			return false;
		},
		async sealInstant() {
			return 10;
		},
		async insertOutcome(winner) {
			row = winner;
			return false;
		},
	};
	const request = {
		token,
		attempts,
		tenantId: "t",
		actor: identity.actor,
		eligible: async () => true,
		runFresh: async <T>(fn: (session: DelegatedOutcomeSession) => Promise<T>) => fn(session),
	};
	const begin = {
		handle,
		gate,
		session,
		grantSession: async () => {
			throw new Error("Unexpected grant access");
		},
		service: {} as never,
		dispatch: { mode: "delegated", ...identity, grantId: "grant", audience: "aud" },
	};
	await expect(beginDelegatedWrite(begin)).rejects.toThrow("unavailable");
	const fenced = {
		...session,
		markRollbackOnly() {
			throw new Error("unexpected rollback");
		},
	};
	expect(
		await beginDelegatedWrite({ ...begin, session: fenced, dispatch: { mode: "direct" } }),
	).toEqual({ status: "refused" });
	expect(await resolveOutcome(request)).toEqual({ status: "void" });
	expect(reads).toBe(2);
	protectedSlot = {
		kind: "delegated",
		delegatedLookupKey: binding.delegatedLookupKey,
		intentDigest: binding.intentDigest,
		receipt: {},
	};
	expect(await resolveOutcome(request)).toEqual({ status: "unavailable" });
	protectedSlot = { kind: "unverifiable" };
	expect(await resolveOutcome(request)).toEqual({ status: "unavailable" });
	row = undefined;
	expect(await resolveOutcome(request)).toEqual({ status: "unavailable" });
});

test("the final seal supplies both receipt timestamps and decision attribution, and a lost slot poisons the transaction", async () => {
	const attempts = createDelegatedAttemptSealer({
		authority,
		source: {
			async admitLease() {
				return lease;
			},
		},
		now: () => 12,
		key: generateListingCursorKey(),
	});
	const token = required(await attempts.issue(identity, { effect: true }));
	const opened = required(await attempts.openForExecution(token, identity, { effect: true }));
	let lose = false,
		poisoned = false;
	const events: unknown[] = [],
		receipts: unknown[] = [];
	const session: DelegatedOutcomeSession = {
		async readOutcome() {
			return undefined;
		},
		async readProtectedSlot() {
			return undefined;
		},
		async isOutcomeSlotOccupiedByOtherTenant() {
			return false;
		},
		async sealInstant() {
			return 11;
		},
		async insertOutcome(row) {
			expect(row.recordedAt).toBe(12);
			return !lose;
		},
		markRollbackOnly() {
			poisoned = true;
		},
	};
	const commit = async () => {
		const empty = await lookupDelegatedOutcome({ ...opened, session });
		if (empty.status !== "none") throw new Error("Expected empty pair");
		return commitDelegatedWrite(
			{
				...opened,
				session,
				proof: empty.proof,
				witness: {
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g", incarnation: "gi", expiresAt: 19, revision: 1 }],
					chainExpiresAt: 19,
				},
				startedAt: 11,
				deadline: 19,
				receipt: { receiptId: "r" },
			},
			{
				seal: async () => 12,
				resources: [{ type: "doc", id: "d" }],
				recordProtected: async (receipt, binding) => {
					receipts.push({ receipt, binding });
				},
				appendDecision: async (event) => {
					events.push(event);
				},
			},
		);
	};
	expect(await commit()).toEqual({ sealedAt: 12 });
	expect(receipts[0]).toMatchObject({
		receipt: { sealedAt: new Date(12).toISOString() },
		binding: {
			dispatchMode: "delegated",
			representedSubject: identity.representedSubject,
			profile: identity.profile,
		},
	});
	expect(events[0]).toMatchObject({
		surface: "sharing.protectedWrite",
		code: "APPLIED",
		actor: identity.actor,
		subject: identity.representedSubject,
		operation: identity.profile,
		evaluatedAt: 12,
		guarantee: "strict",
		delegationChain: [{ grantId: "g", incarnation: "gi", revision: 1 }],
	});
	lose = true;
	await expect(commit()).rejects.toThrow("lost its outcome");
	expect(poisoned).toBe(true);
});
