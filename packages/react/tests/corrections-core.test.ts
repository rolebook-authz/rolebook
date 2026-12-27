import { describe, expect, test } from "bun:test";
import type { WireMutationResult } from "@rolebook/client";
import { createSharingAccessStore } from "../src/core/access.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore, type IntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry } from "../src/core/intents.js";
import { createSharingMutationRunner, type OutcomeResolution } from "../src/core/mutations.js";
import { scopeKey } from "../src/core/scope.js";
import { defaultInvitationExpiry } from "../src/react/InviteMember.js";
import {
	ALREADY,
	APPLIED,
	type Deferred,
	deferred,
	httpError,
	project,
	scope,
	scriptedClient,
} from "./helpers.js";

const grant = {
	kind: "grantRole",
	resource: project,
	subject: { type: "user", id: "editor" },
	role: "viewer",
} as const;
const window = { serverRetentionMs: 86_400_000 };

function keyOf(command: unknown): string {
	return (command as { idempotencyKey: string }).idempotencyKey;
}

async function until(condition: () => boolean): Promise<void> {
	while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
}

describe("B3: the access cache reads only the scope it was last retained for", () => {
	test("a late invalidation of an earlier scope reads nothing and stores nothing", async () => {
		let reads = 0;
		const client: SharingKitClient = {
			...scriptedClient(),
			describeAccess: async ({ resource }) => {
				reads += 1;
				return {
					ok: true,
					code: "DESCRIBED",
					access: {
						resource,
						sharingRevision: "1",
						owner: {
							subject: { type: "user", id: "owner" },
							createdAt: new Date(0),
							createdBy: { type: "user", id: "owner" },
						},
						members: [],
					},
				};
			},
		};
		const store = createSharingAccessStore({ client, actions: {} });
		const a = scope;
		const b = { ...scope, actor: "user:other" };
		store.retain(a);
		expect((await store.load(a, project)).status).toBe("fresh");
		store.retain(b);
		const before = reads;
		// Actor A's mutation finishes after the switch and asks to re-read A's resource.
		expect(await store.invalidate(a, project)).toEqual({ status: "loading" });
		expect(reads).toBe(before);
		expect(store.get(scopeKey(a, project)).status).toBe("loading");
		// Policy and context labels are part of the scope too.
		expect(await store.load({ ...b, policy: "p2" }, project)).toEqual({ status: "loading" });
		expect(reads).toBe(before);
		expect((await store.load(b, project)).status).toBe("fresh");
		expect(reads).toBe(before + 1);
	});
});

describe("B4: a first-attempt refusal settles only the original attempt", () => {
	test("a concurrent retry from another runner keeps the record unknown and blocking", async () => {
		const store = createMemoryIntentStore();
		const original = deferred<WireMutationResult>();
		const sent: unknown[] = [];
		const answers: (Promise<WireMutationResult> | Error)[] = [
			original.promise,
			// The other tab's retry applies, but its answer is lost.
			httpError(0, "TIMEOUT"),
		];
		const client: SharingKitClient = {
			...scriptedClient(),
			execute: async (command) => {
				sent.push(structuredClone(command));
				const answer = answers.shift() as Promise<WireMutationResult> | Error;
				if (answer instanceof Error) throw answer;
				return answer;
			},
		};
		const tab = () =>
			createSharingMutationRunner({
				client,
				registry: createIntentRegistry({ store, retryWindow: window }),
			});
		const a = tab();
		const b = tab();
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const [listed] = await b.unresolved(scope, project);
		if (listed === undefined) throw new Error("tab B sees no intent");
		expect(listed).toMatchObject({ status: "pending", attempts: 1, inFlight: false });
		// Tab B retries the same intent while A's original is still in flight: attempts becomes 2.
		expect(await b.retry(scope, project, listed.intentId, { command: grant })).toMatchObject({
			status: "unknown",
			code: "TIMEOUT",
		});
		// A's original is now refused. That proves nothing about B's attempt.
		original.resolve({ ok: false, code: "CONFLICT" });
		expect(await first).toMatchObject({
			status: "unknown",
			code: "CONFLICT",
			concurrentAttempt: true,
		});
		expect(await a.unresolved(scope, project)).toMatchObject([
			{ intentId: listed.intentId, status: "unknown", attempts: 2 },
		]);
		expect(await a.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
		});
		expect(sent).toHaveLength(2);
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});

	test("a pre-execution refusal of the first attempt with a concurrent retry is unknown too", async () => {
		const store = createMemoryIntentStore();
		const original = deferred<WireMutationResult>();
		const sent: unknown[] = [];
		const client: SharingKitClient = {
			...scriptedClient(),
			execute: async (command) => {
				sent.push(command);
				if (sent.length === 1) return original.promise;
				throw httpError(0, "TIMEOUT");
			},
		};
		const a = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store, retryWindow: window }),
		});
		const b = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store, retryWindow: window }),
		});
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const [listed] = await b.unresolved(scope, project);
		await b.retry(scope, project, (listed as { intentId: string }).intentId, { command: grant });
		original.reject(httpError(400, "INVALID_REQUEST"));
		expect(await first).toMatchObject({ status: "unknown", concurrentAttempt: true });
		expect(await a.submit(scope, grant)).toMatchObject({ status: "blocked" });
		expect(sent).toHaveLength(2);
	});
});

