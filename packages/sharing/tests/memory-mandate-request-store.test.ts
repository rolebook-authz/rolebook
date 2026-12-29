/** The in-memory request store lives exactly as long as the grant transaction it joins. */
import { describe, expect, test } from "bun:test";
import type { DelegationGrantSession } from "../src/delegated-grant-service.js";
import type { MandateRequestRow, MandateRequestSession } from "../src/mandate-request-store.js";
import { createMemoryDelegationGrantStore } from "../src/memory-grant-store.js";
import { createMemoryMandateRequestStore } from "../src/memory-mandate-request-store.js";

const NOW = 1_800_000_000_000;
const row = (requestId: string): MandateRequestRow => ({
	tenantId: "t1",
	requestId,
	audience: "docs-api",
	restoreEpoch: "epoch-1",
	resourceType: "doc",
	originRunId: "run",
	ownerType: "user",
	ownerId: "alice",
	agentType: "agent",
	agentId: "writer",
	idempotencyKey: requestId,
	proposal: "{}",
	proposalDigest: "digest",
	anchorIncarnation: null,
	state: "pending",
	grantId: null,
	createdAt: NOW,
	expiresAt: NOW + 1,
	decidedAt: null,
});
const scope = { tenantId: "t1", audience: "docs-api", originRunId: "run" };
const uses: Record<keyof MandateRequestSession, (s: MandateRequestSession) => Promise<unknown>> = {
	read: (s) => s.read("t1", "one"),
	lock: (s) => s.lock("t1", "one"),
	findByKey: (s) => s.findByKey(scope, "one"),
	countPending: (s) => s.countPending(scope, NOW),
	insert: (s) => s.insert(row("late")),
	settle: (s) =>
		s.settle({
			tenantId: "t1",
			requestId: "one",
			state: "rejected",
			grantId: null,
			decidedAt: NOW,
		}),
	listPending: (s) =>
		s.listPending({
			...scope,
			restoreEpoch: "epoch-1",
			resourceType: "doc",
			owner: { type: "user", id: "alice" },
			now: NOW,
			after: "",
			take: 10,
		}),
};
const CLOSED = "Not an open transaction of createMemoryDelegationGrantStore()";

describe("memory mandate request store", () => {
	test("refuses a closed or forged transaction, every time it is asked", async () => {
		const grants = createMemoryDelegationGrantStore(() => NOW);
		const store = createMemoryMandateRequestStore();
		let closed: DelegationGrantSession | undefined;
		await grants.transaction(async (tx) => {
			closed = tx;
		});
		const forged = { ...(closed as DelegationGrantSession) };
		for (const tx of [closed as DelegationGrantSession, forged])
			for (const _ of [1, 2])
				await expect(store.session(tx)).rejects.toThrow(new TypeError(CLOSED));
		// The refusals left no draft behind that a later transaction could see.
		await grants.transaction(async (tx) => {
			expect(await uses.listPending(await store.session(tx))).toEqual([]);
		});
	});

	test("a session kept after commit or rollback neither reads nor writes", async () => {
		const grants = createMemoryDelegationGrantStore(() => NOW);
		const store = createMemoryMandateRequestStore();
		const kept: { tx: DelegationGrantSession; requests: MandateRequestSession }[] = [];
		const keep = async (tx: DelegationGrantSession, requestId: string) => {
			const requests = await store.session(tx);
			// One transaction has one draft, however often its session is asked for.
			expect(await requests.insert(row(requestId))).toBe(true);
			expect(await (await store.session(tx)).read("t1", requestId)).toEqual(row(requestId));
			kept.push({ tx, requests });
		};
		await grants.transaction((tx) => keep(tx, "one"));
		const failure = new Error("rolled back");
		await expect(
			grants.transaction(async (tx) => {
				await keep(tx, "two");
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(kept).toHaveLength(2);
		for (const { tx, requests } of kept) {
			for (const use of Object.values(uses))
				await expect(use(requests)).rejects.toThrow(new TypeError(CLOSED));
			await expect(store.session(tx)).rejects.toThrow(new TypeError(CLOSED));
		}
		await grants.transaction(async (tx) => {
			expect(await uses.listPending(await store.session(tx))).toEqual([row("one")]);
		});
	});

	test("binds to one grant store and rejects sessions from another instance", async () => {
		const first = createMemoryDelegationGrantStore(() => NOW);
		const second = createMemoryDelegationGrantStore(() => NOW);
		const store = createMemoryMandateRequestStore();
		const sharedError = new TypeError(
			"Memory mandate request store cannot be shared across createMemoryDelegationGrantStore() instances",
		);
		let opened!: () => void;
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			opened = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const holding = first.transaction(async (tx) => {
			const requests = await store.session(tx);
			expect(await requests.insert(row("first"))).toBe(true);
			opened();
			await gate;
		});
		await ready;
		await second.transaction(async (tx) => {
			await expect(store.session(tx)).rejects.toThrow(sharedError);
		});
		release();
		await holding;
		await second.transaction(async (tx) => {
			await expect(store.session(tx)).rejects.toThrow(sharedError);
		});
		await first.transaction(async (tx) => {
			expect(await uses.listPending(await store.session(tx))).toEqual([row("first")]);
		});
	});

	test("concurrent inserts with the same idempotency key store only one row", async () => {
		const grants = createMemoryDelegationGrantStore(() => NOW);
		const store = createMemoryMandateRequestStore();
		await grants.transaction(async (tx) => {
			const requests = await store.session(tx);
			const first: MandateRequestRow = { ...row("a"), idempotencyKey: "same-key" };
			const second: MandateRequestRow = { ...row("b"), idempotencyKey: "same-key" };
			expect(await Promise.all([requests.insert(first), requests.insert(second)])).toEqual([
				true,
				false,
			]);
			expect(await uses.listPending(requests)).toEqual([first]);
		});
	});
});