describe("retry claims", () => {
	test("two concurrent retries in one runner send once; the claim shows as in flight", async () => {
		const pending = deferred<WireMutationResult>();
		const answers: (WireMutationResult | Error | Promise<WireMutationResult>)[] = [
			httpError(0, "TIMEOUT"),
			pending.promise,
		];
		const client = scriptedClient(answers);
		const runner = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store: createMemoryIntentStore(), retryWindow: window }),
		});
		const first = await runner.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const one = runner.retry(scope, project, first.intentId);
		const two = runner.retry(scope, project, first.intentId);
		expect(await two).toMatchObject({ status: "blocked", reason: "IN_FLIGHT" });
		expect(await runner.unresolved(scope, project)).toMatchObject([
			{ inFlight: true, retryBlocked: "IN_FLIGHT" },
		]);
		await until(() => client.sent.length === 2);
		pending.resolve({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" });
		expect(await one).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
		expect(await runner.unresolved(scope, project)).toEqual([]);
	});
});

describe("application callbacks are contained", () => {
	test("a throwing key generator or clock is unavailable with zero sends", async () => {
		const client = scriptedClient();
		const throwingKey = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({
				store: createMemoryIntentStore(),
				newKey: () => {
					throw new Error("no entropy");
				},
			}),
		});
		expect(await throwingKey.submit(scope, grant)).toMatchObject({
			status: "unavailable",
			code: "IDEMPOTENCY_KEY_INVALID",
		});
		const throwingClock = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({
				store: createMemoryIntentStore(),
				now: () => {
					throw new Error("no clock");
				},
			}),
		});
		expect(await throwingClock.submit(scope, grant)).toMatchObject({
			status: "unavailable",
			code: "STORAGE_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(0);
	});

	test("a throwing runner clock blocks a retry as a clock fault instead of crashing", async () => {
		let broken = false;
		const client = scriptedClient([httpError(0, "TIMEOUT")]);
		const runner = createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store: createMemoryIntentStore(), retryWindow: window }),
			now: () => {
				if (broken) throw new Error("clock gone");
				return Date.now();
			},
		});
		const first = await runner.submit(scope, grant);
		broken = true;
		expect(
			await runner.retry(scope, project, (first as { intentId: string }).intentId),
		).toMatchObject({ status: "blocked", reason: "CLOCK_ROLLBACK" });
		expect(client.sent).toHaveLength(1);
	});
});

describe("default invitation expiry", () => {
	test("is stable within the hour, so a resubmit after reload is the same intent", () => {
		const week = 7 * 86_400_000;
		const at = Date.parse("2026-11-13T10:00:00.001Z");
		const later = Date.parse("2026-11-13T10:59:59.999Z");
		expect(defaultInvitationExpiry(at, week)).toBe(Date.parse("2026-11-20T11:00:00.000Z"));
		expect(defaultInvitationExpiry(later, week)).toBe(defaultInvitationExpiry(at, week));
		// Exact boundary: already a whole hour, kept as is.
		const boundary = Date.parse("2026-11-13T11:00:00.000Z");
		expect(defaultInvitationExpiry(boundary, week)).toBe(Date.parse("2026-11-20T11:00:00.000Z"));
		expect(defaultInvitationExpiry(boundary + 1, week)).toBe(
			Date.parse("2026-11-20T12:00:00.000Z"),
		);
	});

	test("is never earlier than the requested lifetime, sub-hour lifetimes included", () => {
		for (const [now, lifetime] of [
			[Date.parse("2026-11-13T10:50:00.000Z"), 5 * 60_000],
			[Date.parse("2026-11-13T10:59:59.999Z"), 1],
			[Date.parse("2026-11-13T10:00:00.000Z"), 59 * 60_000],
			[Date.parse("2026-11-13T10:30:00.000Z"), 7 * 86_400_000],
		] as const) {
			const expiry = defaultInvitationExpiry(now, lifetime);
			expect(expiry).toBeGreaterThan(now);
			expect(expiry).toBeGreaterThanOrEqual(now + lifetime);
			expect(expiry - (now + lifetime)).toBeLessThan(60 * 60_000);
			expect(expiry % (60 * 60_000)).toBe(0);
		}
		expect(defaultInvitationExpiry(Date.parse("2026-11-13T10:50:00.000Z"), 5 * 60_000)).toBe(
			Date.parse("2026-11-13T11:00:00.000Z"),
		);
	});
});

/** Two runners (tabs) over one store, with every `execute` answer scripted in order. */
function sharedTabs(
	answers: (WireMutationResult | Error | Promise<WireMutationResult>)[],
	store = createMemoryIntentStore(),
) {
	const sent: unknown[] = [];
	const client: SharingKitClient = {
		...scriptedClient(),
		execute: async (command) => {
			sent.push(structuredClone(command));
			const answer = answers.shift();
			if (answer === undefined) throw new Error("unscripted execute");
			if (answer instanceof Error) throw answer;
			return answer;
		},
	};
	const tab = (overrides: Partial<Parameters<typeof createIntentRegistry>[0]> = {}) =>
		createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store, retryWindow: window, ...overrides }),
			acknowledgeDuplicateRisk: () => true,
		});
	return { sent, store, a: tab(), b: tab(), tab };
}

describe("G1: a refusal after another tab settled the intent restores the fence", () => {
	for (const refusal of [
		{ name: "ok:false", answer: { ok: false, code: "CONFLICT" } as WireMutationResult },
		{ name: "a pre-execution 4xx", answer: httpError(400, "INVALID_REQUEST") },
	]) {
		test(`after a concurrent ALREADY_APPLIED retry, ${refusal.name} is unknown and still blocks`, async () => {
			const original = deferred<WireMutationResult>();
			const { sent, a, b } = sharedTabs([
				original.promise,
				{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" },
			]);
			const first = a.submit(scope, grant);
			await until(() => sent.length === 1);
			const [listed] = await b.unresolved(scope, project);
			const intentId = (listed as { intentId: string }).intentId;
			// Tab B's same-key retry is answered ALREADY_APPLIED and deletes the shared record.
			expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
				status: "applied",
				code: "ALREADY_APPLIED",
			});
			expect(await b.unresolved(scope, project)).toEqual([]);
			if (refusal.answer instanceof Error) original.reject(refusal.answer);
			else original.resolve(refusal.answer);
			// Tab A's own refusal does not make the command unapplied: B's attempt may have applied it.
			expect(await first).toMatchObject({ status: "unknown", concurrentAttempt: true });
			expect(await a.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
			// The fence is back: the identical command is blocked, and no new key is minted.
			expect(await a.submit(scope, grant)).toMatchObject({
				status: "blocked",
				reason: "UNRESOLVED_INTENT",
			});
			expect(await b.submit(scope, grant)).toMatchObject({ status: "blocked" });
			expect(sent).toHaveLength(2);
			expect(new Set(sent.map(keyOf)).size).toBe(1);
		});
	}

	test("U5: a different-key admission that wins the absence window is kept byte for byte and becomes the fence", async () => {
		const original = deferred<WireMutationResult>();
		const fresh = deferred<WireMutationResult>();
		const { sent, a, b, store, tab } = sharedTabs([
			original.promise,
			{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" },
			fresh.promise,
		]);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const [listed] = await b.unresolved(scope, project);
		const intentId = (listed as { intentId: string }).intentId;
		await b.retry(scope, project, intentId, { command: grant });
		// With the record gone, a third tab admits the identical command under a new key.
		const c = tab();
		const third = c.submit(scope, grant);
		await until(() => sent.length === 3);
		const before = await store.read(intentId);
		original.resolve({ ok: false, code: "CONFLICT" });
		expect(await first).toMatchObject({ status: "unknown", concurrentAttempt: true });
		// The winner is a legitimate new admission (the earlier intent had settled): it is neither
		// overwritten nor reclassified, key for key and byte for byte.
		expect(before).not.toBeNull();
		expect(await store.read(intentId)).toBe(before);
		expect(keyOf(sent[2])).not.toBe(keyOf(sent[0]));
		// Once observed, it is the fence: no third key from any tab.
		for (const runner of [a, b, c]) {
			expect(await runner.submit(scope, grant)).toMatchObject({
				status: "blocked",
				reason: expect.stringMatching(/^(IN_FLIGHT|UNRESOLVED_INTENT)$/),
			});
		}
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map(keyOf)).size).toBe(2);
		expect(await store.read(intentId)).toBe(before);
		fresh.resolve({ ok: true, code: "APPLIED", sharingRevision: "3" });
		await third;
	});
});

describe("G2: an abandonment made in another tab survives a late unknown", () => {
	test("a late timeout of the original keeps the record abandoned and retry blocked", async () => {
		const original = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs([original.promise]);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const [listed] = await b.unresolved(scope, project);
		const intentId = (listed as { intentId: string }).intentId;
		// Tab B does not share A's in-flight set, so it may abandon.
		expect(await b.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		original.reject(httpError(0, "TIMEOUT"));
		expect(await first).toMatchObject({ status: "unknown" });
		expect(await b.unresolved(scope, project)).toMatchObject([
			{ intentId, status: "abandoned", retryBlocked: "ABANDONED_NEEDS_RESOLUTION" },
		]);
		expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
			status: "blocked",
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(await a.submit(scope, grant)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(sent).toHaveLength(1);
		// Only an acknowledged release removes the fence.
		expect(await b.release(scope, project, intentId)).toMatchObject({ status: "released" });
		expect(await b.unresolved(scope, project)).toEqual([]);
	});

	test("a refused retry of an abandoned intent keeps it abandoned", async () => {
		const retried = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs([httpError(0, "TIMEOUT"), retried.promise]);
		const first = await a.submit(scope, grant);
		const intentId = (first as { intentId: string }).intentId;
		const retry = a.retry(scope, project, intentId);
		await until(() => sent.length === 2);
		expect(await b.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		retried.resolve({ ok: false, code: "FORBIDDEN" });
		expect(await retry).toMatchObject({ status: "unknown", retryRefusedCode: "FORBIDDEN" });
		expect(await a.unresolved(scope, project)).toMatchObject([
			{ intentId, status: "abandoned", retryBlocked: "ABANDONED_NEEDS_RESOLUTION" },
		]);
		expect(await a.retry(scope, project, intentId)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(sent).toHaveLength(2);
	});
});

/**
 * An atomic store whose next update can fail in a chosen way:
 * - "after": the write is applied, then the store throws before acknowledging it;
 * - "before": the store throws without writing;
 * - "after-then-down": as "after", and every later update throws until `down` is cleared.
 * `down` makes every update throw until cleared.
 */
function faultyStore() {
	const inner = createMemoryIntentStore();
	const control = {
		next: undefined as "after" | "before" | "after-then-down" | undefined,
		down: false,
	};
	const store = {
		durability: "memory" as const,
		async update(id: string, change: (current: string | null) => string | null | undefined) {
			if (control.down) throw new Error("storage down");
			const mode = control.next;
			control.next = undefined;
			if (mode === "before") throw new Error("write refused");
			const stored = await inner.update(id, change);
			if (mode === "after-then-down") control.down = true;
			if (mode === "after" || mode === "after-then-down") throw new Error("acknowledgement lost");
			return stored;
		},
		read: (id: string) => inner.read(id),
		entries: () => inner.entries(),
	};
	return { store, control };
}

async function listedIntent(runner: ReturnType<typeof createSharingMutationRunner>) {
	const [listed] = await runner.unresolved(scope, project);
	if (listed === undefined) throw new Error("no unresolved intent");
	return listed;
}

describe("U1: original A ends unknown after B's same-key retry settled ALREADY_APPLIED", () => {
	for (const [name, failure] of [
		["a timeout", httpError(0, "TIMEOUT")],
		["a 5xx", httpError(503, "INTERNAL")],
		["a network failure", new TypeError("fetch failed")],
	] as const) {
		test(`${name}: a restored unknown fence blocks both tabs, one key`, async () => {
			const original = deferred<WireMutationResult>();
			const { sent, a, b } = sharedTabs([
				original.promise,
				{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" },
			]);
			const first = a.submit(scope, grant);
			await until(() => sent.length === 1);
			const { intentId } = await listedIntent(b);
			expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
				status: "applied",
			});
			expect(await b.unresolved(scope, project)).toEqual([]);
			original.reject(failure);
			expect(await first).toMatchObject({ status: "unknown", concurrentAttempt: true });
			expect(await a.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
			expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await b.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(sent).toHaveLength(2);
			expect(new Set(sent.map(keyOf)).size).toBe(1);
		});
	}
});

describe("a restored key can be retried by the tab that settled it", () => {
	test("submitting the command again after the restoration is enough for a retry", async () => {
		const original = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs([original.promise, ALREADY, ALREADY]);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(b);
		// Tab B settles the shared key, then tab A's timeout restores that same key as unknown.
		expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		original.reject(httpError(0, "TIMEOUT"));
		expect(await first).toMatchObject({ status: "unknown", concurrentAttempt: true });
		expect(await b.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
		});
		// No command is supplied: tab B must hold the one it just submitted.
		expect(await b.retry(scope, project, intentId)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(await b.unresolved(scope, project)).toEqual([]);
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});
});

describe("U2: B's same-key retry ends unknown after original A applied and settled", () => {
	for (const [name, ending] of [
		["a timeout", httpError(0, "TIMEOUT")],
		["an ok:false retry response", { ok: false, code: "FORBIDDEN" } as WireMutationResult],
	] as const) {
		test(`${name}: B restores the unknown fence; both tabs block, one key`, async () => {
			const original = deferred<WireMutationResult>();
			const retried = deferred<WireMutationResult>();
			const { sent, a, b } = sharedTabs([original.promise, retried.promise]);
			const first = a.submit(scope, grant);
			await until(() => sent.length === 1);
			const { intentId } = await listedIntent(b);
			const retry = b.retry(scope, project, intentId, { command: grant });
			await until(() => sent.length === 2);
			original.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
			expect(await first).toMatchObject({ status: "applied", code: "APPLIED" });
			expect(await a.unresolved(scope, project)).toEqual([]);
			if (ending instanceof Error) retried.reject(ending);
			else retried.resolve(ending);
			expect(await retry).toMatchObject({ status: "unknown", concurrentAttempt: true });
			expect(await b.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
			expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await b.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(sent).toHaveLength(2);
			expect(new Set(sent.map(keyOf)).size).toBe(1);
		});
	}
});

describe("U4: a delete applied before the store failed to acknowledge it", () => {
	test("first refusal, no concurrency: the original is restored as unknown and blocks", async () => {
		const { store, control } = faultyStore();
		const original = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs([original.promise], store);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(a);
		control.next = "after";
		original.resolve({ ok: false, code: "FORBIDDEN" });
		expect(await first).toMatchObject({ status: "unknown", settlementFailed: true });
		expect(await a.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await b.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(sent).toHaveLength(1);
	});

	test("after B's ALREADY_APPLIED settlement (U3 + U4): restored, blocking, one key", async () => {
		const { store, control } = faultyStore();
		const original = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs(
			[original.promise, { ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" }],
			store,
		);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(b);
		await b.retry(scope, project, intentId, { command: grant });
		control.next = "after";
		original.resolve({ ok: false, code: "FORBIDDEN" });
		expect(await first).toMatchObject({ status: "unknown", settlementFailed: true });
		expect(await b.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await b.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(sent).toHaveLength(2);
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});
});

describe("U6: the delete's acknowledgement and the preservation both fail", () => {
	test("an explicit storage fault, no durable claim; this runner sends nothing until the fence is back", async () => {
		const { store, control } = faultyStore();
		const original = deferred<WireMutationResult>();
		const { sent, a, store: shared } = sharedTabs([original.promise], store);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(a);
		// The delete lands, its acknowledgement is lost, and storage then refuses every write.
		control.next = "after-then-down";
		original.resolve({ ok: false, code: "FORBIDDEN" });
		const outcome = await first;
		expect(outcome).toMatchObject({ status: "storage_fault", intentId, code: "FORBIDDEN" });
		expect(outcome.status).not.toBe("unknown");
		expect(outcome.status).not.toBe("not_applied");
		// Nothing durable is claimed: the store holds no record, and the runner says so.
		expect(await shared.read(intentId)).toBeNull();
		expect(await a.unresolved(scope, project)).toMatchObject([
			{ intentId, status: "unknown", storageFault: true },
		]);
		// While storage is down, nothing at all is sent from this runner.
		expect(await a.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "STORAGE_FAULT",
		});
		expect(
			await a.submit(scope, { ...grant, subject: { type: "user", id: "someone-else" } }),
		).toMatchObject({ status: "blocked", reason: "STORAGE_FAULT" });
		expect(await a.retry(scope, project, intentId, { command: grant })).toMatchObject({
			reason: "STORAGE_FAULT",
		});
		// Storage recovers: the runner first re-establishes the original fence, so the identical
		// command is blocked by it rather than admitted under a new key.
		control.down = false;
		expect(await a.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
			intentId,
		});
		expect(await a.unresolved(scope, project)).toMatchObject([{ intentId, status: "unknown" }]);
		expect((await a.unresolved(scope, project))[0]?.storageFault).toBeUndefined();
		expect(sent).toHaveLength(1);
	});

	test("an authoritative resolution ends the fault for the runner", async () => {
		const { store, control } = faultyStore();
		const original = deferred<WireMutationResult>();
		const sent: unknown[] = [];
		const answers: (WireMutationResult | Promise<WireMutationResult>)[] = [
			original.promise,
			{ ok: true, code: "APPLIED", sharingRevision: "3" },
		];
		const runner = createSharingMutationRunner({
			client: {
				...scriptedClient(),
				execute: async (command) => {
					sent.push(command);
					return answers.shift() as WireMutationResult;
				},
			},
			registry: createIntentRegistry({ store, retryWindow: window }),
			resolveOutcome: () => "not_applied",
		});
		const first = runner.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(runner);
		control.next = "after-then-down";
		original.resolve({ ok: false, code: "FORBIDDEN" });
		expect(await first).toMatchObject({ status: "storage_fault" });
		expect(await runner.submit(scope, grant)).toMatchObject({ reason: "STORAGE_FAULT" });
		// The application's authoritative resolver can still settle it, storage down or not.
		expect(await runner.reconcile(scope, project, intentId)).toMatchObject({
			status: "not_applied",
			code: "RESOLVED_NOT_APPLIED",
		});
		expect(await runner.unresolved(scope, project)).toEqual([]);
		control.down = false;
		// Resolved as final not-applied: the identical command is a new intent, as documented.
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
		expect(sent).toHaveLength(2);
	});
});

describe("G2 guard: preservation keeps an abandonment made while an attempt was in flight", () => {
	test("a 5xx ending of the original keeps the record abandoned", async () => {
		const original = deferred<WireMutationResult>();
		const { sent, a, b } = sharedTabs([original.promise]);
		const first = a.submit(scope, grant);
		await until(() => sent.length === 1);
		const { intentId } = await listedIntent(b);
		await b.abandon(scope, project, intentId);
		original.reject(httpError(503, "INTERNAL"));
		expect(await first).toMatchObject({ status: "unknown" });
		expect(await a.unresolved(scope, project)).toMatchObject([
			{ intentId, status: "abandoned", retryBlocked: "ABANDONED_NEEDS_RESOLUTION" },
		]);
		expect(await a.retry(scope, project, intentId, { command: grant })).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(sent).toHaveLength(1);
	});
});

describe("P2: a sole first attempt ending unknown is not reported as concurrent", () => {
	for (const [name, failure] of [
		["a timeout", httpError(0, "TIMEOUT")],
		["a 5xx", httpError(503, "INTERNAL")],
	] as const) {
		test(`${name}: unknown without concurrentAttempt, original key kept as unknown, resubmit blocked`, async () => {
			const store = createMemoryIntentStore();
			const { sent, a } = sharedTabs([failure], store);
			const outcome = await a.submit(scope, grant);
			expect(outcome).toMatchObject({ status: "unknown" });
			expect((outcome as { concurrentAttempt?: true }).concurrentAttempt).toBeUndefined();
			expect((outcome as { settlementFailed?: true }).settlementFailed).toBeUndefined();
			const intentId = (outcome as { intentId: string }).intentId;
			const stored = JSON.parse((await store.read(intentId)) as string) as Record<string, unknown>;
			expect(stored).toMatchObject({ status: "unknown", attempts: 1, key: keyOf(sent[0]) });
			expect(await a.submit(scope, grant)).toMatchObject({
				status: "blocked",
				reason: "UNRESOLVED_INTENT",
				intentId,
			});
			expect(sent).toHaveLength(1);
		});
	}
});

describe("P2: IntentRegistry.preserve reports the branch that actually ran", () => {
	async function admitted(registry: ReturnType<typeof createIntentRegistry>) {
		const begun = await registry.begin({ scope, command: grant });
		if (!begun.admitted) throw new Error("not admitted");
		return begun.record;
	}

	test("an untouched same-key pending original is same_key, even with identical bytes", async () => {
		const store = createMemoryIntentStore();
		const registry = createIntentRegistry({ store, now: () => 1_000 });
		const record = await admitted(registry);
		const preserved = await registry.preserve(record, 1_000);
		expect(preserved.fence).toBe("same_key");
		expect(preserved.record).toMatchObject({
			idempotencyKey: record.idempotencyKey,
			status: "unknown",
			attempts: 1,
		});
		// Preserving again keeps it same_key.
		expect((await registry.preserve(record, 2_000)).fence).toBe("same_key");
	});

	test("creation from absence is restored; another key is other_key and never overwritten", async () => {
		const store = createMemoryIntentStore();
		let n = 0;
		const registry = createIntentRegistry({ store, now: () => 1_000, newKey: () => `key-${++n}` });
		const record = await admitted(registry);
		await store.update(record.intentId, () => null);
		const restored = await registry.preserve(record, 1_000);
		expect(restored.fence).toBe("restored");
		expect(restored.record).toMatchObject({ idempotencyKey: "key-1", status: "unknown" });
		await store.update(record.intentId, () => null);
		const winner = await admitted(registry);
		expect(winner.idempotencyKey).toBe("key-2");
		const before = await store.read(record.intentId);
		const other = await registry.preserve(record, 1_000);
		expect(other.fence).toBe("other_key");
		expect(await store.read(record.intentId)).toBe(before);
	});
});

/** Runners (tabs) over one store whose resolver answers only when the test says so. */
function resolvingTabs(
	answers: (WireMutationResult | Error | Promise<WireMutationResult>)[],
	store: IntentStore = createMemoryIntentStore(),
) {
	const sent: unknown[] = [];
	const asked: Deferred<OutcomeResolution>[] = [];
	const client: SharingKitClient = {
		...scriptedClient(),
		execute: async (command) => {
			sent.push(structuredClone(command));
			const answer = answers.shift();
			if (answer === undefined) throw new Error("unscripted execute");
			if (answer instanceof Error) throw answer;
			return answer;
		},
	};
	const tab = () =>
		createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store, retryWindow: window }),
			acknowledgeDuplicateRisk: () => true,
			resolveOutcome: () => {
				const answer = deferred<OutcomeResolution>();
				asked.push(answer);
				return answer.promise;
			},
		});
	return { sent, asked, store, a: tab(), b: tab() };
}

describe("R1: reconcile claims the intent before awaiting the resolver", () => {
	test("same runner: no retry, submit, abandon or second reconcile starts while it resolves", async () => {
		const { sent, asked, a } = resolvingTabs([httpError(0, "TIMEOUT"), APPLIED]);
		const first = await a.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const { intentId } = first;
		const reconciling = a.reconcile(scope, project, intentId);
		// Claimed synchronously: every competing call in this runner is refused at once.
		expect(await a.retry(scope, project, intentId, { command: grant })).toMatchObject({
			status: "blocked",
			reason: "IN_FLIGHT",
		});
		expect(await a.reconcile(scope, project, intentId)).toMatchObject({
			status: "blocked",
			reason: "IN_FLIGHT",
			intentId,
		});
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "IN_FLIGHT", intentId });
		expect(await a.abandon(scope, project, intentId)).toMatchObject({ reason: "IN_FLIGHT" });
		expect(await a.unresolved(scope, project)).toMatchObject([
			{ intentId, inFlight: true, retryBlocked: "IN_FLIGHT", attempts: 1 },
		]);
		await until(() => asked.length === 1);
		expect(asked).toHaveLength(1);
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({
			status: "not_applied",
			code: "RESOLVED_NOT_APPLIED",
		});
		expect(sent).toHaveLength(1);
		// The claim is released: the identical command is a new intent with a new key.
		expect(await a.unresolved(scope, project)).toEqual([]);
		expect(await a.submit(scope, grant)).toMatchObject({ status: "applied" });
		expect(new Set(sent.map(keyOf)).size).toBe(2);
	});
});

describe("R2: a resolution is applied only to the record it was about", () => {
	test("another runner's retry during resolution makes not_applied stale: nothing is cleared", async () => {
		const retried = deferred<WireMutationResult>();
		const { sent, asked, a, b, store } = resolvingTabs([
			httpError(0, "TIMEOUT"),
			retried.promise,
			ALREADY,
		]);
		const first = await a.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const { intentId } = first;
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		// Tab B retries the same intent while A's resolver is still answering about attempt 1.
		const retry = b.retry(scope, project, intentId, { command: grant });
		await until(() => sent.length === 2);
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({
			status: "unknown",
			intentId,
			code: "RESOLUTION_STALE",
		});
		// The record B's attempt depends on is still stored, untouched.
		const stored = await store.read(intentId);
		expect(stored).not.toBeNull();
		expect(JSON.parse(stored as string)).toMatchObject({ attempts: 2, status: "pending" });
		retried.reject(httpError(0, "TIMEOUT"));
		expect(await retry).toMatchObject({ status: "unknown", code: "TIMEOUT" });
		// Still one intent, one key, blocking in both tabs.
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await b.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		// A's in-page command was not forgotten: an explicit retry needs no resubmitted command.
		expect(await a.retry(scope, project, intentId)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});

	test("another runner's settlement during resolution is stale too, not a not_applied", async () => {
		const { sent, asked, a, b, store } = resolvingTabs([httpError(0, "TIMEOUT"), ALREADY]);
		const first = await a.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const { intentId } = first;
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		// B's retry is replayed as applied and settles (deletes) the record.
		expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
			status: "applied",
		});
		expect(await store.read(intentId)).toBeNull();
		// A's resolver, answering about the earlier state, says not applied: that is not reported.
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
		expect(sent).toHaveLength(2);
	});

	test("an abandonment in another tab during resolution keeps the record", async () => {
		const { asked, a, b, store } = resolvingTabs([httpError(0, "TIMEOUT")]);
		const first = await a.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const { intentId } = first;
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		expect(await b.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		asked[0]?.resolve("applied");
		expect(await reconciling).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
		expect(JSON.parse((await store.read(intentId)) as string)).toMatchObject({
			status: "abandoned",
		});
		// Reconciling again, against the current record, settles it.
		const again = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 2);
		asked[1]?.resolve("applied");
		expect(await again).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
		expect(await store.read(intentId)).toBeNull();
	});

	test("a store that retries the settlement callback after a peer's attempt keeps the record", async () => {
		// The settlement's first run matches the observed record; a peer's retry lands before the
		// store commits, and the committed run sees attempt 2. Only the committed run counts.
		const inner = createMemoryIntentStore();
		let interleave: (() => Promise<void>) | undefined;
		const store: IntentStore = {
			durability: "memory",
			async update(id, change) {
				const hook = interleave;
				interleave = undefined;
				if (hook !== undefined) {
					change(await inner.read(id));
					await hook();
				}
				return inner.update(id, change);
			},
			read: (id) => inner.read(id),
			entries: () => inner.entries(),
		};
		const { sent, asked, a, b } = resolvingTabs(
			[httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
			store,
		);
		const first = await a.submit(scope, grant);
		if (first.status !== "unknown") throw new Error(first.status);
		const { intentId } = first;
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		interleave = async () => {
			await b.retry(scope, project, intentId, { command: grant });
		};
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
		expect(JSON.parse((await inner.read(intentId)) as string)).toMatchObject({ attempts: 2 });
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});
});

describe("R3: resolving a storage-faulted intent", () => {
	async function faultedTabs() {
		const { store, control } = faultyStore();
		const original = deferred<WireMutationResult>();
		const tabs = resolvingTabs([original.promise, httpError(0, "TIMEOUT")], store);
		const first = tabs.a.submit(scope, grant);
		await until(() => tabs.sent.length === 1);
		const { intentId } = await listedIntent(tabs.a);
		control.next = "after-then-down";
		original.resolve({ ok: false, code: "FORBIDDEN" });
		expect(await first).toMatchObject({ status: "storage_fault", intentId });
		return { ...tabs, control, intentId };
	}

	test("storage back with nothing stored: the authoritative answer settles and ends the fault", async () => {
		const { asked, a, control, intentId } = await faultedTabs();
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		control.down = false;
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({
			status: "not_applied",
			code: "RESOLVED_NOT_APPLIED",
		});
		expect(await a.unresolved(scope, project)).toEqual([]);
	});

	test("the fence restored and retried by another tab during resolution: stale, kept", async () => {
		const { sent, asked, a, b, control, intentId, store } = await faultedTabs();
		const reconciling = a.reconcile(scope, project, intentId);
		await until(() => asked.length === 1);
		// Storage recovers. This runner re-establishes the fence (any submission first recovers
		// faults; this one is the same intent, still claimed), and tab B, now seeing it, retries.
		control.down = false;
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "IN_FLIGHT", intentId });
		expect(await b.retry(scope, project, intentId, { command: grant })).toMatchObject({
			status: "unknown",
			code: "TIMEOUT",
		});
		asked[0]?.resolve("not_applied");
		expect(await reconciling).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
		expect(JSON.parse((await store.read(intentId)) as string)).toMatchObject({ attempts: 2 });
		expect(await a.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(new Set(sent.map(keyOf)).size).toBe(1);
	});
});
