import { describe, expect, spyOn, test } from "bun:test";
import type { WireMutationResult } from "@rolebook/client";
import type { SharingKitClient } from "../src/core/client.js";
import {
	createMemoryIntentStore,
	createWebStorageIntentStore,
	type IntentStore,
} from "../src/core/intent-store.js";
import {
	type AdmissionHook,
	createIntentRegistry,
	type IntentRecord,
	type IntentRegistry,
	requiredHorizonFrom,
	type RetryWindow,
	serializeIntentRecord,
	withAdmissionHook,
} from "../src/core/intents.js";
import {
	createSharingMutationRunner,
	type KeyedRetryCommandStore,
	type OutcomeResolution,
	type OutcomeResolver,
	type SharingMutationOutcome,
	type SharingMutationRunnerOptions,
	withActivityEpoch,
	withKeyedRetryCommands,
} from "../src/core/mutations.js";
import type { ProjectedCommand } from "../src/core/projection.js";
import {
	ALREADY,
	APPLIED,
	deferred,
	httpError,
	mapStorage,
	project,
	scope,
	scriptedClient,
	sharedLocks,
	withoutGlobal,
} from "./helpers.js";

const editor = { type: "user", id: "editor" };
const grant = { kind: "grantRole", resource: project, subject: editor, role: "viewer" } as const;
const invite = {
	kind: "issueInvitation",
	resource: project,
	recipient: { type: "email", email: "invitee@example.test" },
	role: "viewer",
	expiresAt: new Date("2030-05-05T05:05:05.555Z"),
} as const;
const DAY = 86_400_000;

interface Setup {
	client?: SharingKitClient & { readonly sent: unknown[] };
	answers?: (WireMutationResult | Error | Promise<WireMutationResult>)[];
	store?: IntentStore;
	retryWindow?: RetryWindow;
	clock?: { now: number };
	newKey?: () => string;
	extra?: Partial<Omit<SharingMutationRunnerOptions, "client" | "registry">>;
}

function setup(options: Setup = {}) {
	const client = options.client ?? scriptedClient(options.answers ?? []);
	const store = options.store ?? createMemoryIntentStore();
	const clock = options.clock ?? { now: Date.parse("2026-01-01T00:00:00Z") };
	let n = 0;
	const registry = createIntentRegistry({
		store,
		now: () => clock.now,
		newKey: options.newKey ?? (() => `key-${++n}-${Math.random().toString(36).slice(2, 8)}`),
		...(options.retryWindow === undefined ? {} : { retryWindow: options.retryWindow }),
	});
	const runner = createSharingMutationRunner({
		client,
		registry,
		now: () => clock.now,
		onInvitationIssued: () => undefined,
		...options.extra,
	});
	return { client, store, clock, registry, runner };
}

function keyOf(command: unknown): string {
	return (command as { idempotencyKey: string }).idempotencyKey;
}

function intentOf(outcome: SharingMutationOutcome): string {
	if (!("intentId" in outcome) || outcome.intentId === undefined)
		throw new Error(`no intent: ${outcome.status}`);
	return outcome.intentId;
}

describe("admission", () => {
	test("an unresolved double click sends once", async () => {
		const pending = deferred<WireMutationResult>();
		const { runner, client } = setup({ answers: [pending.promise] });
		// Either click may win admission (digest completion order is not fixed); exactly one sends.
		const clicks = [runner.submit(scope, grant), runner.submit(scope, grant)];
		// The one that lost, while the other is unanswered: it would be a new submission after that.
		expect(await Promise.race(clicks)).toMatchObject({ status: "blocked" });
		while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		expect(client.sent).toHaveLength(1);
		pending.resolve(APPLIED);
		const outcomes = await Promise.all(clicks);
		const applied = outcomes.filter((outcome) => outcome.status === "applied");
		const blocked = outcomes.filter((outcome) => outcome.status === "blocked");
		expect(applied).toHaveLength(1);
		expect(blocked).toHaveLength(1);
		expect(["IN_FLIGHT", "UNRESOLVED_INTENT"]).toContain((blocked[0] as { reason: string }).reason);
		expect(client.sent).toHaveLength(1);
		// Settled: the same command later is a new intent with a new key.
		await runner.submit(scope, grant);
		expect(client.sent).toHaveLength(2);
		expect(keyOf(client.sent[0])).not.toBe(keyOf(client.sent[1]));
	});

	test("two tabs (two runners, two stores over one localStorage + locks) send once", async () => {
		const storage = mapStorage();
		const locks = sharedLocks();
		const pending = deferred<WireMutationResult>();
		const client = scriptedClient([pending.promise]);
		const tabA = setup({ client, store: createWebStorageIntentStore({ storage, locks }) });
		const tabB = setup({ client, store: createWebStorageIntentStore({ storage, locks }) });
		const results = Promise.all([
			tabA.runner.submit(scope, grant),
			tabB.runner.submit(scope, grant),
		]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		pending.resolve(APPLIED);
		const [a, b] = await results;
		expect(client.sent).toHaveLength(1);
		expect([a.status, b.status].sort()).toEqual(["applied", "blocked"]);
	});

	test("the command is snapshotted before admission: later mutation and Date setters change nothing", async () => {
		const { runner, client } = setup();
		const expiresAt = new Date("2030-05-05T05:05:05.555Z");
		const command: { recipient: { type: "email"; email: string }; role: string } & Record<
			string,
			unknown
		> = {
			...invite,
			recipient: { ...invite.recipient },
			expiresAt,
		};
		const running = runner.submit(scope, command);
		command.recipient.email = "attacker@example.test";
		command.role = "owner";
		expiresAt.setUTCFullYear(2099);
		await running;
		expect(client.sent[0]).toMatchObject({
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
		});
		expect((client.sent[0] as { expiresAt: Date }).expiresAt.toISOString()).toBe(
			"2030-05-05T05:05:05.555Z",
		);
	});

	test("a getter-bearing command is invalid and nothing is sent", async () => {
		const { runner, client } = setup();
		let reads = 0;
		const command = Object.defineProperty({ kind: "revokeMember", resource: project }, "subject", {
			enumerable: true,
			get: () => {
				reads += 1;
				return reads === 1 ? editor : { type: "user", id: "owner" };
			},
		});
		expect(await runner.submit(scope, command)).toEqual({
			status: "invalid",
			code: "COMMAND_INVALID",
		});
		expect(client.sent).toHaveLength(0);
	});

	test("crypto, storage, atomicity and key failures are unavailable with zero sends", async () => {
		const crypto = setup();
		await withoutGlobal("crypto", async () => {
			expect(await crypto.runner.submit(scope, grant)).toMatchObject({
				status: "unavailable",
				code: "CRYPTO_UNAVAILABLE",
			});
		});
		const noLocks = setup({
			store: createWebStorageIntentStore({ storage: mapStorage(), locks: undefined }),
		});
		expect(await noLocks.runner.submit(scope, grant)).toMatchObject({
			code: "ATOMICITY_UNAVAILABLE",
		});
		const noStorage = setup({
			store: createWebStorageIntentStore({ storage: undefined, locks: sharedLocks() }),
		});
		expect(await noStorage.runner.submit(scope, grant)).toMatchObject({
			code: "STORAGE_UNAVAILABLE",
		});
		const longKey = setup({ newKey: () => "x".repeat(129) });
		expect(await longKey.runner.submit(scope, grant)).toMatchObject({
			code: "IDEMPOTENCY_KEY_INVALID",
		});
		const noCallback = setup();
		noCallback.runner = createSharingMutationRunner({
			client: noCallback.client,
			registry: noCallback.registry,
		});
		expect(await noCallback.runner.submit(scope, invite)).toMatchObject({
			code: "INVITATION_CALLBACK_MISSING",
		});
		for (const run of [crypto, noLocks, noStorage, longKey, noCallback])
			expect(run.client.sent).toHaveLength(0);
	});
});

describe("unknown outcomes", () => {
	test("a network failure is unknown and blocks the same command across policy and context changes", async () => {
		const { runner, client } = setup({ answers: [httpError(0, "TIMEOUT")] });
		const first = await runner.submit(scope, grant);
		expect(first).toMatchObject({ status: "unknown", code: "TIMEOUT" });
		for (const changed of [
			scope,
			{ ...scope, policy: "p2" },
			{ ...scope, context: "mfa-stepped-up" },
		]) {
			expect(await runner.submit(changed, grant)).toMatchObject({
				status: "blocked",
				reason: "UNRESOLVED_INTENT",
				intentId: intentOf(first),
				intentStatus: "unknown",
			});
		}
		expect(client.sent).toHaveLength(1);
	});

	test("a credential scope change (another actor or tenant) is another intent", async () => {
		const { runner, client } = setup({ answers: [httpError(503, "INTERNAL")] });
		const first = await runner.submit(scope, grant);
		expect(first.status).toBe("unknown");
		const other = await runner.submit({ ...scope, actor: "user:editor2" }, grant);
		expect(other.status).toBe("applied");
		expect(client.sent).toHaveLength(2);
		expect(keyOf(client.sent[0])).not.toBe(keyOf(client.sent[1]));
		// And the other actor cannot touch the first actor's intent.
		expect(
			await runner.retry({ ...scope, actor: "user:editor2" }, project, intentOf(first)),
		).toMatchObject({ status: "blocked", reason: "NOT_FOUND" });
	});

	test("only a pre-execution refusal of the first attempt proves not applied", async () => {
		const cases: [WireMutationResult | Error, "not_applied" | "unknown"][] = [
			[{ ok: false, code: "FORBIDDEN" }, "not_applied"],
			[httpError(400, "INVALID_REQUEST"), "not_applied"],
			[httpError(401, "UNAUTHENTICATED"), "not_applied"],
			[httpError(403, "CSRF"), "not_applied"],
			[httpError(500, "INTERNAL"), "unknown"],
			[httpError(0, "TIMEOUT"), "unknown"],
			[httpError(400, "UNEXPECTED_RESPONSE"), "unknown"],
			[new TypeError("fetch failed"), "unknown"],
		];
		for (const [answer, expected] of cases) {
			const { runner, client } = setup({ answers: [answer] });
			expect((await runner.submit(scope, grant)).status).toBe(expected);
			const again = await runner.submit(scope, grant);
			// Proven not applied: a resubmit is a fresh intent. Unknown: blocked.
			expect(again.status).toBe(expected === "not_applied" ? "applied" : "blocked");
			expect(client.sent.length).toBe(expected === "not_applied" ? 2 : 1);
		}
	});

	test("unknown is never retried automatically, and retry needs a declared window", async () => {
		const { runner, client } = setup({ answers: [httpError(502, "INTERNAL")] });
		const first = await runner.submit(scope, grant);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(client.sent).toHaveLength(1);
		expect(await runner.retry(scope, project, intentOf(first))).toMatchObject({
			status: "blocked",
			reason: "RETRY_WINDOW_UNDECLARED",
		});
		expect(client.sent).toHaveLength(1);
	});

	test("an explicit retry reuses the key; a retry refusal does not resolve the original", async () => {
		const { runner, client } = setup({
			retryWindow: { serverRetentionMs: 30 * DAY },
			answers: [
				httpError(0, "TIMEOUT"),
				{ ok: false, code: "FORBIDDEN" },
				httpError(400, "INVALID_REQUEST"),
				ALREADY,
			],
		});
		const first = await runner.submit(scope, grant);
		const id = intentOf(first);
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "unknown",
			code: "RETRY_REFUSED",
			retryRefusedCode: "FORBIDDEN",
		});
		// Even a pre-execution code on a retry proves nothing about the first attempt.
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "unknown",
			code: "INVALID_REQUEST",
		});
		expect(await runner.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
		});
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(new Set(client.sent.map(keyOf)).size).toBe(1);
		expect(client.sent).toHaveLength(4);
		expect((await runner.unresolved(scope, project)).length).toBe(0);
	});

	test("retention boundary, clock rollback and a moved resource block retry with zero sends", async () => {
		const window = 10 * DAY;
		const moved = { gone: false };
		const client = scriptedClient([httpError(0, "TIMEOUT"), ALREADY], {
			permissions: async () =>
				moved.gone
					? { ok: false, code: "NOT_FOUND_OR_DENIED" }
					: {
							ok: true,
							code: "EVALUATED",
							permissions: { resource: project, sharingRevision: "9", allowed: {}, decisions: {} },
						},
		});
		const { runner, clock } = setup({ client, retryWindow: { serverRetentionMs: window } });
		const sentAt = clock.now;
		const id = intentOf(await runner.submit(scope, grant));

		clock.now = sentAt - 1;
		expect(await runner.retry(scope, project, id)).toMatchObject({ reason: "CLOCK_ROLLBACK" });
		clock.now = sentAt + window;
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "RETRY_WINDOW_EXPIRED",
		});
		clock.now = sentAt + window - 1;
		moved.gone = true;
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "RESOURCE_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(1);
		moved.gone = false;
		expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
	});
});

describe("a retry claim confirmed only after the window closed", () => {
	const window = { serverRetentionMs: DAY };

	type StoreHook = ((id: string) => Promise<void> | void) | undefined;

	/**
	 * A memory store that runs `before` ahead of its next update (a throw there writes nothing), and
	 * `after` once an update has committed, before its caller hears of it. `read` runs ahead of the next
	 * read. With `readBack`, an update answers what is stored when its caller hears of it, which a peer
	 * may have changed since. With `retried`, the next update runs its callback on what is stored, discards
	 * the answer, and runs it again after that, as an optimistic store whose first write loses. `writes`
	 * counts the updates that changed something.
	 */
	function slowStore() {
		const inner = createMemoryIntentStore();
		const hook: {
			before?: StoreHook;
			after?: StoreHook;
			retried?: StoreHook;
			read?: StoreHook;
			/** Between a read, or a listing, and its answer. */
			found?: StoreHook;
			listed?: (() => Promise<undefined>) | undefined;
			readBack?: true;
			/** With `readBack`, between that read and its answer. */
			told?: StoreHook;
		} = {};
		let writes = 0;
		const store: IntentStore = {
			...inner,
			async update(id, change) {
				const before = hook.before;
				hook.before = undefined;
				await before?.(id);
				const retried = hook.retried;
				hook.retried = undefined;
				if (retried !== undefined) {
					change(await inner.read(id));
					await retried(id);
				}
				const stored = await inner.update(id, (current) => {
					const next = change(current);
					if (next !== undefined) writes += 1;
					return next;
				});
				const after = hook.after;
				hook.after = undefined;
				await after?.(id);
				if (hook.readBack !== true) return stored;
				const readBack = await inner.read(id);
				const told = hook.told;
				hook.told = undefined;
				await told?.(id);
				return readBack;
			},
			async read(id) {
				const read = hook.read;
				hook.read = undefined;
				await read?.(id);
				const stored = await inner.read(id);
				const found = hook.found;
				hook.found = undefined;
				await found?.(id);
				return stored;
			},
			async entries() {
				const stored = await inner.entries();
				const listed = hook.listed;
				hook.listed = undefined;
				await listed?.();
				return stored;
			},
		};
		return { inner, store, hook, writes: () => writes };
	}

	async function unresolvedIntent(extra: Setup["extra"] = {}) {
		const { inner, store, hook } = slowStore();
		const made = setup({ store, retryWindow: window, answers: [httpError(0, "TIMEOUT")], extra });
		const id = intentOf(await made.runner.submit(scope, grant));
		return { ...made, inner, hook, id };
	}

	test("sends nothing at or past the window, and the intent stays unresolved", async () => {
		for (const late of [DAY, DAY + 1]) {
			const { runner, client, clock, registry, hook, id } = await unresolvedIntent();
			const before = await registry.get(id);
			const sentAt = clock.now;
			clock.now = sentAt + DAY - 1;
			hook.after = () => {
				clock.now = sentAt + late;
			};
			expect(await runner.retry(scope, project, id)).toEqual({
				status: "blocked",
				reason: "RETRY_WINDOW_EXPIRED",
				kind: "grantRole",
				intentId: id,
				intentStatus: "unknown",
			});
			expect(client.sent).toHaveLength(1);
			expect(await registry.get(id)).toEqual({
				...(before as NonNullable<typeof before>),
				updatedAt: sentAt + DAY - 1,
				attempts: 2,
			});
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: id, status: "unknown", attempts: 2, inFlight: false },
			]);
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		}
	});

	test("a claim confirmed just inside the window is still sent, with the same key", async () => {
		const { runner, client, clock, hook, id } = await unresolvedIntent();
		const sentAt = clock.now;
		hook.after = () => {
			clock.now = sentAt + DAY - 1;
		};
		expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(keyOf(client.sent[1])).toBe(keyOf(client.sent[0]));
	});

	test("a clock set back while the store confirmed the claim blocks too", async () => {
		const { runner, client, clock, registry, hook, id } = await unresolvedIntent();
		hook.after = () => {
			clock.now -= 1;
		};
		expect(await runner.retry(scope, project, id)).toMatchObject({ reason: "CLOCK_ROLLBACK" });
		expect(client.sent).toHaveLength(1);
		expect(await registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
	});

	test("what another tab did meanwhile is kept: abandoned, settled or claimed again", async () => {
		for (const [change, kept] of [
			[(record) => ({ ...record, status: "abandoned" }), { status: "abandoned", attempts: 2 }],
			[() => null, undefined],
			[(record) => ({ ...record, attempts: 3 }), { status: "pending", attempts: 3 }],
		] as [
			Parameters<IntentRegistry["transition"]>[2],
			{ status: "abandoned" | "pending"; attempts: number } | undefined,
		][]) {
			const { runner, client, clock, registry, inner, hook, id } = await unresolvedIntent();
			const key = keyOf(client.sent[0]);
			hook.after = async () => {
				await createIntentRegistry({ store: inner }).transition(id, key, change);
				clock.now += DAY;
			};
			// Settled by a peer: nothing is stored, so no status is reported.
			expect(await runner.retry(scope, project, id)).toEqual({
				status: "blocked",
				reason: "RETRY_WINDOW_EXPIRED",
				...(kept === undefined
					? {}
					: { kind: "grantRole", intentId: id, intentStatus: kept.status }),
			});
			expect(client.sent).toHaveLength(1);
			const stored = await registry.get(id);
			if (kept === undefined) expect(stored).toBeUndefined();
			else expect(stored).toMatchObject(kept);
		}
	});

	test("a record that replaced the claim before its undo is left alone and not reported", async () => {
		const { runner, client, clock, registry, inner, hook, id } = await unresolvedIntent();
		const key = keyOf(client.sent[0]);
		let theirs: unknown;
		// The store answers with the claim it committed, not with what a peer wrote since.
		hook.after = async () => {
			const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
			await peer.transition(id, key, () => null);
			theirs = (await peer.begin({ scope, command: grant })).record;
			clock.now += DAY;
		};
		expect(await runner.retry(scope, project, id)).toEqual({
			status: "blocked",
			reason: "RETRY_WINDOW_EXPIRED",
		});
		expect(client.sent).toHaveLength(1);
		expect(theirs).toMatchObject({ idempotencyKey: "peer-key", status: "pending" });
		expect((await registry.get(id)) as unknown).toEqual(theirs);
	});

	test("a store that fails to undo the claim still ends with an unresolved record", async () => {
		const { runner, client, clock, registry, hook, id } = await unresolvedIntent();
		hook.after = () => {
			clock.now += DAY;
			// The undo commits, but its acknowledgement is lost.
			hook.after = () => {
				throw new Error("store down");
			};
		};
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "blocked",
			reason: "RETRY_WINDOW_EXPIRED",
			intentStatus: "unknown",
		});
		expect(client.sent).toHaveLength(1);
		expect(await registry.get(id)).toMatchObject({ status: "unknown" });
	});

	/** A retry whose claim is refused late and whose undo fails before it writes anything. */
	async function failedUndo() {
		const made = await unresolvedIntent({ resolveOutcome: () => "unknown" });
		const { runner, clock, hook, id } = made;
		const sentAt = clock.now;
		hook.after = () => {
			clock.now = sentAt + DAY;
			hook.before = () => {
				throw new Error("store down");
			};
		};
		expect(await runner.retry(scope, project, id)).toEqual({
			status: "blocked",
			reason: "RETRY_WINDOW_EXPIRED",
			kind: "grantRole",
			intentId: id,
			intentStatus: "unknown",
		});
		const claimed = await made.registry.get(id);
		expect(claimed).toMatchObject({ status: "pending", attempts: 2 });
		const peer = createIntentRegistry({ store: made.inner });
		return { ...made, peer, key: keyOf(made.client.sent[0]) };
	}

	test("an undo that failed before writing is finished before anything else is sent", async () => {
		const { runner, client, registry, hook, id } = await failedUndo();
		hook.before = () => {
			throw new Error("still down");
		};
		expect(await runner.submit(scope, grant)).toMatchObject({ reason: "STORAGE_FAULT" });
		expect(await registry.get(id)).toMatchObject({ status: "pending", attempts: 2 });
		expect(await runner.submit(scope, grant)).toMatchObject({
			reason: "UNRESOLVED_INTENT",
			intentStatus: "unknown",
		});
		expect(await registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
		expect(client.sent).toHaveLength(1);
	});

	test("a failed undo never recreates a record a peer settled", async () => {
		const { runner, client, registry, peer, key, id } = await failedUndo();
		await peer.transition(id, key, () => null);
		expect(await runner.reconcile(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
		expect(await registry.get(id)).toBeUndefined();
		expect(await runner.unresolved(scope, project)).toEqual([]);
		// The fault is over too: the same command is a new intent.
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
		expect(keyOf(client.sent[1])).not.toBe(key);
	});

	test("a failed undo never downgrades a peer's newer claim of the same key", async () => {
		const { runner, client, registry, peer, key, id } = await failedUndo();
		await peer.transition(id, key, (record) => ({ ...record, attempts: record.attempts + 1 }));
		const theirs = await registry.get(id);
		expect(theirs).toMatchObject({ status: "pending", attempts: 3 });
		expect(await runner.submit(scope, grant)).toMatchObject({
			reason: "UNRESOLVED_INTENT",
			intentStatus: "pending",
		});
		expect(await registry.get(id)).toEqual(theirs as NonNullable<typeof theirs>);
		expect(client.sent).toHaveLength(1);
	});

	const peers = {
		"a newer claim": (record) => ({ ...record, attempts: record.attempts + 1 }),
		"an abandonment": (record) => ({ ...record, status: "abandoned" }),
		"a settlement": () => null,
		"a replacement": () => null,
	} satisfies Record<string, Parameters<IntentRegistry["transition"]>[2]>;
	const expired = { status: "blocked", reason: "RETRY_WINDOW_EXPIRED" } as const;
	const missing = { status: "blocked", reason: "NOT_FOUND" } as const;
	const inactive = { status: "blocked", reason: "SCOPE_CHANGED" } as const;
	const abandoned = { status: "blocked", reason: "ABANDONED_NEEDS_RESOLUTION" };
	const claimedElsewhere = { status: "blocked", reason: "UNRESOLVED_INTENT" };
	for (const [name, change, whileActive, afterWindow] of [
		["a newer claim", peers["a newer claim"], claimedElsewhere, expired],
		["an abandonment", peers["an abandonment"], abandoned, abandoned],
		["a settlement", peers["a settlement"], missing, missing],
		["a replacement", peers["a replacement"], missing, missing],
	] as const) {
		for (const [then, expected] of [
			["the runner may still act", whileActive],
			["the runner may no longer act", inactive],
			["the window closed", afterWindow],
		] as const) {
			test(`a store that reads back ${name} of a peer sends nothing: ${then}`, async () => {
				let active = true;
				const { runner, client, clock, registry, inner, hook, id } = await unresolvedIntent({
					isActive: () => active,
					resolveOutcome: () => "unknown",
				});
				const key = keyOf(client.sent[0]);
				hook.readBack = true;
				hook.after = async () => {
					const peer = createIntentRegistry({
						store: inner,
						newKey: () => "peer-key",
						now: () => clock.now,
					});
					await peer.transition(id, key, change);
					if (name === "a replacement") await peer.begin({ scope, command: grant });
					if (then === "the runner may no longer act") active = false;
					if (then === "the window closed") clock.now += DAY;
				};
				const outcome = await runner.retry(scope, project, id);
				const theirs = await registry.get(id);
				expect(theirs).toEqual(
					name === "a settlement"
						? undefined
						: expect.objectContaining(
								{
									"a newer claim": { idempotencyKey: key, status: "pending", attempts: 3 },
									"an abandonment": { idempotencyKey: key, status: "abandoned", attempts: 2 },
									"a replacement": {
										idempotencyKey: "peer-key",
										status: "pending",
										attempts: 1,
									},
								}[name],
							),
				);
				// Only a record of the retried key is reported.
				expect(outcome as unknown).toEqual(
					theirs?.idempotencyKey === key
						? { ...expected, kind: "grantRole", intentId: id, intentStatus: theirs.status }
						: expected,
				);
				expect(client.sent).toHaveLength(1);
				// Nothing is owed either: a later call repairs and changes nothing.
				active = true;
				await runner.reconcile(scope, project, id);
				expect(await registry.get(id)).toEqual(theirs as NonNullable<typeof theirs>);
				expect(client.sent).toHaveLength(1);
			});
		}
	}

	test("an undo whose answer was lost never touches a peer's claim made at the same instant", async () => {
		let active = true;
		const { runner, client, clock, registry, inner, hook, id } = await unresolvedIntent({
			isActive: () => active,
			resolveOutcome: () => "unknown",
		});
		// The clock never moves, so only `attempts` tells the two claims apart.
		hook.after = () => {
			active = false;
			hook.after = () => {
				throw new Error("answer lost");
			};
		};
		expect(await runner.retry(scope, project, id)).toMatchObject({ reason: "SCOPE_CHANGED" });
		expect(await registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
		const answer = deferred<WireMutationResult>();
		const peer = setup({ store: inner, clock, retryWindow: window, answers: [answer.promise] });
		const retried = peer.runner.retry(scope, project, id, { command: grant });
		while (peer.client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		const theirs = await registry.get(id);
		expect(theirs).toMatchObject({ status: "pending", attempts: 3, updatedAt: clock.now });

		active = true;
		expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "unknown" });
		expect(await registry.get(id)).toEqual(theirs as NonNullable<typeof theirs>);
		expect(client.sent).toHaveLength(1);
		answer.resolve(APPLIED);
		expect(await retried).toMatchObject({ status: "applied" });
	});

	test("a lost undo and a record restored after settlement still end with an unresolved claim", async () => {
		// One clock reading and one key throughout, so equal claims are equal byte for byte.
		const store = slowStore();
		const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
		const tab = (
			answers: Promise<WireMutationResult>[] = [],
			from: IntentStore = store.inner,
			extra: Setup["extra"] = {},
		) =>
			setup({ store: from, clock, retryWindow: window, newKey: () => "one-key", answers, extra });
		const sentBy = async ({ client }: ReturnType<typeof tab>) => {
			while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		};
		const [first, second, third] = [
			deferred<WireMutationResult>(),
			deferred<WireMutationResult>(),
			deferred<WireMutationResult>(),
		];
		let active = true;
		const a = tab([first.promise]);
		const b = tab([], store.store, { isActive: () => active, resolveOutcome: () => "unknown" });
		const c = tab([second.promise]);
		const d = tab([third.promise]);
		const peer = tab();

		const sending = a.runner.submit(scope, grant);
		await sentBy(a);
		const [[id]] = (await store.inner.entries()) as [[string, string]];
		// B claims, is fenced, and undoes its claim, but never hears that the undo was written.
		store.hook.after = () => {
			active = false;
			store.hook.after = () => {
				throw new Error("answer lost");
			};
		};
		expect(await b.runner.retry(scope, project, id, { command: grant })).toMatchObject({
			reason: "SCOPE_CHANGED",
		});
		expect(await a.registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
		// Another tab settles the intent. D sends the command anew, and that record is settled too.
		await peer.registry.transition(id, "one-key", () => null);
		const refused = d.runner.submit(scope, grant);
		await sentBy(d);
		await peer.registry.transition(id, "one-key", () => null);
		// A hears nothing from the server and restores its own record.
		first.reject(httpError(0, "TIMEOUT"));
		expect(await sending).toMatchObject({ status: "unknown" });
		expect(await a.registry.get(id)).toMatchObject({ status: "unknown", attempts: 1 });
		// C claims it: the very bytes B wrote.
		const retried = c.runner.retry(scope, project, id, { command: grant });
		await sentBy(c);
		const claimed = await a.registry.get(id);
		expect(claimed).toMatchObject({ status: "pending", attempts: 2, updatedAt: clock.now });

		active = true;
		expect(await b.runner.reconcile(scope, project, id)).toMatchObject({ status: "unknown" });
		const recovered = { ...(claimed as NonNullable<typeof claimed>), status: "unknown" as const };
		expect(await a.registry.get(id)).toEqual(recovered);
		for (const { runner } of [a, b, peer])
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		// The refusal of a first attempt does not delete a record that counts another claim.
		third.resolve({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(await refused).toMatchObject({ status: "unknown", concurrentAttempt: true });
		expect(await a.registry.get(id)).toEqual(recovered);
		expect([a, b, c, d, peer].map(({ client }) => client.sent.length)).toEqual([1, 0, 1, 1, 0]);

		second.resolve(APPLIED);
		const settled = await retried;
		expect(settled).toMatchObject({ status: "applied" });
		expect(settled).not.toHaveProperty("recordRetained");
		expect(await store.inner.entries()).toEqual([]);
	});

	for (const [name, change] of [
		["replaced", peers["a replacement"]],
		["settled", peers["a settlement"]],
	] as const) {
		for (const refusedBy of ["the window", "the runner"] as const) {
			test(`a claim refused by ${refusedBy} reports no status of a record a peer ${name} since`, async () => {
				let active = true;
				const { runner, client, clock, registry, inner, hook, id } = await unresolvedIntent({
					isActive: () => active,
				});
				const key = keyOf(client.sent[0]);
				hook.readBack = true;
				hook.before = () => {
					if (refusedBy === "the window") clock.now += DAY;
					else active = false;
				};
				hook.after = async () => {
					const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
					await peer.transition(id, key, change);
					if (name === "replaced") await peer.begin({ scope, command: grant });
				};
				expect(await runner.retry(scope, project, id)).toEqual(
					refusedBy === "the window" ? expired : inactive,
				);
				expect(client.sent).toHaveLength(1);
				expect((await registry.get(id))?.idempotencyKey).toBe(
					name === "replaced" ? "peer-key" : undefined,
				);
			});
		}
	}

	test("a claim that finds no record reports the change when the runner stopped meanwhile", async () => {
		for (const stays of [true, false]) {
			let active = true;
			const { runner, client, inner, hook, id } = await unresolvedIntent({
				isActive: () => active,
			});
			hook.before = async () => {
				await inner.update(id, () => null);
			};
			hook.after = () => {
				active = stays;
			};
			expect(await runner.retry(scope, project, id)).toEqual(stays ? missing : inactive);
			expect(client.sent).toHaveLength(1);
		}
	});

	describe("a store answer that arrives late, or for an earlier admission", () => {
		const inFlight = { status: "blocked", reason: "IN_FLIGHT" } as const;
		const fail = () => {
			throw new Error("store down");
		};
		async function until(condition: () => boolean | Promise<boolean>) {
			for (let wait = 0; !(await condition()); wait += 1) {
				if (wait > 1000) throw new Error("never happened");
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
		}

		test("a submission is in flight from the moment its record is stored", async () => {
			const { inner, store, hook } = slowStore();
			const gate = deferred<undefined>();
			hook.after = () => gate.promise;
			let asked = 0;
			const { runner, client } = setup({
				store,
				retryWindow: window,
				extra: {
					resolveOutcome: () => {
						asked += 1;
						return "not_applied";
					},
				},
			});
			const submitted = runner.submit(scope, grant);
			await until(async () => (await inner.entries()).length === 1);
			const before = await inner.entries();
			const id = before[0]?.[0] as string;
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: id, status: "pending", inFlight: true, retryBlocked: "IN_FLIGHT" },
			]);
			for (const call of [
				runner.retry(scope, project, id, { command: grant }),
				runner.reconcile(scope, project, id),
				runner.abandon(scope, project, id),
				runner.submit(scope, grant),
			])
				expect(await call).toMatchObject(inFlight);
			expect(await inner.entries()).toEqual(before);
			expect([asked, client.sent.length]).toEqual([0, 0]);
			gate.resolve(undefined);
			expect(await submitted).toMatchObject({ status: "applied", intentId: id });
			expect(client.sent).toHaveLength(1);
			expect(await inner.entries()).toEqual([]);
		});

		for (const method of ["retry", "reconcile"] as const) {
			test(`a ${method} still reading when a submission creates the record leaves it alone`, async () => {
				const { inner, store, hook } = slowStore();
				let asked = 0;
				const { runner, client } = setup({
					store,
					retryWindow: window,
					extra: {
						resolveOutcome: () => {
							asked += 1;
							return "not_applied";
						},
					},
				});
				// Settled at once: the intent id is known, and nothing is stored for it.
				const id = intentOf(await runner.submit(scope, grant));
				const [read, admitted] = [deferred<undefined>(), deferred<undefined>()];
				hook.read = () => read.promise;
				const early =
					method === "retry"
						? runner.retry(scope, project, id, { command: grant })
						: runner.reconcile(scope, project, id);
				hook.after = () => admitted.promise;
				const submitted = runner.submit(scope, grant);
				await until(async () => (await inner.entries()).length === 1);
				const before = await inner.entries();
				read.resolve(undefined);
				expect(await early).toMatchObject({ ...inFlight, intentId: id, intentStatus: "pending" });
				expect(await inner.entries()).toEqual(before);
				expect([asked, client.sent.length]).toEqual([0, 1]);
				admitted.resolve(undefined);
				expect(await submitted).toMatchObject({ status: "applied", intentId: id });
				expect(client.sent).toHaveLength(2);
				expect(await inner.entries()).toEqual([]);
			});
		}

		test("a retry does not claim the record of a submission admitted since it read its own", async () => {
			const { inner, store, hook } = slowStore();
			const client = scriptedClient([httpError(0, "TIMEOUT")]);
			// One key throughout, so the key alone does not tell the two records apart.
			const { runner } = setup({ client, store, retryWindow: window, newKey: () => "one-key" });
			const id = intentOf(await runner.submit(scope, grant));
			const [asked, readable, admitted] = [
				deferred<undefined>(),
				deferred<undefined>(),
				deferred<undefined>(),
			];
			const { permissions } = client;
			client.permissions = async (input) => {
				asked.resolve(undefined);
				await readable.promise;
				return permissions(input);
			};
			const retried = runner.retry(scope, project, id);
			await asked.promise;
			await inner.update(id, () => null);
			hook.after = () => admitted.promise;
			const submitted = runner.submit(scope, grant);
			await until(async () => (await inner.entries()).length === 1);
			readable.resolve(undefined);
			expect(await retried).toMatchObject({ ...inFlight, intentId: id, intentStatus: "pending" });
			expect(client.sent).toHaveLength(1);
			admitted.resolve(undefined);
			expect(await submitted).toMatchObject({ status: "applied", intentId: id });
			expect(client.sent).toHaveLength(2);
			expect(await inner.entries()).toEqual([]);
		});

		test("a run of the admission that the store did not commit leaves nothing in flight", async () => {
			const inner = createMemoryIntentStore();
			const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
			let conflict: "peer" | "fail" | undefined;
			let late: (() => unknown) | undefined;
			const store: IntentStore = {
				...inner,
				async update(id, change) {
					const mode = conflict;
					conflict = undefined;
					// An optimistic store: this run finds nothing, and its write then loses.
					if (mode !== undefined) change(null);
					if (mode === "peer") await peer.begin({ scope, command: grant });
					if (mode === "fail") {
						late = () => change(null);
						return fail();
					}
					return inner.update(id, change);
				},
			};
			const { runner, client } = setup({ store, retryWindow: window });
			conflict = "fail";
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
			// A store that runs it once more after it has failed.
			late?.();
			conflict = "peer";
			const outcome = await runner.submit(scope, grant);
			expect(outcome).toMatchObject({ status: "blocked", reason: "UNRESOLVED_INTENT" });
			expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
			expect(await runner.abandon(scope, project, intentOf(outcome))).toMatchObject({
				status: "abandoned",
			});
			expect(client.sent).toHaveLength(0);
		});

		test("a settlement confirmed late does not end the fault of the next admission", async () => {
			const { inner, store, hook } = slowStore();
			const second = deferred<WireMutationResult>();
			const { runner, client } = setup({
				store,
				retryWindow: window,
				answers: [httpError(0, "TIMEOUT"), second.promise],
				extra: { resolveOutcome: () => "not_applied" },
			});
			const id = intentOf(await runner.submit(scope, grant));
			const confirmed = deferred<undefined>();
			hook.after = () => confirmed.promise;
			const reconciling = runner.reconcile(scope, project, id);
			await until(async () => (await inner.entries()).length === 0);
			// The same command is a new intent now. Its answer is lost, and so is its fence.
			const submitted = runner.submit(scope, grant);
			await until(() => client.sent.length === 2);
			hook.before = fail;
			second.reject(httpError(0, "TIMEOUT"));
			expect(await submitted).toMatchObject({ status: "storage_fault", intentId: id });
			confirmed.resolve(undefined);
			expect(await reconciling).toMatchObject({ status: "not_applied" });
			hook.before = fail;
			expect(await runner.submit(scope, { ...grant, role: "editor" })).toEqual({
				status: "blocked",
				reason: "STORAGE_FAULT",
			});
			expect(client.sent).toHaveLength(2);
		});

		const lostFirst = ["newer", "older"] as const;
		const lostOrders = (["a submission", "a retry after a reload"] as const).flatMap((attempt) =>
			lostFirst.map((first) => [attempt, first] as const),
		);
		for (const [attempt, lost] of lostOrders) {
			test(`the fence of ${attempt} settled since and of the next admission are lost, the ${lost} first: the next one's fault stays`, async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
				const asked: string[] = [];
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					answers: [first.promise, second.promise],
					extra: {
						resolveOutcome: ({ idempotencyKey }) => {
							asked.push(idempotencyKey);
							return "unknown";
						},
					},
				});
				let earlier: Promise<SharingMutationOutcome>;
				if (attempt === "a submission") earlier = runner.submit(scope, grant);
				else {
					// Admitted by an earlier page, so this runner never held its key.
					const page = setup({
						store: inner,
						clock,
						retryWindow: window,
						answers: [httpError(0, "TIMEOUT")],
					});
					const left = intentOf(await page.runner.submit(scope, grant));
					earlier = runner.retry(scope, project, left, { command: grant });
				}
				await until(() => client.sent.length === 1);
				// Another tab settles it before its answer arrives here.
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				clock.now += 1_000;
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await inner.update(id, () => null);
				const [newer, older] = [
					[second, later],
					[first, earlier],
				] as const;
				for (const [answer, outcome] of lost === "newer" ? [newer, older] : [older, newer]) {
					hook.before = fail;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await outcome).toMatchObject({ status: "storage_fault", intentId: id });
				}
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, storageFault: true, createdAt: clock.now, attempts: 1 },
				]);
				// Storage answers neither the recovery nor the read: only the held fault is left to ask about.
				hook.before = fail;
				hook.read = fail;
				await runner.reconcile(scope, project, id);
				expect(keyOf(client.sent[1])).not.toBe(keyOf(client.sent[0]));
				expect(asked).toEqual([keyOf(client.sent[1])]);
			});
		}

		for (const lost of lostFirst) {
			test(`a third admission that is never sent gives way to the sent one whose fence is lost, when the ${lost} fence is lost first`, async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
				const asked: string[] = [];
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					answers: [first.promise, second.promise],
					extra: {
						resolveOutcome: ({ idempotencyKey }) => {
							asked.push(idempotencyKey);
							return "unknown";
						},
					},
				});
				const older = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				clock.now += 1_000;
				const newer = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await inner.update(id, () => null);
				clock.now += 1_000;
				const admitted = deferred<undefined>();
				hook.after = () => admitted.promise;
				const third = runner.submit(scope, grant);
				await until(async () => (await inner.read(id)) !== null);
				const lose = async (
					answer: typeof first,
					outcome: Promise<SharingMutationOutcome>,
				): Promise<void> => {
					hook.before = fail;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await outcome).toMatchObject({ status: "storage_fault", intentId: id });
				};
				if (lost === "older") await lose(first, older);
				else await lose(second, newer);
				// Confirmed only now: it retires the key of the newer one, and is then undone.
				admitted.resolve(undefined);
				expect(await third).toEqual({ status: "blocked", reason: "STORAGE_FAULT" });
				// In the same store update, the sent attempt whose fence is lost takes its place.
				const [restored, left] = lost === "older" ? [0, 1] : [1, 0];
				const fence = { idempotencyKey: keyOf(client.sent[restored]), status: "unknown" };
				expect(await registry.get(id)).toMatchObject(fence);
				if (lost === "older") await lose(second, newer);
				else await lose(first, older);
				expect(await registry.get(id)).toMatchObject(fence);
				hook.before = fail;
				hook.read = fail;
				await runner.reconcile(scope, project, id);
				expect(client.sent).toHaveLength(2);
				expect(asked).toEqual([keyOf(client.sent[left])]);
				// Once the store answers, that record is the fence of both.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject(fence);
				expect(client.sent).toHaveLength(2);
			});

			test(`the newer of two sent ones is kept when the undo of a third admission fails between their lost fences, the ${lost} first`, async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
				const asked: string[] = [];
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					answers: [first.promise, second.promise],
					extra: {
						resolveOutcome: ({ idempotencyKey }) => {
							asked.push(idempotencyKey);
							return "unknown";
						},
					},
				});
				const older = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				clock.now += 1_000;
				const newer = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await inner.update(id, () => null);
				clock.now += 1_000;
				const admitted = deferred<undefined>();
				hook.after = () => admitted.promise;
				const third = runner.submit(scope, grant);
				await until(async () => (await inner.read(id)) !== null);
				const lose = async (
					answer: typeof first,
					outcome: Promise<SharingMutationOutcome>,
				): Promise<void> => {
					hook.before = fail;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await outcome).toMatchObject({ status: "storage_fault", intentId: id });
				};
				if (lost === "older") await lose(first, older);
				else await lose(second, newer);
				// Confirmed only now, and its undo fails: storage still holds the third one.
				hook.before = fail;
				admitted.resolve(undefined);
				expect(await third).toEqual({ status: "blocked", reason: "STORAGE_FAULT" });
				if (lost === "older") await lose(second, newer);
				else await lose(first, older);
				// Storage answers neither the recovery nor the read: only the held fault is left to ask about.
				hook.before = fail;
				hook.read = fail;
				await runner.reconcile(scope, project, id);
				expect(asked).toEqual([keyOf(client.sent[1])]);
				// Once storage works again, the newer one takes the place of the third.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: keyOf(client.sent[1]),
					status: "unknown",
				});
				expect(client.sent).toHaveLength(2);
			});
		}

		/** An intent another page left unresolved in `store`: the runner under test never held its key. */
		async function leftUnresolved(store: IntentStore, clock: { now: number }) {
			const page = setup({
				store,
				clock,
				retryWindow: window,
				answers: [httpError(0, "TIMEOUT")],
			});
			return intentOf(await page.runner.submit(scope, grant));
		}

		for (const lost of lostFirst) {
			test(`an admission that waited while a retry was sent is the newer attempt, also when the ${lost} fence is lost first`, async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
				const asked: string[] = [];
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					answers: [first.promise, second.promise],
					extra: {
						resolveOutcome: ({ idempotencyKey }) => {
							asked.push(idempotencyKey);
							return "unknown";
						},
					},
				});
				const id = await leftUnresolved(inner, clock);
				// Asked first, but the store runs its callback only after the retry was sent and settled.
				const stalled = deferred<undefined>();
				const reached = deferred<undefined>();
				hook.before = () => {
					reached.resolve(undefined);
					return stalled.promise;
				};
				const submitted = runner.submit(scope, grant);
				await reached.promise;
				const retried = runner.retry(scope, project, id, { command: grant });
				await until(() => client.sent.length === 1);
				await inner.update(id, () => null);
				stalled.resolve(undefined);
				await until(() => client.sent.length === 2);
				await inner.update(id, () => null);
				const [newer, older] = [
					[second, submitted],
					[first, retried],
				] as const;
				for (const [answer, outcome] of lost === "newer" ? [newer, older] : [older, newer]) {
					hook.before = fail;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await outcome).toMatchObject({ status: "storage_fault", intentId: id });
				}
				hook.before = fail;
				hook.read = fail;
				await runner.reconcile(scope, project, id);
				expect(keyOf(client.sent[1])).not.toBe(keyOf(client.sent[0]));
				expect(asked).toEqual([keyOf(client.sent[1])]);
			});

			test(`a newer admission that was never sent does not end the fault of a sent retry, when the ${lost} one fails first`, async () => {
				const { inner, store, hook } = slowStore();
				const answer = deferred<WireMutationResult>();
				const asked: string[] = [];
				let active = true;
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					answers: [answer.promise],
					extra: {
						isActive: () => active,
						resolveOutcome: ({ idempotencyKey }) => {
							asked.push(idempotencyKey);
							return "unknown";
						},
					},
				});
				const id = await leftUnresolved(inner, clock);
				const retried = runner.retry(scope, project, id, { command: grant });
				await until(() => client.sent.length === 1);
				await inner.update(id, () => null);
				const admitted = deferred<undefined>();
				hook.after = () => admitted.promise;
				const submitted = runner.submit(scope, grant);
				await until(async () => (await inner.read(id)) !== null);
				const theirs = await inner.read(id);
				const loseRetry = async () => {
					hook.before = fail;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await retried).toMatchObject({ status: "storage_fault", intentId: id });
				};
				const loseSubmission = async () => {
					active = false;
					hook.before = fail;
					admitted.resolve(undefined);
					expect(await submitted).toMatchObject({ status: "blocked", reason: "SCOPE_CHANGED" });
					active = true;
				};
				for (const lose of lost === "newer"
					? [loseSubmission, loseRetry]
					: [loseRetry, loseSubmission])
					await lose();
				// The held fault is about the attempt that was sent.
				hook.before = fail;
				hook.read = fail;
				await runner.reconcile(scope, project, id);
				expect(asked).toEqual([keyOf(client.sent[0])]);
				// The other record was never sent, so it is no fence: the recovery puts the sent attempt in its place.
				for (let again = 0; again < 2; again += 1)
					expect(await runner.submit(scope, grant)).toMatchObject({
						status: "blocked",
						reason: "UNRESOLVED_INTENT",
						intentId: id,
						intentStatus: "unknown",
					});
				expect(await inner.read(id)).not.toBe(theirs);
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: keyOf(client.sent[0]),
					status: "unknown",
				});
				expect(await runner.unresolved(scope, project)).toMatchObject([{ intentId: id }]);
				expect(client.sent).toHaveLength(1);
			});
		}

		const other = { ...grant, role: "editor" } as const;
		const faultBlocked = { status: "blocked", reason: "STORAGE_FAULT" } as const;

		/** Send `grant`, whose fence `lose()` then loses for good, while another call is waiting. */
		async function aboutToFault(made: ReturnType<typeof slowStore>, extra: Setup["extra"] = {}) {
			const { inner, store, hook } = made;
			const answer = deferred<WireMutationResult>();
			const { runner, client, clock, registry } = setup({
				store,
				retryWindow: window,
				answers: [answer.promise],
				extra,
			});
			const sent = runner.submit(scope, grant);
			await until(() => client.sent.length === 1);
			const [[id]] = (await inner.entries()) as [[string, string]];
			const lose = async () => {
				await inner.update(id, () => null);
				hook.before = fail;
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await sent).toMatchObject({ status: "storage_fault", intentId: id });
			};
			return { runner, client, clock, registry, id, lose };
		}

		/** A call that ends the fault of `id`, whose fence it restores, and sends nothing itself. */
		async function recover(runner: ReturnType<typeof setup>["runner"], id: string) {
			expect(await runner.submit(scope, grant)).toMatchObject({
				status: "blocked",
				reason: "UNRESOLVED_INTENT",
				intentId: id,
			});
		}

		for (const waiting of ["its admission's answer", "its command to be saved"] as const) {
			for (const recovered of [false, true]) {
				test(`a submission waiting for ${waiting} while another loses its fence${recovered ? " and a third call recovers it" : ""} is undone, not sent`, async () => {
					const made = slowStore();
					const { inner, hook } = made;
					const gate = deferred<undefined>();
					const calls: string[] = [];
					let hold = false;
					const { runner, client, id, lose } = await aboutToFault(made, {
						retryCommands: {
							save: async () => {
								calls.push("save");
								if (hold) await gate.promise;
							},
							load: () => undefined,
							delete: () => void calls.push("delete"),
						},
					});
					calls.length = 0;
					hold = waiting === "its command to be saved";
					if (!hold) hook.after = () => gate.promise;
					const submitted = runner.submit(scope, other);
					await until(async () => (await inner.entries()).length === 2);
					if (hold) await until(() => calls.length === 1);
					await lose();
					if (recovered) await recover(runner, id);
					gate.resolve(undefined);
					expect(await submitted).toEqual(faultBlocked);
					expect(client.sent).toHaveLength(1);
					expect((await inner.entries()).map(([stored]) => stored)).toEqual(recovered ? [id] : []);
					expect(calls).toEqual(hold ? ["save", "delete"] : []);
					const [left, ...more] = await runner.unresolved(scope, project);
					expect(more).toEqual([]);
					expect(left).toMatchObject({ intentId: id, status: "unknown" });
					expect(left?.storageFault).toBe(recovered ? undefined : true);
					if (!recovered) return;
					// A call that starts after the recovery is sent.
					hold = false;
					expect(await runner.submit(scope, other)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(2);
				});
			}
		}

		for (const waiting of [
			"its record",
			"permissions",
			"its claim",
			"its claim's answer",
		] as const) {
			for (const recovered of [false, true]) {
				test(`a retry waiting for ${waiting} while another call loses its fence${recovered ? " and a third one recovers it" : ""} is not sent`, async () => {
					const made = slowStore();
					const { inner, hook } = made;
					const { runner, client, clock, registry, id, lose } = await aboutToFault(made);
					const page = setup({
						store: inner,
						clock,
						retryWindow: window,
						answers: [httpError(0, "TIMEOUT")],
					});
					const left = intentOf(await page.runner.submit(scope, other));
					const [gate, reached] = [deferred<undefined>(), deferred<undefined>()];
					const pass = () => {
						reached.resolve(undefined);
						return gate.promise.then(() => undefined);
					};
					if (waiting === "its record") hook.read = pass;
					if (waiting === "its claim") hook.before = pass;
					if (waiting === "its claim's answer") hook.after = pass;
					if (waiting === "permissions") {
						const { permissions } = client;
						client.permissions = async (input) => {
							await pass();
							return permissions(input);
						};
					}
					const retried = runner.retry(scope, project, left, { command: other });
					await reached.promise;
					await lose();
					if (recovered) await recover(runner, id);
					gate.resolve(undefined);
					expect(await retried).toEqual(faultBlocked);
					expect(client.sent).toHaveLength(1);
					expect(await registry.get(left)).toMatchObject({
						status: "unknown",
						attempts: waiting === "its claim's answer" ? 2 : 1,
					});
					const listed = await runner.unresolved(scope, project);
					expect(listed).toHaveLength(2);
					expect(listed.find((intent) => intent.intentId === left)?.status).toBe("unknown");
					expect(listed.find((intent) => intent.intentId === id)?.storageFault).toBe(
						recovered ? undefined : true,
					);
					if (!recovered) return;
					// A call that starts after the recovery is sent.
					expect(await runner.retry(scope, project, left, { command: other })).toMatchObject({
						status: "applied",
					});
					expect(client.sent).toHaveLength(2);
				});
			}
		}

		/**
		 * `grant` was sent (`sentKey`) and its record is gone. `replace()` submits it again: that one is
		 * admitted and waits at `gate`, for the answer to its admission or for its command to be saved.
		 */
		async function sentThenGone(
			extra: Setup["extra"] = {},
			hooked = true,
			saving = true,
			next: WireMutationResult[] = [],
		) {
			const made = slowStore();
			const { inner, store, hook, writes } = made;
			const answer = deferred<WireMutationResult>();
			const gate = deferred<undefined>();
			const calls: string[] = [];
			let hold = false;
			const retryCommands: SharingMutationRunnerOptions["retryCommands"] = {
				save: async () => {
					calls.push("save");
					if (hold) await gate.promise;
				},
				load: () => undefined,
				delete: () => void calls.push("delete"),
			};
			const withCommands: Setup["extra"] = {
				...(saving ? { retryCommands } : {}),
				...extra,
			};
			const base = setup({
				store,
				retryWindow: window,
				answers: [answer.promise, ...next],
				extra: withCommands,
			});
			const { client, clock, registry } = base;
			const runner = hooked
				? base.runner
				: createSharingMutationRunner({
						...withCommands,
						client,
						// An application's own registry, which passes on only what it knows.
						registry: {
							...registry,
							begin: (input) =>
								registry.begin(
									"projected" in input
										? { scope: input.scope, projected: input.projected }
										: { scope: input.scope, command: input.command },
								),
						},
					});
			const sent = runner.submit(scope, grant);
			await until(() => client.sent.length === 1);
			const [[id]] = (await inner.entries()) as [[string, string]];
			const sentKey = keyOf(client.sent[0]);
			await inner.update(id, () => null);
			clock.now += 1_000;
			const replace = async (waiting: "its admission's answer" | "its command to be saved") => {
				hold = waiting === "its command to be saved";
				if (!hold) hook.after = () => gate.promise;
				const submitted = runner.submit(scope, grant);
				await until(async () => (await inner.read(id)) !== null);
				if (hold) await until(() => calls.length === 2);
				return { submitted };
			};
			/** The sent one hears nothing. With `lost`, its fence cannot be preserved either. */
			const timeOut = async (lost: boolean) => {
				if (lost) hook.before = fail;
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await sent).toMatchObject({
					status: lost ? "storage_fault" : "unknown",
					intentId: id,
				});
			};
			const keyStored = async () => (await registry.get(id))?.idempotencyKey;
			/** The sent attempt is what blocks the command now, and nothing was sent since. */
			const expectSentFence = async (deletes = 0) => {
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: sentKey,
					status: "unknown",
					attempts: 1,
				});
				const listed = await runner.unresolved(scope, project);
				expect(listed).toMatchObject([{ intentId: id, status: "unknown", inFlight: false }]);
				expect(listed[0]).not.toHaveProperty("storageFault");
				expect(await runner.submit(scope, grant)).toMatchObject({
					status: "blocked",
					reason: "UNRESOLVED_INTENT",
					intentId: id,
				});
				expect(client.sent).toHaveLength(1);
				expect(calls.filter((call) => call === "delete")).toHaveLength(deletes);
			};
			return {
				runner,
				registry,
				client,
				inner,
				hook,
				writes,
				gate,
				answer,
				sent,
				id,
				sentKey,
				replace,
				timeOut,
				keyStored,
				expectSentFence,
				calls,
			};
		}

		for (const waiting of ["its admission's answer", "its command to be saved"] as const) {
			test(`a sent attempt recovered while its replacement waits for ${waiting} takes the place of the one that is undone`, async () => {
				const { runner, gate, writes, sentKey, id, ...made } = await sentThenGone();
				const { submitted } = await made.replace(waiting);
				await made.timeOut(true);
				// A third call recovers the fault. What it finds stored is the replacement, not sent yet.
				expect(await runner.submit(scope, grant)).toMatchObject({ ...inFlight, intentId: id });
				expect(await made.keyStored()).not.toBe(sentKey);
				const before = writes();
				gate.resolve(undefined);
				expect(await submitted).toEqual(faultBlocked);
				// Replaced in one write, so that no other tab ever finds nothing stored.
				expect(writes()).toBe(before + 1);
				await made.expectSentFence();
			});
		}

		for (const [waiting, hooked] of [
			["its admission's answer", true],
			["its command to be saved", true],
			["its admission's answer", false],
			["its command to be saved", false],
		] as const) {
			test(`a sent attempt that finds its replacement waiting for ${waiting} takes its place when that one is stopped${hooked ? "" : ", with a registry that calls no hook"}`, async () => {
				let active = true;
				const made = await sentThenGone({ isActive: () => active }, hooked);
				const { submitted } = await made.replace(waiting);
				await made.timeOut(false);
				const before = made.writes();
				active = false;
				made.gate.resolve(undefined);
				// Nothing is said about the record that stands there now: it is not this submission's.
				expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
				expect(made.writes()).toBe(before + 1);
				active = true;
				await made.expectSentFence();
			});
		}

		test("a sent attempt that finds its replacement being undone waits, and is restored", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { hook, gate, answer, sent, sentKey } = made;
			const { submitted } = await made.replace("its command to be saved");
			const [undoing, undo] = [deferred<undefined>(), deferred<undefined>()];
			hook.before = () => {
				undoing.resolve(undefined);
				return undo.promise;
			};
			active = false;
			gate.resolve(undefined);
			await undoing.promise;
			let ended = false;
			void sent.then(() => {
				ended = true;
			});
			answer.reject(httpError(0, "TIMEOUT"));
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(ended).toBe(false);
			expect(await made.keyStored()).not.toBe(sentKey);
			undo.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await sent).toMatchObject({ status: "unknown" });
			active = true;
			// The undo found nothing stored, but the restored attempt still needs the saved command.
			await made.expectSentFence();
		});

		test("a sent attempt that hears of its replacement only after that one was undone is restored", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { hook, gate, answer, sent, inner, id } = made;
			const { submitted } = await made.replace("its command to be saved");
			const [found, heard] = [deferred<undefined>(), deferred<undefined>()];
			hook.after = () => {
				found.resolve(undefined);
				return heard.promise;
			};
			answer.reject(httpError(0, "TIMEOUT"));
			await found.promise;
			active = false;
			gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await inner.read(id)).toBeNull();
			heard.resolve(undefined);
			expect(await sent).toMatchObject({ status: "unknown" });
			active = true;
			// The undo found nothing stored, so it deleted the saved command. A retry needs it again.
			await made.expectSentFence(1);
		});

		test("a replacement a peer deleted before its undo leaves the sent attempt restored", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { submitted } = await made.replace("its admission's answer");
			await made.timeOut(false);
			await made.inner.update(made.id, () => null);
			active = false;
			made.gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			active = true;
			await made.expectSentFence();
		});

		test("a sent attempt outlives two replacements that are both undone, the second after a peer deleted the first", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { hook, inner, id, gate, sentKey } = made;
			const first = await made.replace("its admission's answer");
			const firstKey = await made.keyStored();
			await made.timeOut(false);
			await inner.update(id, () => null);
			// The store confirms the second one only after the first one was undone.
			const second = deferred<undefined>();
			hook.after = () => second.promise;
			const submitted = made.runner.submit(scope, grant);
			await until(async () => (await inner.read(id)) !== null);
			const secondKey = await made.keyStored();
			expect(new Set([sentKey, firstKey, secondKey]).size).toBe(3);
			active = false;
			gate.resolve(undefined);
			expect(await first.submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await made.keyStored()).toBe(secondKey);
			second.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			active = true;
			await made.expectSentFence();
		});

		/** `sentThenGone`, whose replacement was stopped, with its command `saved` or not, and not undone. */
		async function undoFailed(extra: Setup["extra"] = {}, saved = false, hooked = true) {
			const state = { active: true };
			const made = await sentThenGone({ isActive: () => state.active, ...extra }, hooked);
			const { submitted } = await made.replace(
				saved ? "its command to be saved" : "its admission's answer",
			);
			made.hook.after = undefined;
			state.active = false;
			made.hook.before = fail;
			made.gate.resolve(undefined);
			expect(await submitted).toMatchObject({ status: "blocked", reason: "SCOPE_CHANGED" });
			state.active = true;
			return { ...made, replacedBy: (await made.keyStored()) as string };
		}

		for (const heard of ["before", "after"] as const) {
			test(`a sent attempt whose replacement a recovery is undoing hears of it ${heard} that ended, and is restored`, async () => {
				const made = await undoFailed();
				const { runner, hook, inner, id, answer, sent, replacedBy } = made;
				// The sent attempt reads the replacement, and hears of it later.
				const [found, hear] = [deferred<undefined>(), deferred<undefined>()];
				hook.after = () => {
					found.resolve(undefined);
					return hear.promise;
				};
				answer.reject(httpError(0, "TIMEOUT"));
				await found.promise;
				// Another call recovers the undo: the record is deleted, but the store has not answered yet.
				const [deleted, undone] = [deferred<undefined>(), deferred<undefined>()];
				hook.after = () => {
					deleted.resolve(undefined);
					return undone.promise;
				};
				expect(await made.keyStored()).toBe(replacedBy);
				const recovering = runner.reconcile(scope, project, id);
				await deleted.promise;
				expect(await inner.read(id)).toBeNull();
				let ended = false;
				void sent.then(() => {
					ended = true;
				});
				if (heard === "before") {
					hear.resolve(undefined);
					await new Promise((resolve) => setTimeout(resolve, 5));
					// Nothing is stored now, so the attempt cannot be reported as recorded.
					expect(ended).toBe(false);
				}
				undone.resolve(undefined);
				await recovering;
				hear.resolve(undefined);
				expect(await sent).toMatchObject({ status: "unknown", intentId: id });
				await made.expectSentFence();
			});
		}

		test("a replacement whose undo failed gives way before its intent is abandoned", async () => {
			const asked: string[] = [];
			const made = await undoFailed({
				resolveOutcome: ({ idempotencyKey }) => {
					asked.push(idempotencyKey);
					return "unknown";
				},
			});
			const { runner, registry, client, id, sentKey, replacedBy } = made;
			await made.timeOut(false);
			expect(await made.keyStored()).toBe(replacedBy);
			expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
			expect(await registry.get(id)).toMatchObject({
				idempotencyKey: sentKey,
				status: "abandoned",
			});
			await runner.reconcile(scope, project, id);
			expect(asked).toEqual([sentKey]);
			expect(client.sent).toHaveLength(1);
		});

		test("an unsent submission whose undo failed is undone, not abandoned", async () => {
			const { inner, store, hook } = slowStore();
			let active = true;
			const { runner, client } = setup({ store, extra: { isActive: () => active } });
			hook.after = () => {
				active = false;
				hook.before = fail;
			};
			const outcome = await runner.submit(scope, grant);
			active = true;
			expect(await inner.entries()).toHaveLength(1);
			expect(await runner.abandon(scope, project, intentOf(outcome))).toEqual({
				status: "blocked",
				reason: "NOT_FOUND",
			});
			expect(await inner.entries()).toEqual([]);
			expect(client.sent).toHaveLength(0);
		});

		for (const atomic of [true, false]) {
			test(`a sent attempt that takes the place of its replacement${atomic ? "" : ", which a peer deleted,"} is retried without a command store`, async () => {
				let active = true;
				const made = await sentThenGone({ isActive: () => active }, true, false);
				const { runner, client, inner, id, sentKey } = made;
				const { submitted } = await made.replace("its admission's answer");
				await made.timeOut(false);
				if (!atomic) await inner.update(id, () => null);
				active = false;
				made.gate.resolve(undefined);
				expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
				active = true;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					status: "applied",
					intentId: id,
				});
				expect(client.sent.map(keyOf)).toEqual([sentKey, sentKey]);
				expect(await inner.entries()).toEqual([]);
			});
		}

		test("two unsent submissions with one key each stand for their own sent attempt", async () => {
			const { inner, store, hook } = slowStore();
			const other = { ...grant, role: "editor" } as const;
			const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
			let active = true;
			const keys = ["sent-1", "sent-2", "one-key", "one-key"];
			const { runner, client, registry } = setup({
				store,
				answers: answers.map(({ promise }) => promise),
				newKey: () => keys.shift() as string,
				extra: { isActive: () => active },
			});
			const commands = [grant, other];
			const [sent, ids]: [Promise<SharingMutationOutcome>[], string[]] = [[], []];
			for (const [index, command] of commands.entries()) {
				sent.push(runner.submit(scope, command));
				await until(() => client.sent.length === index + 1);
				const added = (await inner.entries()).find(([id]) => !ids.includes(id));
				ids.push((added as readonly [string, string])[0]);
			}
			for (const id of ids) await inner.update(id, () => null);
			const gate = deferred<undefined>();
			const replaced: Promise<SharingMutationOutcome>[] = [];
			for (const [index, command] of commands.entries()) {
				hook.after = () => gate.promise;
				replaced.push(runner.submit(scope, command));
				await until(async () => (await inner.entries()).length === index + 1);
			}
			for (const { reject } of answers) reject(httpError(0, "TIMEOUT"));
			for (const outcome of sent) expect(await outcome).toMatchObject({ status: "unknown" });
			active = false;
			gate.resolve(undefined);
			for (const outcome of replaced)
				expect(await outcome).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			for (const [index, id] of ids.entries())
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: `sent-${index + 1}`,
					status: "unknown",
				});
		});

		test("a sent attempt that finds a replacement whose undo failed takes its place on recovery", async () => {
			const made = await undoFailed();
			await made.timeOut(false);
			expect(await made.keyStored()).toBe(made.replacedBy);
			// The next call recovers the undo first.
			await made.runner.submit(scope, grant);
			await made.expectSentFence();
		});

		/** `undoFailed` once the sent attempt relies on the replacement, with every resolver question. */
		async function pairedUndo(resolution: OutcomeResolution, saved: boolean) {
			const asked: { readonly idempotencyKey: string; readonly sentAt: number }[] = [];
			const made = await undoFailed(
				{
					resolveOutcome: ({ idempotencyKey, sentAt }) => {
						asked.push({ idempotencyKey, sentAt });
						return resolution;
					},
				},
				saved,
			);
			await made.timeOut(false);
			const deletes = () => made.calls.filter((call) => call === "delete").length;
			return { ...made, asked: () => asked.map(({ idempotencyKey }) => idempotencyKey), deletes };
		}

		for (const saved of [false, true]) {
			for (const resolution of ["applied", "not_applied"] as const) {
				test(`a sent attempt is what is listed and resolved as "${resolution}" while its unchanged replacement, ${saved ? "saved" : "never saved"}, is stored`, async () => {
					const made = await pairedUndo(resolution, saved);
					const { runner, registry, client, hook, inner, id, sentKey, replacedBy } = made;
					const replacement = await registry.get(id);
					expect(replacement).toMatchObject({ idempotencyKey: replacedBy, status: "pending" });
					const listed = await runner.unresolved(scope, project);
					expect(listed).toMatchObject([
						{ intentId: id, status: "unknown", inFlight: false, storageFault: true },
					]);
					expect(listed[0]?.sentAt).toBeLessThan(replacement?.sentAt as number);
					// The recovery fails again. The answer is about the attempt that was sent.
					hook.before = fail;
					const outcome = await runner.reconcile(scope, project, id);
					expect(outcome).toMatchObject({ status: resolution, intentId: id });
					expect(outcome).not.toHaveProperty("recordRetained");
					expect(made.asked()).toEqual([sentKey]);
					// The replacement went with it, and the saved command was deleted once.
					expect(await inner.read(id)).toBeNull();
					expect(await runner.unresolved(scope, project)).toEqual([]);
					expect(made.deletes()).toBe(1);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(2);
				});
			}
		}

		test("a sent attempt stays listed when a recovery ends while the listing runs", async () => {
			const made = await pairedUndo("unknown", false);
			const { runner, id, sentKey } = made;
			const { subtle } = crypto;
			const digest = subtle.digest.bind(subtle);
			const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
			let digests = 0;
			const spy = spyOn(subtle, "digest").mockImplementation((async (
				...input: Parameters<typeof digest>
			) => {
				digests += 1;
				// The second one of the listing, after it has read the replacement.
				if (digests === 2) {
					reached.resolve(undefined);
					await gate.promise;
				}
				return digest(...input);
			}) as typeof digest);
			try {
				const listing = runner.unresolved(scope, project);
				await reached.promise;
				await runner.reconcile(scope, project, id);
				expect(await made.keyStored()).toBe(sentKey);
				gate.resolve(undefined);
				expect(await listing).toMatchObject([{ intentId: id, status: "unknown" }]);
			} finally {
				spy.mockRestore();
			}
		});

		test("a replacement that cannot be undone once its sent attempt is resolved is undone later", async () => {
			const made = await pairedUndo("applied", true);
			const { runner, client, hook, id, sentKey, replacedBy } = made;
			// The recovery fails, the settlement finds the replacement, and undoing that one fails.
			hook.before = () => {
				hook.before = () => {
					hook.before = fail;
				};
				return fail();
			};
			expect(await runner.reconcile(scope, project, id)).toMatchObject({
				status: "applied",
				recordRetained: true,
			});
			expect(made.asked()).toEqual([sentKey]);
			expect(await made.keyStored()).toBe(replacedBy);
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			expect(client.sent).toHaveLength(2);
			expect(await made.inner.entries()).toEqual([]);
		});

		test("a replacement a peer changed is resolved by itself, and its sent attempt is restored with its saved command", async () => {
			const made = await pairedUndo("not_applied", true);
			const { runner, registry, hook, id, replacedBy } = made;
			await registry.transition(id, replacedBy, (current) => ({ ...current, attempts: 2 }));
			const listed = await runner.unresolved(scope, project);
			expect(listed).toMatchObject([{ intentId: id, status: "pending", attempts: 2 }]);
			expect(listed[0]).not.toHaveProperty("storageFault");
			hook.before = fail;
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
			expect(made.asked()).toEqual([replacedBy]);
			expect(await made.inner.read(id)).toBeNull();
			expect(await runner.unresolved(scope, project)).toMatchObject([{ storageFault: true }]);
			expect(made.deletes()).toBe(0);
			// The next call restores the sent attempt first.
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			await made.expectSentFence();
		});

		for (const failing of ["its undo", "its admission"] as const) {
			test(`a replacement that a sent attempt relies on leaves that one faulted when ${failing} fails`, async () => {
				let active = true;
				const made = await sentThenGone({ isActive: () => active });
				const { runner, client, hook, gate, inner, id } = made;
				if (failing === "its admission") {
					hook.after = async () => {
						await gate.promise;
						fail();
					};
				}
				const { submitted } =
					failing === "its undo"
						? await made.replace("its admission's answer")
						: { submitted: runner.submit(scope, grant) };
				await until(async () => (await inner.read(id)) !== null);
				await made.timeOut(false);
				if (failing === "its undo") {
					active = false;
					hook.before = fail;
				}
				gate.resolve(undefined);
				expect(await submitted).toMatchObject(
					failing === "its undo" ? { reason: "SCOPE_CHANGED" } : { status: "unavailable" },
				);
				active = true;
				// The replacement disappears after all. Without the fault, the command would be sent again.
				await inner.update(id, () => null);
				expect(client.sent).toHaveLength(1);
				await runner.submit(scope, grant);
				await made.expectSentFence();
			});
		}

		/** Holds the store's next `before`, `after` or `retried` at `gate`, and tells when it got there. */
		function holdNext(
			hook: ReturnType<typeof slowStore>["hook"],
			at: "before" | "after" | "retried",
		) {
			const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
			hook[at] = () => {
				reached.resolve(undefined);
				return gate.promise;
			};
			return { reached: reached.promise, gate };
		}

		for (const second of ["succeeds", "fails too"] as const) {
			test(`a sent attempt stays with its replacement's undo when one recovery fails and an overlapping one ${second}`, async () => {
				const made = await undoFailed();
				const { runner, hook, writes, sentKey, id, replacedBy } = made;
				await made.timeOut(false);
				const recover = () => runner.reconcile(scope, project, id);
				const first = holdNext(hook, "before");
				const recoveries = [recover()];
				await first.reached;
				const other = holdNext(hook, "before");
				recoveries.push(recover());
				await other.reached;
				const before = writes();
				first.gate.reject(new Error("store down"));
				await recoveries[0];
				expect(await made.keyStored()).toBe(replacedBy);
				if (second === "succeeds") {
					other.gate.resolve(undefined);
					await recoveries[1];
					// Replaced in one write: nothing ever stood for the sent attempt but its own record.
					expect(writes()).toBe(before + 1);
					expect(await made.keyStored()).toBe(sentKey);
				} else {
					other.gate.reject(new Error("store down"));
					await recoveries[1];
					expect([writes(), await made.keyStored()]).toEqual([before, replacedBy]);
					// The next call recovers the undo first.
					await runner.submit(scope, grant);
				}
				await made.expectSentFence();
			});
		}

		for (const relied of [true, false]) {
			test(`a submission whose undo fails again is not abandoned${relied ? ", nor hides the sent attempt that relies on it" : ""}`, async () => {
				const made = await undoFailed();
				const { runner, registry, hook, id, sentKey, replacedBy } = made;
				if (relied) await made.timeOut(false);
				hook.before = fail;
				expect(await runner.abandon(scope, project, id)).toEqual(faultBlocked);
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: replacedBy,
					status: "pending",
				});
				// The store answers again.
				expect(await runner.abandon(scope, project, id)).toMatchObject(
					relied ? { status: "abandoned" } : { status: "blocked", reason: "NOT_FOUND" },
				);
				expect(await made.keyStored()).toBe(relied ? sentKey : undefined);
			});
		}

		test("storage down, an undo that failed is resolved as the sent attempt that relies on it", async () => {
			const asked: string[] = [];
			const made = await undoFailed({
				resolveOutcome: ({ idempotencyKey }) => {
					asked.push(idempotencyKey);
					return "not_applied";
				},
			});
			const { runner, hook, inner, id, sentKey } = made;
			await made.timeOut(false);
			hook.before = () => {
				hook.before = fail;
				return fail();
			};
			hook.read = fail;
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
			expect(asked).toEqual([sentKey]);
			// Only the submission that was never sent is left, and the next call undoes it.
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			expect(await inner.entries()).toEqual([]);
		});

		test("a recovery that overlaps the one a sent attempt waits for keeps the saved command too", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { runner, hook, gate, answer, sent, id } = made;
			const { submitted } = await made.replace("its command to be saved");
			active = false;
			hook.before = fail;
			gate.resolve(undefined);
			expect(await submitted).toMatchObject({ status: "blocked", reason: "SCOPE_CHANGED" });
			active = true;
			const first = holdNext(hook, "before");
			const recovering = runner.reconcile(scope, project, id);
			await first.reached;
			// It finds the replacement, and waits for the undo that runs now.
			answer.reject(httpError(0, "TIMEOUT"));
			await new Promise((resolve) => setTimeout(resolve, 5));
			// Another one starts only after that, ends first and finds nothing left.
			await runner.reconcile(scope, project, id);
			first.gate.resolve(undefined);
			await recovering;
			expect(await sent).toMatchObject({ status: "unknown", intentId: id });
			await made.expectSentFence();
		});

		test("a sent attempt restored after a later submission was undone is retried without a command store", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active }, true, false);
			const { runner, client, hook, inner, id, sentKey } = made;
			const { submitted } = await made.replace("its admission's answer");
			await made.timeOut(false);
			const undo = holdNext(hook, "before");
			active = false;
			made.gate.resolve(undefined);
			await undo.reached;
			await inner.update(id, () => null);
			active = true;
			const admission = holdNext(hook, "after");
			const later = runner.submit(scope, grant);
			await admission.reached;
			active = false;
			admission.gate.resolve(undefined);
			expect(await later).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await inner.entries()).toEqual([]);
			undo.gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			active = true;
			expect(await made.keyStored()).toBe(sentKey);
			expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
			expect(client.sent.map(keyOf)).toEqual([sentKey, sentKey]);
		});

		test("an undo answered after its sent attempt was released does not hold that one for a later submission", async () => {
			let active = true;
			const made = await sentThenGone({
				isActive: () => active,
				acknowledgeDuplicateRisk: () => true,
			});
			const { runner, registry, hook, inner, id, sentKey, calls } = made;
			const deletes = () => calls.filter((call) => call === "delete").length;
			const { submitted } = await made.replace("its admission's answer");
			await made.timeOut(false);
			const undo = holdNext(hook, "after");
			active = false;
			made.gate.resolve(undefined);
			await undo.reached;
			active = true;
			expect(await made.keyStored()).toBe(sentKey);
			await registry.transition(id, sentKey, (current) => ({ ...current, status: "abandoned" }));
			expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
			expect(deletes()).toBe(1);
			// The later one is sent, and settled in storage before either store answer arrives.
			let settling: ReturnType<typeof holdNext> | undefined;
			hook.after = () => {
				settling = holdNext(hook, "after");
			};
			const later = runner.submit(scope, grant);
			await until(() => settling !== undefined);
			await settling?.reached;
			undo.gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			settling?.gate.resolve(undefined);
			expect(await later).toMatchObject({ status: "applied" });
			expect(await inner.entries()).toEqual([]);
			expect(deletes()).toBe(2);
		});

		test("a sent attempt that cannot be restored keeps its command, saved and in the page", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { runner, client, hook, inner, id, sentKey } = made;
			const { submitted } = await made.replace("its command to be saved");
			await made.timeOut(false);
			await inner.update(id, () => null);
			active = false;
			// The undo is answered, and the preservation after it is not.
			hook.before = () => {
				hook.before = fail;
			};
			made.gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await inner.entries()).toEqual([]);
			active = true;
			// The next call restores it first.
			await runner.submit(scope, grant);
			await made.expectSentFence();
			// The store of this test loads nothing: the command is the one held here.
			expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
			expect(client.sent.map(keyOf)).toEqual([sentKey, sentKey]);
		});

		for (const method of ["submit", "reconcile", "abandon"] as const) {
			test(`a sent attempt stays faulted for a ${method} while it is restored after a peer deleted its replacement`, async () => {
				const made = await pairedUndo("unknown", true);
				const { runner, client, hook, inner, id, sentKey } = made;
				await inner.update(id, () => null);
				// The undo is answered at once, and the preservation after it waits.
				let restoring: ReturnType<typeof holdNext> | undefined;
				hook.before = () => {
					restoring = holdNext(hook, "before");
				};
				const recovering = runner.submit(scope, grant);
				await until(() => restoring !== undefined);
				await restoring?.reached;
				expect(await inner.read(id)).toBeNull();
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, storageFault: true },
				]);
				const call = (): Promise<SharingMutationOutcome> =>
					method === "submit" ? runner.submit(scope, grant) : runner[method](scope, project, id);
				hook.before = fail;
				expect(await call()).toMatchObject(
					method === "reconcile" ? { status: "unknown", code: "UNRESOLVED" } : faultBlocked,
				);
				expect(await call()).toMatchObject(
					{
						submit: { status: "blocked", reason: "UNRESOLVED_INTENT" },
						reconcile: { status: "unknown", code: "UNRESOLVED" },
						abandon: { status: "abandoned" },
					}[method],
				);
				expect(made.asked()).toEqual(method === "reconcile" ? [sentKey, sentKey] : []);
				restoring?.gate.resolve(undefined);
				expect(await recovering).toMatchObject({ status: "blocked" });
				expect(await made.keyStored()).toBe(sentKey);
				expect([client.sent.length, made.deletes()]).toEqual([1, 0]);
				if (method !== "abandon") await made.expectSentFence();
			});
		}

		test("a recovery that hears late that a peer deleted the replacement keeps the saved command", async () => {
			const made = await pairedUndo("unknown", true);
			const { runner, client, hook, inner, id, sentKey } = made;
			await inner.update(id, () => null);
			const late = holdNext(hook, "after");
			const recovering = runner.reconcile(scope, project, id);
			await late.reached;
			// An overlapping one restores the sent attempt meanwhile.
			await runner.submit(scope, grant);
			expect(await made.keyStored()).toBe(sentKey);
			late.gate.resolve(undefined);
			await recovering;
			await made.expectSentFence();
			expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
			expect(client.sent.map(keyOf)).toEqual([sentKey, sentKey]);
		});

		test("a recovery that hears late that a peer deleted the replacement keeps the saved command of an abandoned attempt", async () => {
			const made = await pairedUndo("unknown", true);
			const { runner, registry, hook, inner, id, sentKey } = made;
			await inner.update(id, () => null);
			const late = holdNext(hook, "after");
			const recovering = runner.abandon(scope, project, id);
			await late.reached;
			// An overlapping one restores and abandons the sent attempt, whose command leaves the page.
			expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
			late.gate.resolve(undefined);
			expect(await recovering).toMatchObject({ status: "abandoned" });
			expect(await registry.get(id)).toMatchObject({
				idempotencyKey: sentKey,
				status: "abandoned",
			});
			expect(made.deletes()).toBe(0);
		});

		test("an undo that fails late does not replace the one of a later submission with the same key", async () => {
			const { inner, store, hook } = slowStore();
			let active = true;
			const { runner, client, clock } = setup({
				store,
				newKey: () => "one-key",
				extra: { isActive: () => active },
			});
			const admit = async () => {
				const admission = holdNext(hook, "after");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				active = false;
				return { submitted, admission };
			};
			const first = await admit();
			const undo = holdNext(hook, "before");
			first.admission.gate.resolve(undefined);
			await undo.reached;
			const [[id]] = (await inner.entries()) as [[string, string]];
			await inner.update(id, () => null);
			clock.now += 1_000;
			active = true;
			const second = await admit();
			hook.before = fail;
			second.admission.gate.resolve(undefined);
			expect(await second.submitted).toMatchObject({ reason: "SCOPE_CHANGED" });
			undo.gate.reject(new Error("store down"));
			expect(await first.submitted).toMatchObject({ reason: "SCOPE_CHANGED" });
			active = true;
			// The later record is what is stored, and it is undone first.
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			expect(client.sent).toHaveLength(1);
			expect(await inner.entries()).toEqual([]);
		});

		test("an undo of a submission that fails late does not replace the one of a later retry", async () => {
			const { inner, store, hook } = slowStore();
			let active = true;
			const { runner, client, clock, registry } = setup({
				store,
				retryWindow: window,
				extra: { isActive: () => active },
			});
			hook.after = () => {
				active = false;
				hook.before = fail;
			};
			const id = intentOf(await runner.submit(scope, grant));
			active = true;
			// A recovery repeats the undo. A peer replaces the record before the store answers.
			const undo = holdNext(hook, "before");
			const recovering = runner.submit(scope, other);
			await undo.reached;
			await inner.update(id, () => null);
			await createIntentRegistry({
				store: inner,
				now: () => clock.now,
				newKey: () => "peer-key",
				retryWindow: window,
			}).begin({ scope, command: grant });
			// A retry of the peer's record recovers the undo too, claims that record and is stopped.
			hook.after = () => {
				hook.after = () => {
					active = false;
					hook.before = fail;
				};
			};
			expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject({
				status: "blocked",
				reason: "SCOPE_CHANGED",
			});
			const claimed = { idempotencyKey: "peer-key", attempts: 2 };
			expect(await registry.get(id)).toMatchObject({ ...claimed, status: "pending" });
			undo.gate.reject(new Error("store down"));
			await recovering;
			active = true;
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await registry.get(id)).toMatchObject({ ...claimed, status: "unknown" });
			expect(client.sent).toHaveLength(0);
		});

		test("the newer of two sent attempts takes the place of a replacement that stood for the older one", async () => {
			const { inner, store, hook } = slowStore();
			const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
			const { runner, client, registry } = setup({
				store,
				answers: answers.map(({ promise }) => promise),
			});
			const sent: Promise<SharingMutationOutcome>[] = [];
			let id = "";
			for (const count of [1, 2]) {
				sent.push(runner.submit(scope, grant));
				await until(() => client.sent.length === count);
				[[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
			}
			const admission = holdNext(hook, "after");
			const replaced = runner.submit(scope, grant);
			await admission.reached;
			// The older one finds the replacement. The newer one cannot ask the store.
			answers[0].reject(httpError(0, "TIMEOUT"));
			expect(await sent[0]).toMatchObject({ status: "unknown" });
			hook.before = fail;
			answers[1].reject(httpError(0, "TIMEOUT"));
			expect(await sent[1]).toMatchObject({ status: "storage_fault" });
			admission.gate.resolve(undefined);
			expect(await replaced).toEqual(faultBlocked);
			expect(await registry.get(id)).toMatchObject({
				idempotencyKey: keyOf(client.sent[1]),
				status: "unknown",
			});
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(client.sent).toHaveLength(2);
		});

		for (const recovery of ["fails", "succeeds"] as const) {
			test(`a sent attempt is faulted again once a peer's change of its replacement is resolved, when the recovery before that ${recovery}`, async () => {
				const made = await pairedUndo("not_applied", true);
				const { runner, registry, client, hook, inner, id, sentKey, replacedBy } = made;
				await registry.transition(id, replacedBy, (current) => ({ ...current, attempts: 2 }));
				if (recovery === "succeeds") {
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					// The peer's record is the fence now, so no other intent is held up.
					expect(await runner.submit(scope, other)).toMatchObject({ status: "applied" });
					expect((await runner.unresolved(scope, project))[0]).not.toHaveProperty("storageFault");
				} else hook.before = fail;
				const [sent, deleted] = [client.sent.length, made.deletes()];
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(made.asked()).toEqual([replacedBy]);
				expect(await inner.read(id)).toBeNull();
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, storageFault: true },
				]);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await made.keyStored()).toBe(sentKey);
				expect([client.sent.length, made.deletes()]).toEqual([sent, deleted]);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(keyOf(client.sent.at(-1))).toBe(sentKey);
				expect(made.deletes()).toBe(deleted + 1);
				expect(await inner.entries()).toEqual([]);
			});
		}

		for (const saved of [true, false]) {
			test(`a replacement that disappeared, ${saved ? "saved" : "never saved"}, leaves no fault once its sent attempt is resolved`, async () => {
				const made = await pairedUndo("not_applied", saved);
				const { runner, client, hook, inner, id, sentKey } = made;
				await inner.update(id, () => null);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(made.asked()).toEqual([sentKey]);
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(made.deletes()).toBe(1);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});
		}

		test("a release of a replacement a peer abandoned keeps the saved command of its sent attempt", async () => {
			const made = await undoFailed({ acknowledgeDuplicateRisk: () => true }, true);
			const { runner, registry, inner, id, replacedBy } = made;
			await made.timeOut(false);
			await registry.transition(id, replacedBy, (current) => ({ ...current, status: "abandoned" }));
			expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
			expect(await inner.entries()).toEqual([]);
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: id, storageFault: true },
			]);
			await runner.submit(scope, grant);
			await made.expectSentFence();
		});

		test("an undone submission keeps the saved command of a sent attempt held with an earlier undo", async () => {
			let active = true;
			const calls: string[] = [];
			const [saving, saved] = [deferred<undefined>(), deferred<undefined>()];
			const made = await sentThenGone({
				isActive: () => active,
				retryCommands: {
					save: async () => {
						calls.push("save");
						if (calls.length === 1) return;
						saving.resolve(undefined);
						await saved.promise;
					},
					load: () => undefined,
					delete: () => void calls.push("delete"),
				},
			});
			const { runner, hook, inner, gate, id } = made;
			const first = await made.replace("its admission's answer");
			await made.timeOut(false);
			await inner.update(id, () => null);
			const submitted = runner.submit(scope, grant);
			await saving.promise;
			// The undo of the first one fails, which leaves the sent attempt with it.
			active = false;
			hook.before = fail;
			gate.resolve(undefined);
			expect(await first.submitted).toMatchObject({ reason: "SCOPE_CHANGED" });
			saved.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await inner.entries()).toEqual([]);
			active = true;
			await runner.submit(scope, grant);
			await made.expectSentFence();
			expect(calls).toEqual(["save", "save"]);
		});

		test("a sent attempt is listed when a recovery ends while the store lists its replacement", async () => {
			const made = await pairedUndo("unknown", false);
			const { runner, hook, id, sentKey, replacedBy } = made;
			const { sentAt } = JSON.parse((await made.inner.read(id)) as string) as { sentAt: number };
			const [read, hear] = [deferred<undefined>(), deferred<undefined>()];
			hook.listed = () => {
				read.resolve(undefined);
				return hear.promise;
			};
			const listing = runner.unresolved(scope, project);
			await read.promise;
			expect(await made.keyStored()).toBe(replacedBy);
			await runner.submit(scope, grant);
			expect(await made.keyStored()).toBe(sentKey);
			hear.resolve(undefined);
			const listed = await listing;
			expect(listed).toMatchObject([{ intentId: id, status: "unknown" }]);
			expect(listed[0]?.sentAt).toBeLessThan(sentAt);
		});

		test("a sent attempt is listed when a recovery restores it while the store lists nothing", async () => {
			const made = await pairedUndo("unknown", false);
			const { runner, hook, inner, id } = made;
			await inner.update(id, () => null);
			const [read, hear] = [deferred<undefined>(), deferred<undefined>()];
			hook.listed = () => {
				read.resolve(undefined);
				return hear.promise;
			};
			const listing = runner.unresolved(scope, project);
			await read.promise;
			await runner.submit(scope, grant);
			hear.resolve(undefined);
			expect(await listing).toMatchObject([{ intentId: id, status: "unknown" }]);
		});

		for (const found of ["its replacement", "nothing"] as const) {
			test(`the resolver is asked about the sent attempt when a recovery ends while the store reads ${found}`, async () => {
				const made = await pairedUndo("not_applied", false);
				const { runner, hook, inner, id, sentKey } = made;
				if (found === "nothing") await inner.update(id, () => null);
				const [read, hear] = [deferred<undefined>(), deferred<undefined>()];
				hook.before = fail;
				hook.found = () => {
					read.resolve(undefined);
					return hear.promise;
				};
				const reconciling = runner.reconcile(scope, project, id);
				await read.promise;
				await runner.submit(scope, grant);
				expect(await made.keyStored()).toBe(sentKey);
				hear.resolve(undefined);
				expect(await reconciling).toMatchObject({ status: "not_applied", intentId: id });
				expect(made.asked()).toEqual([sentKey]);
				expect(await inner.entries()).toEqual([]);
				expect(await runner.unresolved(scope, project)).toEqual([]);
			});
		}

		for (const store of ["answers", "fails"] as const) {
			test(`a restoration still waiting when its attempt is resolved does not bring it back once the store ${store}`, async () => {
				const made = await sentThenGone({ resolveOutcome: () => "not_applied" });
				const { runner, client, hook, inner, id } = made;
				await made.timeOut(true);
				const restoring = holdNext(hook, "before");
				const waiting = runner.submit(scope, grant);
				await restoring.reached;
				// An overlapping call restores the attempt, and settles it.
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				if (store === "answers") restoring.gate.resolve(undefined);
				else restoring.gate.reject(new Error("store down"));
				// The waiting submission is a new one, and nothing stands in its way.
				expect(await waiting).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
				expect(await inner.entries()).toEqual([]);
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			});
		}

		for (const [state, record] of [
			["disappeared", "gone"],
			["cannot be read", "unreadable"],
		] as const) {
			for (const relied of [true, false]) {
				test(`an abandonment reports the fault, to its own scope only, while an undo is unfinished and its record ${state}${relied ? ", with a sent attempt that relies on it" : ""}`, async () => {
					const made = await undoFailed();
					const { runner, hook, inner, id, sentKey } = made;
					if (relied) await made.timeOut(false);
					if (record === "gone") await inner.update(id, () => null);
					const abandon = (from = scope, resource: { type: string; id: string } = project) => {
						hook.before = fail;
						if (record === "unreadable") hook.read = fail;
						return runner.abandon(from, resource, id);
					};
					expect(await abandon()).toEqual(faultBlocked);
					for (const [from, resource] of [
						[{ ...scope, tenant: "tenant_b" }, project],
						[{ ...scope, actor: "user:other" }, project],
						[scope, { type: "project", id: "project_2" }],
					] as const)
						expect(await abandon(from, resource)).toMatchObject(
							record === "gone"
								? { status: "blocked", reason: "NOT_FOUND" }
								: { status: "unavailable" },
						);
					hook.before = undefined;
					hook.read = undefined;
					expect(await runner.abandon(scope, project, id)).toMatchObject(
						relied ? { status: "abandoned" } : { reason: "NOT_FOUND" },
					);
					expect(await made.keyStored()).toBe(relied ? sentKey : undefined);
				});
			}
		}

		for (const ending of ["answers", "fails"] as const) {
			test(`a submission that finds an existing record is in flight until a registry that passes the hook on ${ending}`, async () => {
				const { store, hook } = slowStore();
				const { registry, client, clock } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT")],
				});
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: { ...registry, begin: (input) => registry.begin(input) },
				});
				const id = intentOf(await runner.submit(scope, grant));
				const admission = holdNext(hook, "after");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				expect(await runner.retry(scope, project, id)).toMatchObject(inFlight);
				expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
				if (ending === "answers") admission.gate.resolve(undefined);
				else admission.gate.reject(new Error("store down"));
				expect(await submitted).toMatchObject(
					ending === "answers"
						? { status: "blocked", reason: "UNRESOLVED_INTENT" }
						: { status: "unavailable" },
				);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});
		}

		/**
		 * `undoFailed` with a saved replacement that a peer changed to `status`, after a recovery: the sent
		 * attempt relies on the peer's record now, and nothing is faulted.
		 */
		async function shadowedByPeer(
			status: "pending" | "abandoned" = "pending",
			extra: Setup["extra"] = {},
			hooked = true,
		) {
			const made = await undoFailed(
				{
					acknowledgeDuplicateRisk: () => true,
					resolveOutcome: () => "not_applied",
					...extra,
				},
				true,
				hooked,
			);
			const { runner, registry, id, replacedBy } = made;
			await made.timeOut(false);
			const changed = { attempts: 2, status };
			await registry.transition(id, replacedBy, (current) => ({ ...current, ...changed }));
			await runner.submit(scope, grant);
			expect(await registry.get(id)).toMatchObject({ idempotencyKey: replacedBy, ...changed });
			const listed = await runner.unresolved(scope, project);
			expect(listed).toMatchObject([{ intentId: id, status }]);
			expect(listed[0]).not.toHaveProperty("storageFault");
			return made;
		}

		for (const ending of ["release", "reconcile"] as const) {
			test(`a submission admitted while a ${ending} of the peer's record waits for its answer is not sent, also when the sent attempt is recovered by then`, async () => {
				const made = await shadowedByPeer(ending === "release" ? "abandoned" : "pending");
				const { runner, client, hook, inner, id, replacedBy } = made;
				// Admitted in storage only once the peer's record is gone.
				const admission = holdNext(hook, "before");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				const removal = holdNext(hook, "after");
				const ended = runner[ending](scope, project, id);
				await removal.reached;
				expect(await inner.read(id)).toBeNull();
				const confirmation = holdNext(hook, "after");
				admission.gate.resolve(undefined);
				await confirmation.reached;
				expect(await made.keyStored()).not.toBe(replacedBy);
				removal.gate.resolve(undefined);
				expect(await ended).toMatchObject({
					status: ending === "release" ? "released" : "not_applied",
				});
				// A third call recovers the sent attempt, which relies on the waiting submission then.
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				expect((await runner.unresolved(scope, project))[0]).not.toHaveProperty("storageFault");
				confirmation.gate.resolve(undefined);
				expect(await submitted).toEqual(faultBlocked);
				expect(client.sent).toHaveLength(1);
				await made.expectSentFence();
			});
		}

		for (const path of [
			"undone",
			"undone only later",
			"held with its failed undo",
			"never confirmed",
			"undone, with a registry that calls no hook",
		] as const) {
			test(`a sent attempt handed to another submission still relies on the record a peer brings back, when that submission is ${path}`, async () => {
				const hooked = path !== "undone, with a registry that calls no hook";
				const made = await shadowedByPeer("pending", {}, hooked);
				const { runner, client, hook, inner, id, replacedBy } = made;
				const peers = await inner.read(id);
				// Read while the peer's record is there, and admitted once it is gone.
				const admission = holdNext(hook, "before");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				await inner.update(id, () => null);
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toEqual(faultBlocked);
				const confirmation = holdNext(hook, "after");
				admission.gate.resolve(undefined);
				await confirmation.reached;
				if (path === "held with its failed undo") {
					// The recovery finds the submission, and hears of it only once its undo has failed.
					const found = holdNext(hook, "after");
					const recovering = runner.submit(scope, grant);
					await found.reached;
					hook.before = fail;
					confirmation.gate.resolve(undefined);
					expect(await submitted).toEqual(faultBlocked);
					found.gate.resolve(undefined);
					expect(await recovering).toMatchObject({ status: "blocked" });
					await inner.update(id, () => peers);
				} else {
					// A recovery hands the sent attempt to it: nothing is faulted then.
					expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
					expect((await runner.unresolved(scope, project))[0]).not.toHaveProperty("storageFault");
					await inner.update(id, () => peers);
					if (path === "undone only later") hook.before = fail;
					if (path === "never confirmed") confirmation.gate.reject(new Error("store down"));
					else confirmation.gate.resolve(undefined);
					expect(await submitted).toMatchObject(
						path === "never confirmed" ? { status: "unavailable" } : faultBlocked,
					);
				}
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await made.keyStored()).toBe(replacedBy);
				expect((await runner.unresolved(scope, project))[0]).not.toHaveProperty("storageFault");
				// Once the peer's record is resolved, the sent attempt needs a fence of its own.
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, storageFault: true },
				]);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(1);
				await made.expectSentFence();
			});
		}

		test("a release that finds the peer's record already deleted leaves the sent attempt faulted", async () => {
			let deleted = async () => {};
			const made = await shadowedByPeer("abandoned", {
				acknowledgeDuplicateRisk: async () => {
					await deleted();
					return true;
				},
			});
			const { runner, inner, id } = made;
			deleted = async () => void (await inner.update(id, () => null));
			expect(await runner.release(scope, project, id)).toEqual({
				status: "blocked",
				reason: "ACKNOWLEDGEMENT_REQUIRED",
			});
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: id, storageFault: true },
			]);
			await runner.submit(scope, grant);
			await made.expectSentFence();
		});

		for (const ending of ["released", "resolved", "applied", "refused"] as const) {
			test(`a sent attempt that hears of another record only after that one was ${ending} here is restored`, async () => {
				const own = ending === "applied" || ending === "refused";
				const made = await sentThenGone(
					{ acknowledgeDuplicateRisk: () => true, resolveOutcome: () => "not_applied" },
					true,
					true,
					ending === "refused" ? [{ ok: false, code: "FORBIDDEN" }] : [],
				);
				const { runner, registry, client, inner, hook, id, sentKey } = made;
				// Another submission here, about to be sent, or the record of a peer.
				const submitted = own
					? (await made.replace("its admission's answer")).submitted
					: undefined;
				if (!own) {
					const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
					await peer.begin({ scope, command: grant });
					if (ending === "released")
						await peer.transition(id, "peer-key", (current) => ({
							...current,
							status: "abandoned",
						}));
				}
				// What is in flight cannot be resolved, so that attempt is faulted and being recovered.
				if (ending === "resolved") await made.timeOut(true);
				const hearing = holdNext(hook, "after");
				const heard = ending === "resolved" ? runner.submit(scope, grant) : made.sent;
				made.answer.reject(httpError(0, "TIMEOUT"));
				await hearing.reached;
				made.gate.resolve(undefined);
				if (ending === "released")
					expect(await runner.release(scope, project, id)).toMatchObject({ status: ending });
				else if (ending === "resolved")
					expect(await runner.reconcile(scope, project, id)).toMatchObject({
						status: "not_applied",
					});
				else
					expect(await submitted).toMatchObject({
						status: ending === "refused" ? "not_applied" : ending,
					});
				expect(await inner.read(id)).toBeNull();
				hearing.gate.resolve(undefined);
				expect(await heard).toMatchObject(
					ending === "resolved"
						? { status: "blocked", reason: "UNRESOLVED_INTENT" }
						: { status: "unknown", concurrentAttempt: true },
				);
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: sentKey,
					status: "unknown",
				});
				const sent = client.sent.length;
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(sent);
			});
		}

		test("a sent attempt whose preservation failed once still relies on the peer's change of its replacement", async () => {
			const made = await pairedUndo("not_applied", true);
			const { runner, registry, hook, inner, id, replacedBy } = made;
			await registry.transition(id, replacedBy, (current) => ({ ...current, attempts: 2 }));
			// The undo is answered, and the preservation after it is not.
			hook.before = () => {
				hook.before = fail;
			};
			expect(await runner.submit(scope, grant)).toEqual(faultBlocked);
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect((await runner.unresolved(scope, project))[0]).not.toHaveProperty("storageFault");
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
			expect(made.asked()).toEqual([replacedBy]);
			expect(await inner.read(id)).toBeNull();
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: id, storageFault: true },
			]);
			await runner.submit(scope, grant);
			await made.expectSentFence();
		});

		for (const deleted of ["before", "while storage fails, before", "while"] as const) {
			test(`a submission restores the sent attempt when a peer deletes the record it relied on ${deleted} it is submitted`, async () => {
				const made = await shadowedByPeer();
				const { runner, client, hook, inner, id, sentKey } = made;
				if (deleted !== "while") {
					await inner.update(id, () => null);
					if (deleted !== "before") {
						// Not sent either while the attempt cannot be restored.
						hook.before = fail;
						expect(await runner.submit(scope, grant)).toEqual(faultBlocked);
						expect(await inner.read(id)).toBeNull();
					}
					expect(await runner.submit(scope, grant)).toMatchObject({
						status: "blocked",
						reason: "UNRESOLVED_INTENT",
						intentId: id,
						intentStatus: "unknown",
					});
				} else {
					const admission = holdNext(hook, "before");
					const submitted = runner.submit(scope, grant);
					await admission.reached;
					await inner.update(id, () => null);
					admission.gate.resolve(undefined);
					expect(await submitted).toEqual(faultBlocked);
				}
				await made.expectSentFence();
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual([sentKey, sentKey]);
			});
		}

		test("a sent attempt keeps the shorter retry window over a peer's record with its key", async () => {
			let active = true;
			const made = await sentThenGone({ isActive: () => active });
			const { registry, inner, id, sentKey } = made;
			const { submitted } = await made.replace("its admission's answer");
			await made.timeOut(false);
			await inner.update(id, () => null);
			const [sentAt, peerAt] = [
				Date.parse("2026-01-01T00:00:00Z"),
				Date.parse("2026-01-01T12:00:00Z"),
			];
			const peer = createIntentRegistry({
				store: inner,
				now: () => peerAt,
				newKey: () => sentKey,
				retryWindow: window,
			});
			await peer.begin({ scope, command: grant });
			await peer.transition(id, sentKey, (current) => ({ ...current, status: "unknown" }));
			active = false;
			made.gate.resolve(undefined);
			expect(await submitted).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
			expect(await registry.get(id)).toMatchObject({
				idempotencyKey: sentKey,
				status: "unknown",
				createdAt: sentAt,
				sentAt,
			});
		});

		for (const found of ["its replacement", "nothing"] as const) {
			test(`a sent attempt is abandoned when a recovery ends while the store reads ${found}`, async () => {
				const made = await pairedUndo("unknown", false);
				const { runner, registry, hook, inner, id, sentKey } = made;
				if (found === "nothing") await inner.update(id, () => null);
				const [read, hear] = [deferred<undefined>(), deferred<undefined>()];
				hook.before = fail;
				hook.found = () => {
					read.resolve(undefined);
					return hear.promise;
				};
				const abandoning = runner.abandon(scope, project, id);
				await read.promise;
				await runner.submit(scope, grant);
				expect(await made.keyStored()).toBe(sentKey);
				hear.resolve(undefined);
				expect(await abandoning).toMatchObject({ status: "abandoned", intentId: id });
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: sentKey,
					status: "abandoned",
				});
			});
		}

		test("a faulted attempt that a peer claimed again is over once the peer's claim is resolved", async () => {
			const made = await sentThenGone({ resolveOutcome: () => "not_applied" });
			const { runner, registry, hook, inner, id, sentKey, calls } = made;
			const sentAt = Date.parse("2026-01-01T00:00:00Z");
			await made.timeOut(true);
			// A peer has restored the record and retried it. The recovery here fails once more.
			const peer = createIntentRegistry({
				store: inner,
				now: () => sentAt,
				newKey: () => sentKey,
				retryWindow: window,
			});
			await peer.begin({ scope, command: grant });
			await registry.transition(id, sentKey, (current) => ({ ...current, attempts: 2 }));
			hook.before = fail;
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
			expect(await inner.entries()).toEqual([]);
			expect(await runner.unresolved(scope, project)).toEqual([]);
			expect(calls).toEqual(["save", "delete"]);
		});

		for (const failures of [1, 2]) {
			test(`the saved command of a resolved attempt is deleted once its unsaved replacement is undone, after ${failures} failed`, async () => {
				const made = await pairedUndo("applied", false);
				const { runner, client, hook, id, replacedBy, calls } = made;
				// The recovery fails, the settlement finds the replacement, and undoing that one fails.
				hook.before = () => {
					hook.before = () => {
						hook.before = fail;
					};
					return fail();
				};
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					recordRetained: true,
				});
				expect(await made.keyStored()).toBe(replacedBy);
				expect(calls).toEqual(["save"]);
				if (failures === 2) {
					hook.before = fail;
					expect(await runner.submit(scope, grant)).toEqual(faultBlocked);
					expect(calls).toEqual(["save"]);
				}
				// An unrelated call recovers it.
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
				expect(calls).toEqual(["save", "delete"]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(calls).toEqual(["save", "delete", "save", "delete"]);
				expect(client.sent).toHaveLength(2);
				expect(await made.inner.entries()).toEqual([]);
			});
		}

		for (const until of ["undone", "resolved, as a peer changed it"] as const) {
			test(`a sent attempt still relies on the peer's record a peer brings back after another submission, whose undo failed, is ${until}`, async () => {
				const made = await shadowedByPeer();
				const { runner, registry, hook, inner, id, replacedBy } = made;
				const peers = await inner.read(id);
				// The peer deletes its record just before another submission is admitted and stopped.
				const admission = holdNext(hook, "before");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				await inner.update(id, () => null);
				hook.before = fail;
				admission.gate.resolve(undefined);
				expect(await submitted).toEqual(faultBlocked);
				const unsentKey = (await made.keyStored()) as string;
				expect([made.sentKey, replacedBy]).not.toContain(unsentKey);
				if (until !== "undone") {
					await registry.transition(id, unsentKey, (current) => ({ ...current, attempts: 2 }));
					hook.before = fail;
					expect(await runner.reconcile(scope, project, id)).toMatchObject({
						status: "not_applied",
					});
					expect(await inner.read(id)).toBeNull();
				}
				await inner.update(id, () => peers);
				// Recovered: nothing is faulted, and the peer's record is the fence.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				const listed = await runner.unresolved(scope, project);
				expect(listed).toMatchObject([{ intentId: id, attempts: 2 }]);
				expect(listed[0]).not.toHaveProperty("storageFault");
				expect(await made.keyStored()).toBe(replacedBy);
				// Once that one is resolved, the attempt that was sent blocks the command again.
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(await inner.read(id)).toBeNull();
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, storageFault: true },
				]);
				await runner.submit(scope, grant);
				await made.expectSentFence();
			});
		}

		for (const first of ["succeeds", "fails"] as const) {
			test(`two overlapping recoveries, of which the first ${first}, delete the saved command of a resolved attempt once`, async () => {
				const made = await pairedUndo("applied", false);
				const { runner, hook, id, calls } = made;
				hook.before = () => {
					hook.before = () => {
						hook.before = fail;
					};
					return fail();
				};
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					recordRetained: true,
				});
				expect(calls).toEqual(["save"]);
				const recover = () => runner.reconcile(scope, project, id);
				const one = holdNext(hook, "before");
				const recoveries = [recover()];
				await one.reached;
				const two = holdNext(hook, "before");
				recoveries.push(recover());
				await two.reached;
				if (first === "succeeds") one.gate.resolve(undefined);
				else {
					one.gate.reject(new Error("store down"));
					await recoveries[0];
					expect(calls).toEqual(["save"]);
				}
				two.gate.resolve(undefined);
				await Promise.all(recoveries);
				await recover();
				expect(await made.inner.entries()).toEqual([]);
				expect(calls).toEqual(["save", "delete"]);
			});
		}

		for (const ending of [
			"released",
			"found deleted by a release",
			"resolved",
			"applied",
			"refused",
		] as const) {
			test(`a sent attempt that hears of another record only after that one was ${ending}, ${ending === "found deleted by a release" ? "by a peer" : "with the answer lost"}, is restored`, async () => {
				const own = ending === "applied" || ending === "refused";
				let acknowledged = async () => {};
				const made = await sentThenGone(
					{
						acknowledgeDuplicateRisk: async () => {
							await acknowledged();
							return true;
						},
						resolveOutcome: () => "not_applied",
					},
					true,
					true,
					ending === "refused" ? [{ ok: false, code: "FORBIDDEN" }] : [],
				);
				const { runner, registry, client, inner, hook, id, sentKey } = made;
				const submitted = own
					? (await made.replace("its admission's answer")).submitted
					: undefined;
				if (!own) {
					const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
					await peer.begin({ scope, command: grant });
					if (ending !== "resolved")
						await peer.transition(id, "peer-key", (current) => ({
							...current,
							status: "abandoned",
						}));
				}
				if (ending === "resolved") await made.timeOut(true);
				const hearing = holdNext(hook, "after");
				const heard = ending === "resolved" ? runner.submit(scope, grant) : made.sent;
				made.answer.reject(httpError(0, "TIMEOUT"));
				await hearing.reached;
				if (ending === "found deleted by a release")
					acknowledged = async () => void (await inner.update(id, () => null));
				else {
					const lose = () => {
						// The refused attempt finds no fence either, so that nothing is stored.
						if (ending === "refused") hook.before = fail;
						return fail();
					};
					// A reconcile recovers the fault first.
					hook.after =
						ending === "resolved"
							? () => {
									hook.after = lose;
								}
							: lose;
				}
				made.gate.resolve(undefined);
				const outcome = own
					? submitted
					: ending === "resolved"
						? runner.reconcile(scope, project, id)
						: runner.release(scope, project, id);
				expect(await outcome).toMatchObject(
					{
						released: { status: "unavailable" },
						"found deleted by a release": { reason: "ACKNOWLEDGEMENT_REQUIRED" },
						resolved: { status: "unknown", code: "UNRESOLVED" },
						applied: { status: "applied", recordRetained: true },
						refused: { status: "storage_fault" },
					}[ending],
				);
				expect(await inner.read(id)).toBeNull();
				hearing.gate.resolve(undefined);
				await heard;
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: sentKey,
					status: "unknown",
				});
				const sent = client.sent.length;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				expect(client.sent).toHaveLength(sent);
			});
		}

		test("a release while the abandoned attempt is still in flight is not undone by its timeout", async () => {
			const answer = deferred<WireMutationResult>();
			const { runner, client, registry, store } = setup({
				answers: [answer.promise],
				extra: { acknowledgeDuplicateRisk: () => true },
			});
			const sent = runner.submit(scope, grant);
			await until(() => client.sent.length === 1);
			const [[id]] = (await store.entries()) as [[string, string]];
			// Another tab stops waiting for it, and this one releases it.
			await registry.transition(id, keyOf(client.sent[0]), (current) => ({
				...current,
				status: "abandoned",
			}));
			expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
			answer.reject(httpError(0, "TIMEOUT"));
			expect(await sent).toMatchObject({ status: "unknown", intentId: id });
			expect(await store.entries()).toEqual([]);
			expect(await runner.unresolved(scope, project)).toEqual([]);
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			expect(client.sent).toHaveLength(2);
		});

		describe("one key for two admissions of one command", () => {
			/** A sent attempt whose fence is lost, and a replacement with the same key that waits. */
			async function sameKeyTwice(extra: Setup["extra"] = {}, later = 1_000, lost = true) {
				const { inner, store, hook } = slowStore();
				const answer = deferred<WireMutationResult>();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [answer.promise],
					extra,
				});
				const { runner, client, clock } = made;
				const sent = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const { sentAt } = (await made.registry.get(id)) as { sentAt: number };
				await inner.update(id, () => null);
				clock.now += later;
				const admission = holdNext(hook, "after");
				const replaced = runner.submit(scope, grant);
				await admission.reached;
				if (lost) hook.before = fail;
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await sent).toMatchObject({ status: lost ? "storage_fault" : "unknown" });
				return { ...made, inner, hook, id, sentAt, admission, replaced };
			}

			test("a sent attempt that takes the place of its replacement is retried without a command store", async () => {
				const made = await sameKeyTwice();
				const { runner, client, registry, id, sentAt } = made;
				made.admission.gate.resolve(undefined);
				expect(await made.replaced).toEqual(faultBlocked);
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
			});

			test("a sent attempt is resolved while its unchanged replacement is stored", async () => {
				const asked: number[] = [];
				const made = await sameKeyTwice({
					resolveOutcome: (query) => {
						asked.push(query.sentAt);
						return "not_applied";
					},
				});
				const { runner, client, hook, inner, id, sentAt } = made;
				hook.before = fail;
				made.admission.gate.resolve(undefined);
				expect(await made.replaced).toEqual(faultBlocked);
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ sentAt, storageFault: true },
				]);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(asked).toEqual([sentAt]);
				expect(await inner.entries()).toEqual([]);
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});

			for (const [ending, later] of [
				["retried", 1_000],
				["resolved", 1_000],
				["resolved with its undo unfinished", 1_000],
				["resolved with its undo unfinished", 0],
			] as const) {
				test(`the command of a sent attempt whose replacement ${later === 0 ? "of the same instant " : ""}was never saved is deleted once it is ${ending}`, async () => {
					const calls: string[] = [];
					const made = await sameKeyTwice(
						{
							resolveOutcome: () => "not_applied",
							retryCommands: {
								save: () => void calls.push("save"),
								load: () => undefined,
								delete: () => void calls.push("delete"),
							},
						},
						later,
					);
					const { runner, hook, inner, id } = made;
					const unfinished = ending === "resolved with its undo unfinished";
					if (unfinished) hook.before = fail;
					made.admission.gate.resolve(undefined);
					expect(await made.replaced).toEqual(faultBlocked);
					expect(calls).toEqual(["save"]);
					if (unfinished) hook.before = fail;
					expect(
						await (ending === "retried"
							? runner.retry(scope, project, id)
							: runner.reconcile(scope, project, id)),
					).toMatchObject({ status: ending === "retried" ? "applied" : "not_applied" });
					expect(await inner.entries()).toEqual([]);
					expect(calls).toEqual(["save", "delete"]);
				});
			}

			test("a third submission with the same key does not end the fence of the sent attempt", async () => {
				const { inner, store, hook } = slowStore();
				const answer = deferred<WireMutationResult>();
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [answer.promise],
				});
				const sent = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const { sentAt } = (await registry.get(id)) as { sentAt: number };
				const replace = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
					const admission = holdNext(hook, "after");
					const submitted = runner.submit(scope, grant);
					await admission.reached;
					return { submitted, admission };
				};
				const second = await replace();
				const third = await replace();
				hook.before = fail;
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await sent).toMatchObject({ status: "storage_fault" });
				// The undo of the second one finds the third one, which is not sent yet either.
				for (const { submitted, admission } of [second, third]) {
					admission.gate.resolve(undefined);
					expect(await submitted).toMatchObject(faultBlocked);
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt });
				}
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(1);
			});

			/**
			 * `grant` sent `count` times with one key, or those of `newKey`, each time `step` ms after the record before it
			 * disappeared.
			 */
			async function sentRepeatedly(
				count: number,
				answers: (WireMutationResult | Promise<WireMutationResult>)[],
				extra: Setup["extra"] = {},
				step = 1_000,
				newKey = () => "one-key",
			) {
				const { inner, store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					newKey,
					answers,
					extra,
				});
				const { runner, client, clock, registry } = made;
				const [sent, sentAt]: [Promise<SharingMutationOutcome>[], number[]] = [[], []];
				let id = "";
				const gone = async () => {
					await inner.update(id, () => null);
					clock.now += step;
				};
				const send = async () => {
					if (sent.length > 0) await gone();
					const before = client.sent.length;
					sentAt.push(clock.now);
					sent.push(runner.submit(scope, grant));
					await until(() => client.sent.length === before + 1);
					[[id]] = (await inner.entries()) as [[string, string]];
				};
				for (let index = 0; index < count; index += 1) await send();
				return { runner, client, clock, registry, inner, hook, sent, sentAt, send, gone, id };
			}
			const timeouts = () =>
				[deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;

			test("the earlier of two sent attempts tightens the retry window also when the later one is preserved first", async () => {
				const answers = timeouts();
				const made = await sentRepeatedly(
					2,
					answers.map(({ promise }) => promise),
				);
				const { runner, client, clock, registry, sent, sentAt, id } = made;
				for (const index of [1, 0] as const) {
					answers[index].reject(httpError(0, "TIMEOUT"));
					expect(await sent[index]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						sentAt: sentAt[index],
					});
				}
				clock.now = (sentAt[0] as number) + DAY;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					status: "blocked",
					reason: "RETRY_WINDOW_EXPIRED",
				});
				clock.now -= 1;
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			test("a preservation confirmed late does not end the fault of a later attempt", async () => {
				const answers = timeouts();
				const made = await sentRepeatedly(
					1,
					answers.map(({ promise }) => promise),
				);
				const { runner, client, registry, hook, sent, sentAt, id } = made;
				const late = holdNext(hook, "after");
				answers[0].reject(httpError(0, "TIMEOUT"));
				await late.reached;
				await made.send();
				await made.gone();
				hook.before = fail;
				answers[1].reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				late.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				// The record that it found was last updated before the later attempt, so it was stored again with that.
				expect(await registry.get(id)).toMatchObject({
					status: "unknown",
					sentAt: sentAt[0],
					updatedAt: sentAt[1],
				});
				await made.gone();
				const faultedOne = [{ intentId: id, sentAt: sentAt[1], storageFault: true }];
				expect(await runner.unresolved(scope, project)).toMatchObject(faultedOne);
				// Without the fault, this would be sent.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				expect(client.sent).toHaveLength(2);
			});

			test("a resolution confirmed late ends neither the fault of a later attempt nor its saved command", async () => {
				const calls: string[] = [];
				let active = true;
				const answers = timeouts();
				const made = await sentRepeatedly(
					1,
					answers.map(({ promise }) => promise),
					{
						isActive: () => active,
						resolveOutcome: () => "not_applied",
						retryCommands: {
							save: () => void calls.push("save"),
							load: () => undefined,
							delete: () => void calls.push("delete"),
						},
					},
				);
				const { runner, client, registry, inner, hook, sent, sentAt, id } = made;
				answers[0].reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const late = holdNext(hook, "after");
				const reconciling = runner.reconcile(scope, project, id);
				await late.reached;
				await made.send();
				await made.gone();
				hook.before = fail;
				answers[1].reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				late.gate.resolve(undefined);
				expect(await reconciling).toMatchObject({ status: "not_applied" });
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ sentAt: sentAt[1], storageFault: true },
				]);
				// Restored, as the settled one is not it.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				const restored = await registry.get(id);
				expect(restored).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				expect(client.sent).toHaveLength(2);
				// A third submission with the key is stopped before its save, and a peer restores the second.
				await made.gone();
				hook.after = () => {
					active = false;
					hook.before = fail;
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "SCOPE_CHANGED" });
				active = true;
				await inner.update(id, () => null);
				await registry.preserve(restored as NonNullable<typeof restored>, made.clock.now);
				expect(calls).toEqual(["save", "save"]);
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "not_applied",
				});
				// The command saved for the key was still known.
				expect(calls).toEqual(["save", "save", "delete"]);
			});

			for (const changed of ["merged with the earlier one", "abandoned by a peer"] as const) {
				test(`a refusal does not delete a record ${changed}`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise]);
					const { runner, client, registry, sent, sentAt, id } = made;
					if (changed === "merged with the earlier one") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					} else {
						await registry.transition(id, "one-key", (current) => ({
							...current,
							status: "abandoned",
						}));
					}
					const before = await registry.get(id);
					second.resolve({ ok: false, code: "FORBIDDEN" });
					expect(await sent[1]).toMatchObject({
						status: "unknown",
						code: "FORBIDDEN",
						concurrentAttempt: true,
					});
					const merged = changed === "merged with the earlier one";
					expect(before).toMatchObject({
						status: merged ? "unknown" : "abandoned",
						sentAt: sentAt[merged ? 0 : 1],
						attempts: 1,
					});
					expect(await registry.get(id)).toEqual(before);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					expect(client.sent).toHaveLength(2);
					if (!merged) first.reject(httpError(0, "TIMEOUT"));
				});
			}

			for (const [earlier, step] of [
				["still in flight", 1_000],
				["still in flight since the same instant", 0],
				["faulted", 1_000],
				["faulted since the same instant", 0],
			] as const) {
				test(`a refusal of a later attempt does not settle the earlier one, ${earlier}`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise], {}, step);
					const { runner, client, registry, inner, hook, sent, sentAt, id } = made;
					const faulted = earlier.startsWith("faulted");
					const timeOut = async () => {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: faulted ? "storage_fault" : "unknown" });
					};
					if (faulted) {
						hook.before = fail;
						await timeOut();
					}
					second.resolve({ ok: false, code: "FORBIDDEN" });
					expect(await sent[1]).toMatchObject({ status: "not_applied", code: "FORBIDDEN" });
					expect(await inner.entries()).toEqual([]);
					if (faulted)
						expect(await runner.unresolved(scope, project)).toMatchObject([
							{ sentAt: sentAt[0], storageFault: true },
						]);
					else await timeOut();
					expect(await runner.submit(scope, grant)).toMatchObject({
						status: "blocked",
						reason: "UNRESOLVED_INTENT",
					});
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					expect(client.sent).toHaveLength(2);
				});
			}

			for (const step of [1_000, 0]) {
				for (const method of ["abandon", "reconcile", "release"] as const) {
					test(`a late answer to ${method} does not end the fault of a later attempt made ${step === 0 ? "at the same instant" : "later"}`, async () => {
						const [first, second] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{ acknowledgeDuplicateRisk: () => true, resolveOutcome: () => "not_applied" },
							step,
						);
						const { runner, client, registry, hook, sent, sentAt, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						if (method === "release") await runner.abandon(scope, project, id);
						const late = holdNext(hook, "after");
						const answered = runner[method](scope, project, id);
						await late.reached;
						await made.send();
						await made.gone();
						hook.before = fail;
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "storage_fault" });
						late.gate.resolve(undefined);
						expect(await answered).toMatchObject({
							status: { abandon: "abandoned", reconcile: "not_applied", release: "released" }[
								method
							],
						});
						expect(await runner.unresolved(scope, project)).toMatchObject([
							{ sentAt: sentAt[1], storageFault: true },
						]);
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							sentAt: sentAt[1],
						});
						expect(client.sent).toHaveLength(2);
					});
				}

				for (const store of ["finds nothing", "fails"] as const) {
					test(`an answer about a faulted attempt does not settle a later one sent ${step === 0 ? "at the same instant" : "later"} while the resolver ran, when the store ${store}`, async () => {
						const calls: string[] = [];
						const [first, second] = timeouts();
						const [asked, resolution] = [deferred<undefined>(), deferred<OutcomeResolution>()];
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{
								resolveOutcome: () => {
									asked.resolve(undefined);
									return resolution.promise;
								},
								retryCommands: {
									save: () => void calls.push("save"),
									load: () => undefined,
									delete: () => void calls.push("delete"),
								},
							},
							step,
						);
						const { runner, client, registry, hook, sent, sentAt, id } = made;
						await made.gone();
						hook.before = fail;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "storage_fault" });
						hook.before = fail;
						const reconciling = runner.reconcile(scope, project, id);
						await asked.promise;
						// Restored, gone again, and sent once more. That record disappears too.
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
						await made.send();
						await made.gone();
						if (store === "fails") hook.before = fail;
						resolution.resolve("not_applied");
						expect(await reconciling).toMatchObject({ status: "not_applied" });
						expect(calls).toEqual(["save", "save"]);
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							sentAt: sentAt[sentAt.length - 1],
						});
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
						expect(client.sent).toHaveLength(2);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(calls).toEqual(["save", "save", "delete"]);
					});
				}
			}

			test("an answer about a faulted attempt is stale once a later one of the same instant is faulted", async () => {
				const [first, second] = timeouts();
				const [asked, resolution] = [deferred<undefined>(), deferred<OutcomeResolution>()];
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise],
					{
						resolveOutcome: () => {
							asked.resolve(undefined);
							return resolution.promise;
						},
					},
					0,
				);
				const { runner, client, hook, sent, id } = made;
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const reconciling = runner.reconcile(scope, project, id);
				await asked.promise;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				await made.send();
				await made.gone();
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				resolution.resolve("not_applied");
				expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(2);
			});

			for (const how of [
				"fails, and the later one succeeds",
				"fails while the later one is answered",
				"fails, and then the later one",
				"fails after the later one did",
			] as const) {
				test(`the retry window of the earlier attempt holds when its preservation ${how}`, async () => {
					const answers = timeouts();
					const made = await sentRepeatedly(
						2,
						answers.map(({ promise }) => promise),
					);
					const { runner, client, clock, registry, hook, sent, sentAt, id } = made;
					const timeOut = async (index: 0 | 1, lost: boolean) => {
						if (lost) hook.before = fail;
						answers[index].reject(httpError(0, "TIMEOUT"));
						expect(await sent[index]).toMatchObject({
							status: lost ? "storage_fault" : "unknown",
						});
					};
					if (how === "fails while the later one is answered") {
						const late = holdNext(hook, "after");
						answers[1].reject(httpError(0, "TIMEOUT"));
						await late.reached;
						await timeOut(0, true);
						late.gate.resolve(undefined);
						expect(await sent[1]).toMatchObject({ status: "unknown" });
					} else if (how === "fails, and the later one succeeds") {
						await timeOut(0, true);
						await timeOut(1, false);
					} else {
						const order = how === "fails after the later one did" ? [1, 0] : [0, 1];
						for (const index of order) await timeOut(index as 0 | 1, true);
						await made.gone();
						expect(await runner.unresolved(scope, project)).toMatchObject([
							{ sentAt: sentAt[0], storageFault: true },
						]);
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
					}
					// Before any further call could recover a fault.
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					clock.now = (sentAt[0] as number) + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						status: "blocked",
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(2);
				});
			}

			test("a store that reads back a peer's longer retry window does not confirm a fence", async () => {
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise]);
				const { runner, client, registry, inner, hook, sent, sentAt, id } = made;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				const peers = (status: "unknown" | "abandoned") =>
					serializeIntentRecord({ ...record, status, sentAt: record.sentAt + 1 });
				const peerWrites = (status: "unknown" | "abandoned") => {
					hook.after = async () => void (await inner.update(id, () => peers(status)));
				};
				hook.readBack = true;
				peerWrites("unknown");
				await expect(registry.preserve(record, made.clock.now)).rejects.toMatchObject({
					code: "STORAGE_UNAVAILABLE",
				});
				// An abandoned one allows no retry at all.
				peerWrites("abandoned");
				expect(await registry.preserve(record, made.clock.now)).toMatchObject({
					fence: "same_key",
					record: { status: "abandoned" },
				});
				await inner.update(id, () => serializeIntentRecord(record));
				peerWrites("unknown");
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				// The fault is still there to take the window back.
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				expect(client.sent).toHaveLength(1);
			});

			for (const ending of ["applied", "resolved", "released"] as const) {
				for (const next of [
					"is retried",
					"is resolved after a third one was never saved",
				] as const) {
					test(`an attempt ${ending} late leaves a later one its command, which ${next}`, async () => {
						const calls: string[] = [];
						let active = true;
						const [first, second] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise], {
							isActive: () => active,
							acknowledgeDuplicateRisk: () => true,
							resolveOutcome: () => "not_applied",
							retryCommands: {
								save: () => void calls.push("save"),
								load: () => undefined,
								delete: () => void calls.push("delete"),
							},
						});
						const { runner, client, registry, inner, hook, sent, id } = made;
						if (ending !== "applied") {
							first.reject(httpError(0, "TIMEOUT"));
							await sent[0];
							if (ending === "released") await runner.abandon(scope, project, id);
						}
						const late = holdNext(hook, "after");
						if (ending === "applied") first.resolve(APPLIED);
						const answered =
							ending === "applied"
								? sent[0]
								: runner[ending === "resolved" ? "reconcile" : "release"](scope, project, id);
						await late.reached;
						await made.send();
						late.gate.resolve(undefined);
						expect(await answered).toMatchObject({
							status: ending === "resolved" ? "not_applied" : ending,
						});
						expect(calls).toEqual(["save", "save"]);
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						if (next === "is retried") {
							// The application's store does not load it, so the page still holds it.
							expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
							expect(client.sent).toHaveLength(3);
						} else {
							const unresolved = await inner.read(id);
							await made.gone();
							hook.after = () => {
								active = false;
								hook.before = fail;
							};
							expect(await runner.submit(scope, grant)).toMatchObject({ reason: "SCOPE_CHANGED" });
							active = true;
							await inner.update(id, () => unresolved);
							expect(await runner.reconcile(scope, project, id)).toMatchObject({
								status: "not_applied",
							});
						}
						expect(calls).toEqual(["save", "save", "delete"]);
						expect(await registry.get(id)).toBeUndefined();
					});
				}
			}

			for (const undo of ["runs", "failed before", "failed after"] as const) {
				test(`a sent attempt preserved in the record of an unsent one keeps its command in the page when the undo of that one ${undo}`, async () => {
					let active = true;
					const made = await sameKeyTwice({ isActive: () => active }, 1_000, false);
					const { runner, client, registry, hook, id, sentAt, admission, replaced } = made;
					const merged = { status: "unknown", sentAt };
					expect(await registry.get(id)).toMatchObject(merged);
					active = false;
					if (undo !== "runs") hook[undo === "failed before" ? "before" : "after"] = fail;
					admission.gate.resolve(undefined);
					expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
					active = true;
					expect(await registry.get(id)).toMatchObject(merged);
					// There is no command store.
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
				});
			}

			test("a sent attempt preserved in the record of one whose undo failed keeps its command in the page", async () => {
				let active = true;
				const answer = deferred<WireMutationResult>();
				const made = await sentRepeatedly(1, [answer.promise], { isActive: () => active });
				const { runner, client, registry, hook, sent, sentAt, id } = made;
				await made.gone();
				hook.after = () => {
					active = false;
					hook.before = fail;
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "SCOPE_CHANGED" });
				active = true;
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
			});

			for (const replacement of [
				"the same key",
				"another key",
				"another key that a peer changed",
			] as const) {
				test(`an answer about a sent attempt is stale once a later one with its key relies on a replacement with ${replacement}`, async () => {
					const { inner, store, hook } = slowStore();
					const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
					const keys = ["one-key", "one-key", "one-key"];
					keys.push(replacement === "the same key" ? "one-key" : "other-key");
					const [asked, resolution] = [deferred<undefined>(), deferred<OutcomeResolution>()];
					const { runner, client, clock, registry } = setup({
						store,
						retryWindow: window,
						newKey: () => keys.shift() ?? "late-key",
						answers: answers.map(({ promise }) => promise),
						extra: {
							resolveOutcome: () => {
								asked.resolve(undefined);
								return resolution.promise;
							},
						},
					});
					const first = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[id]] = (await inner.entries()) as [[string, string]];
					const gone = async () => {
						await inner.update(id, () => null);
						clock.now += 1_000;
					};
					await gone();
					hook.before = fail;
					answers[0].reject(httpError(0, "TIMEOUT"));
					expect(await first).toMatchObject({ status: "storage_fault" });
					// The resolver is asked about the first attempt, which is faulted.
					hook.before = fail;
					const reconciling = runner.reconcile(scope, project, id);
					await asked.promise;
					// Restored, gone again, and sent once more under the same key.
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					await gone();
					const second = runner.submit(scope, grant);
					await until(() => client.sent.length === 2);
					const { sentAt } = (await registry.get(id)) as { sentAt: number };
					await gone();
					const admission = holdNext(hook, "after");
					const replaced = runner.submit(scope, grant);
					await admission.reached;
					hook.before = fail;
					answers[1].reject(httpError(0, "TIMEOUT"));
					expect(await second).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					admission.gate.resolve(undefined);
					expect(await replaced).toEqual(faultBlocked);
					const peers = replacement === "another key that a peer changed";
					if (peers) {
						// Recovered: the later attempt relies on the peer's record, and nothing is faulted.
						await registry.transition(id, "other-key", (current) => ({ ...current, attempts: 2 }));
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					}
					const before = await inner.entries();
					expect(before).toHaveLength(1);
					resolution.resolve("not_applied");
					expect(await reconciling).toMatchObject({
						status: "unknown",
						code: "RESOLUTION_STALE",
					});
					expect(await inner.entries()).toEqual(before);
					const listed = await runner.unresolved(scope, project);
					if (peers) {
						expect(listed).toMatchObject([{ attempts: 2 }]);
						await inner.update(id, () => null);
					} else expect(listed).toMatchObject([{ sentAt, storageFault: true }]);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key", sentAt });
					expect(client.sent).toHaveLength(2);
				});
			}

			/** `extra` whose resolver waits, and what tells that it was asked and answers it. */
			function heldResolver() {
				const [asked, resolution] = [deferred<undefined>(), deferred<OutcomeResolution>()];
				const resolveOutcome: OutcomeResolver = () => {
					asked.resolve(undefined);
					return resolution.promise;
				};
				return { asked: asked.promise, resolution, resolveOutcome };
			}
			/** An application's command store that only logs, so that a retry needs the command in the page. */
			function loggedCommands() {
				const calls: string[] = [];
				const retryCommands: SharingMutationRunnerOptions["retryCommands"] = {
					save: () => void calls.push("save"),
					load: () => undefined,
					delete: () => void calls.push("delete"),
				};
				return { calls, retryCommands };
			}

			/** As a provider keeps commands: each save has a number, and a delete covers those up to its mark. */
			function savedInOrder() {
				const saved: number[] = [];
				let latest = 0;
				const extra = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
					hasSaveStore: () => true,
					hasLoadStore: () => false,
					hasDeleteStore: () => true,
					mark: () => latest,
					save: () => {
						latest += 1;
						saved.push(latest);
						return true;
					},
					load: () => undefined,
					delete: (_id, _key, cleared, own) => {
						const upTo = own ?? cleared ?? latest;
						saved.splice(0, saved.length, ...saved.filter((number) => number > upTo));
					},
				});
				return { extra, saved };
			}

			for (const observed of ["stored", "faulted"] as const) {
				for (const state of ["in flight", "unknown"] as const) {
					test(`an answer about ${observed === "stored" ? "a stored" : "a faulted"} attempt is stale once a later one of the same instant is ${state}`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{ resolveOutcome, retryCommands },
							0,
						);
						const { runner, client, registry, inner, hook, sent, id } = made;
						if (observed === "faulted") {
							await made.gone();
							hook.before = fail;
						}
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({
							status: observed === "faulted" ? "storage_fault" : "unknown",
						});
						// The recovery fails too, so the resolver is asked about the fault.
						if (observed === "faulted") hook.before = fail;
						// As another tab leaves it when it admits the attempt again: the bytes of the later one.
						else if (state === "in flight")
							await registry.transition(id, "one-key", (current) => ({
								...current,
								status: "pending",
							}));
						const observedBytes = await inner.read(id);
						const reconciling = runner.reconcile(scope, project, id);
						await asked;
						if (observed === "faulted")
							expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
						await made.send();
						if (state === "unknown") {
							second.reject(httpError(0, "TIMEOUT"));
							expect(await sent[1]).toMatchObject({ status: "unknown" });
						}
						const later = await inner.read(id);
						if (observed === "stored") expect(later).toBe(observedBytes);
						resolution.resolve("not_applied");
						expect(await reconciling).toMatchObject({
							status: "unknown",
							code: "RESOLUTION_STALE",
						});
						expect(await inner.read(id)).toBe(later);
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
						expect(client.sent).toHaveLength(2);
						if (state === "in flight") {
							second.resolve(APPLIED);
							expect(await sent[1]).toMatchObject({ status: "applied" });
						} else
							expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(await inner.entries()).toEqual([]);
						expect(calls).toEqual(["save", "save", "delete"]);
					});
				}
			}

			for (const undo of ["runs", "fails"] as const) {
				test(`an answer about a faulted attempt settles it although a later submission of the same instant was stopped, when the undo of that one ${undo}`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const extra = { resolveOutcome, retryCommands };
					const made = await sentRepeatedly(1, [first.promise], extra, 0);
					const { runner, client, inner, hook, sent, id } = made;
					await made.gone();
					const admission = holdNext(hook, "before");
					const stopped = runner.submit(scope, grant);
					await admission.reached;
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const reconciling = runner.reconcile(scope, project, id);
					await asked;
					// Admitted only after the resolver was asked, and never sent.
					if (undo === "fails") hook.before = fail;
					admission.gate.resolve(undefined);
					expect(await stopped).toEqual(faultBlocked);
					expect(await inner.entries()).toHaveLength(1);
					resolution.resolve("not_applied");
					expect(await reconciling).toMatchObject({ status: "not_applied" });
					expect(await inner.entries()).toEqual([]);
					expect(await runner.unresolved(scope, project)).toEqual([]);
					expect(calls).toEqual(["save", "delete"]);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(2);
				});
			}

			for (const step of [1_000, 0]) {
				for (const record of ["is kept", "a peer deleted"] as const) {
					test(`a late success of a released attempt leaves a later one made ${step === 0 ? "at the same instant" : "later"}, whose record ${record}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{ acknowledgeDuplicateRisk: () => true, retryCommands },
							step,
						);
						const { runner, client, registry, inner, sent, sentAt, id } = made;
						// Another tab stops waiting for it.
						await registry.transition(id, "one-key", (current) => ({
							...current,
							status: "abandoned",
						}));
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
						await made.send();
						if (record === "a peer deleted") await inner.update(id, () => null);
						const before = await inner.entries();
						first.resolve(APPLIED);
						expect(await sent[0]).toEqual({
							status: "applied",
							kind: "grantRole",
							intentId: id,
							code: "APPLIED",
							sharingRevision: "2",
							...(record === "is kept" ? { recordRetained: true } : {}),
						});
						expect(await inner.entries()).toEqual(before);
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							sentAt: sentAt[1],
						});
						expect(calls).toEqual(["save", "delete", "save"]);
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
						// Only the page holds its command.
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(3);
						expect(await inner.entries()).toEqual([]);
						expect(calls).toEqual(["save", "delete", "save", "delete"]);
					});
				}
			}

			test("a success leaves a later attempt that was admitted before the first one was sent", async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const saving = deferred<undefined>();
				let saves = 0;
				const { runner, client } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [second.promise, first.promise],
					extra: {
						retryCommands: {
							save: async () => {
								saves += 1;
								if (saves === 1) await saving.promise;
							},
							load: () => undefined,
							delete: () => undefined,
						},
					},
				});
				const earlier = runner.submit(scope, grant);
				await until(() => saves === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				saving.resolve(undefined);
				await until(() => client.sent.length === 2);
				await inner.update(id, () => null);
				first.resolve(APPLIED);
				expect(await earlier).toMatchObject({ status: "applied" });
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "storage_fault" });
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			for (const peer of ["retried", "sent again"] as const) {
				test(`a success ${peer === "retried" ? "settles" : "keeps"} a record that another tab ${peer} with its key`, async () => {
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise]);
					const { runner, client, clock, registry, inner, sent, id } = made;
					if (peer === "retried")
						await registry.transition(id, "one-key", (current) => ({
							...current,
							updatedAt: clock.now + 1,
							attempts: current.attempts + 1,
						}));
					else {
						await made.gone();
						await registry.begin({ scope, command: grant });
					}
					const before = await inner.entries();
					first.resolve(APPLIED);
					const outcome = await sent[0];
					expect(outcome).toMatchObject({ status: "applied", code: "APPLIED" });
					expect(await inner.entries()).toEqual(peer === "retried" ? [] : before);
					expect("recordRetained" in (outcome as object)).toBe(peer === "sent again");
					expect(await runner.submit(scope, grant)).toMatchObject({
						status: peer === "retried" ? "applied" : "blocked",
					});
					expect(client.sent).toHaveLength(peer === "retried" ? 2 : 1);
				});
			}

			for (const step of [1_000, 0]) {
				for (const later of ["abandoned", "in flight, and its record deleted by a peer"] as const) {
					test(`an acknowledgment for one attempt does not release a later one made ${step === 0 ? "at the same instant" : "later"}, which is ${later}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [asked, acknowledged] = [deferred<undefined>(), deferred<boolean>()];
						const [first, second] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{
								retryCommands,
								acknowledgeDuplicateRisk: () => {
									asked.resolve(undefined);
									return acknowledged.promise;
								},
							},
							step,
						);
						const { runner, client, registry, inner, sent, sentAt, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						await sent[0];
						expect(await runner.abandon(scope, project, id)).toMatchObject({
							status: "abandoned",
						});
						const releasing = runner.release(scope, project, id);
						await asked.promise;
						await made.send();
						if (later === "abandoned") {
							second.reject(httpError(0, "TIMEOUT"));
							await sent[1];
							expect(await runner.abandon(scope, project, id)).toMatchObject({
								status: "abandoned",
							});
						} else await inner.update(id, () => null);
						const before = await inner.entries();
						acknowledged.resolve(true);
						expect(await releasing).toMatchObject({
							status: "blocked",
							reason: "ACKNOWLEDGEMENT_REQUIRED",
						});
						expect(await inner.entries()).toEqual(before);
						if (later !== "abandoned") {
							second.reject(httpError(0, "TIMEOUT"));
							expect(await sent[1]).toMatchObject({ status: "unknown" });
							// Only the page holds its command.
							expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
							expect(calls).toEqual(["save", "save", "delete"]);
							return;
						}
						expect(await registry.get(id)).toMatchObject({
							status: "abandoned",
							sentAt: sentAt[1],
						});
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "ABANDONED_NEEDS_RESOLUTION",
						});
						expect(client.sent).toHaveLength(2);
						expect(calls).toEqual(["save", "save"]);
						// An acknowledgment for the later one releases it.
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
						expect(calls).toEqual(["save", "save", "delete"]);
					});
				}
			}

			test("a submission confirmed only after an earlier one was settled keeps its command", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise]);
				const { runner, client, inner, hook, sent, id } = made;
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				const admission = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await admission.reached;
				deletion.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				admission.gate.resolve(undefined);
				await until(() => client.sent.length === 2);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				// There is no command store.
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
				expect(await inner.entries()).toEqual([]);
			});

			test("a submission confirmed after a later one with its key does not make that one count as earlier", async () => {
				const [asked, acknowledged] = [deferred<undefined>(), deferred<boolean>()];
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
					acknowledgeDuplicateRisk: () => {
						asked.resolve(undefined);
						return acknowledged.promise;
					},
				});
				const { runner, client, registry, inner, hook, sent, id } = made;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				await made.gone();
				const admission = holdNext(hook, "after");
				const confirmedLate = runner.submit(scope, grant);
				await admission.reached;
				// Another tab restores the first one, abandoned, and this one is asked to release it.
				await inner.update(id, () => serializeIntentRecord({ ...record, status: "abandoned" }));
				const releasing = runner.release(scope, project, id);
				await asked.promise;
				await made.send();
				admission.gate.resolve(undefined);
				await until(() => client.sent.length === 3);
				await made.gone();
				acknowledged.resolve(true);
				expect(await releasing).toMatchObject({ reason: "ACKNOWLEDGEMENT_REQUIRED" });
				for (const { reject } of [first, second, third]) reject(httpError(0, "TIMEOUT"));
				for (const outcome of [confirmedLate, ...sent])
					expect(await outcome).toMatchObject({ status: "unknown" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(4);
			});

			/** Command stores by key, as a provider has: none is given before `give()`. */
			function givenLater() {
				const [deleted, retired]: [string[], string[]] = [[], []];
				let given = false;
				const has = () => given;
				const extra = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
					hasSaveStore: has,
					hasLoadStore: has,
					hasDeleteStore: has,
					mark: () => 0,
					save: () => true,
					load: () => undefined,
					delete: (_id, key) => void deleted.push(key),
					retireAdmission: (_id, key) => void retired.push(key),
				});
				return {
					extra,
					deleted,
					retired,
					give: () => {
						given = true;
					},
				};
			}

			test("a refusal of a later attempt does not forget that the command of a faulted one was never saved", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], {
					...extra,
					resolveOutcome: () => "not_applied",
				});
				const { runner, inner, hook, sent, id } = made;
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(retired).toEqual([]);
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				// What a store given since holds belongs to another submission.
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			test("a settlement does not forget that a later submission is not saved yet", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					...extra,
					resolveOutcome: () => "not_applied",
				});
				const { runner, inner, hook, sent, id } = made;
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				const admission = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await admission.reached;
				deletion.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				expect(retired).toEqual([]);
				// Stored, but never confirmed.
				admission.gate.reject(new Error("store down"));
				expect(await later).toMatchObject({ status: "unavailable" });
				expect(await inner.entries()).toHaveLength(1);
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			for (const status of ["pending", "unknown"] as const) {
				test(`a shorter retry window found only in a ${status} record is kept when a store reads back a peer's longer one`, async () => {
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise]);
					const { runner, client, clock, registry, inner, hook, sent, sentAt, id } = made;
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					const [own] = sentAt as [number];
					const earlier = own - 1_000;
					const stricter = { ...record, status, createdAt: earlier, sentAt: earlier, attempts: 2 };
					const peerOverwrites = async () => {
						await inner.update(id, () => serializeIntentRecord(stricter));
						hook.after = async () =>
							void (await inner.update(id, () =>
								serializeIntentRecord({ ...record, status: "unknown" }),
							));
					};
					hook.readBack = true;
					await peerOverwrites();
					const error = await registry.preserve(record, clock.now).catch((thrown) => thrown);
					expect(error).toMatchObject({ code: "STORAGE_UNAVAILABLE" });
					expect(requiredHorizonFrom(error)).toMatchObject({ sentAt: earlier, attempts: 2 });
					expect(requiredHorizonFrom(new Error("another"))).toBeUndefined();
					await peerOverwrites();
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					expect(await registry.get(id)).toMatchObject({ sentAt: own, attempts: 1 });
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						createdAt: earlier,
						sentAt: earlier,
						attempts: 2,
					});
					clock.now = earlier + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(1);
				});
			}

			test("a fence that a registry of the application reports with a longer retry window is refused", async () => {
				const { store } = slowStore();
				const { registry, client, clock } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT")],
				});
				let looser = true;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: {
						...registry,
						preserve: async (record, at) => {
							const { fence, record: kept } = await registry.preserve(record, at);
							const sentAt = kept.sentAt + (looser ? 1 : 0);
							return { fence, record: { ...kept, sentAt } };
						},
					},
				});
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "storage_fault" });
				expect(await runner.submit(scope, grant)).toEqual(faultBlocked);
				looser = false;
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(1);
			});

			for (const when of ["before", "after"] as const) {
				test(`a saved command is deleted although a submission lost the admission and fails ${when} the other one settles`, async () => {
					const inner = createMemoryIntentStore();
					const [ran, lost, answer] = [
						deferred<undefined>(),
						deferred<undefined>(),
						deferred<WireMutationResult>(),
					];
					let first = true;
					const store: IntentStore = {
						...inner,
						async update(id, change) {
							if (!first) return inner.update(id, change);
							first = false;
							// An optimistic store: this run finds nothing, and its write then loses.
							change(null);
							ran.resolve(undefined);
							await lost.promise;
							return fail();
						},
					};
					const calls: string[] = [];
					const { runner, client } = setup({
						store,
						newKey: () => "one-key",
						answers: [answer.promise],
						extra: {
							retryCommands: {
								save: () => void calls.push("save"),
								load: () => undefined,
								delete: () => void calls.push("delete"),
							},
						},
					});
					const losing = runner.submit(scope, grant);
					await ran.promise;
					const winning = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const lose = async () => {
						lost.resolve(undefined);
						expect(await losing).toMatchObject({ status: "unavailable" });
					};
					if (when === "before") await lose();
					answer.resolve(APPLIED);
					expect(await winning).toMatchObject({ status: "applied" });
					expect(calls).toEqual(["save", "delete"]);
					if (when === "after") await lose();
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(calls).toEqual(["save", "delete", "save", "delete"]);
					expect(await inner.entries()).toEqual([]);
				});
			}

			for (const answer of [
				"a peer's pending record",
				"nothing",
				"a record it cannot trust",
				"an error",
			] as const) {
				test(`a shorter retry window found in storage is kept when the store then answers with ${answer}`, async () => {
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise]);
					const { runner, client, clock, registry, inner, hook, sent, sentAt, id } = made;
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					const earlier = (sentAt[0] as number) - 1_000;
					// Already as strict as the two together, so the preservation writes nothing.
					const stricter = { createdAt: earlier, sentAt: earlier, attempts: 2 };
					await inner.update(id, () =>
						serializeIntentRecord({ ...record, ...stricter, status: "unknown" }),
					);
					const left = {
						"a peer's pending record": serializeIntentRecord(record),
						nothing: null,
						"a record it cannot trust": "{",
						"an error": serializeIntentRecord({ ...record, status: "unknown" }),
					}[answer];
					hook.readBack = true;
					hook.after = async () => {
						await inner.update(id, () => left);
						if (answer === "an error") fail();
					};
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					if (answer === "a record it cannot trust") await inner.update(id, () => null);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", ...stricter });
					clock.now = earlier + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(1);
				});
			}

			test("a shorter retry window merged into the record of an unsent submission outlives that record", async () => {
				let active = true;
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], { isActive: () => active });
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				await made.gone();
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				const earlier = (sentAt[0] as number) - 1_000;
				const stricter = { createdAt: earlier, sentAt: earlier, attempts: 2 };
				await registry.transition(id, "one-key", (current) => ({ ...current, ...stricter }));
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				await inner.update(id, () => null);
				active = false;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", ...stricter });
			});

			test("a refusal does not delete the record of a later attempt of the same instant", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], {}, 0);
				const { runner, client, registry, inner, sent, id } = made;
				first.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[0]).toMatchObject({
					status: "unknown",
					code: "FORBIDDEN",
					concurrentAttempt: true,
				});
				expect(await registry.get(id)).toMatchObject({ status: "unknown" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
				expect(await inner.entries()).toEqual([]);
			});

			for (const undo of ["runs", "fails first"] as const) {
				test(`the undo of a submission leaves a later attempt of the same instant and its command, when it ${undo}`, async () => {
					let active = true;
					const [answer] = timeouts();
					const made = await sentRepeatedly(0, [answer.promise], { isActive: () => active }, 0);
					const { runner, client, registry, inner, hook } = made;
					const admission = holdNext(hook, "after");
					const stopped = runner.submit(scope, grant);
					await admission.reached;
					const [[id]] = (await inner.entries()) as [[string, string]];
					await inner.update(id, () => null);
					const later = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const before = await inner.read(id);
					active = false;
					if (undo === "fails first") hook.before = fail;
					admission.gate.resolve(undefined);
					expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
					expect(await inner.read(id)).toBe(before);
					active = true;
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await later).toMatchObject({ status: "unknown" });
					expect(await runner.unresolved(scope, project)).toMatchObject([{ status: "unknown" }]);
					// Only the page holds its command.
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(2);
					expect(await registry.get(id)).toBeUndefined();
				});
			}

			test("a restoration that is taken back leaves a later attempt that ended with the same bytes", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise],
					{ acknowledgeDuplicateRisk: () => true },
					0,
				);
				const { runner, client, registry, inner, hook, sent, id } = made;
				await made.gone();
				const late = holdNext(hook, "after");
				first.reject(httpError(0, "TIMEOUT"));
				await late.reached;
				const restored = await inner.read(id);
				// Another tab abandons what was restored, and it is released here before the answer arrives.
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "abandoned",
				}));
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(await inner.read(id)).toBe(restored);
				late.gate.resolve(undefined);
				await sent[0];
				expect(await inner.read(id)).toBe(restored);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			for (const ending of ["resolved", "applied"] as const) {
				test(`an attempt is ${ending} once a recovery has undone a later submission of the same instant`, async () => {
					let active = true;
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise],
						{ isActive: () => active, resolveOutcome },
						0,
					);
					const { runner, inner, hook, sent, id } = made;
					let settling = sent[0];
					if (ending === "resolved") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						settling = runner.reconcile(scope, project, id);
						await asked;
					}
					const own = await inner.read(id);
					await made.gone();
					hook.after = () => {
						active = false;
						hook.before = fail;
					};
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "SCOPE_CHANGED" });
					active = true;
					expect(await inner.entries()).toHaveLength(1);
					// Any call finishes the undo first.
					expect(await runner.submit(scope, other)).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					// Another tab restores the first one.
					await inner.update(id, () => own);
					first.resolve(APPLIED);
					resolution.resolve("applied");
					const outcome = await settling;
					expect(outcome).toMatchObject({ status: "applied" });
					expect(outcome).not.toHaveProperty("recordRetained");
					expect(await inner.entries()).toEqual([]);
				});
			}

			test("two submissions of the same instant that are undone in turn do not count as admitted", async () => {
				let active = true;
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], { isActive: () => active }, 0);
				const { runner, inner, hook, sent, id } = made;
				const own = await inner.read(id);
				const waiting = [];
				for (let index = 0; index < 2; index += 1) {
					await made.gone();
					const admission = holdNext(hook, "after");
					waiting.push({ admission, submitted: runner.submit(scope, grant) });
					await admission.reached;
				}
				active = false;
				for (const { admission, submitted } of waiting) {
					admission.gate.resolve(undefined);
					expect(await submitted).toMatchObject({ reason: "SCOPE_CHANGED" });
				}
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => own);
				first.resolve(APPLIED);
				const outcome = await sent[0];
				expect(outcome).toMatchObject({ status: "applied" });
				expect(outcome).not.toHaveProperty("recordRetained");
				expect(await inner.entries()).toEqual([]);
			});

			for (const during of ["the first read", "both reads"] as const) {
				test(`a release never takes an acknowledgment for an attempt that was abandoned during ${during}`, async () => {
					const askedAbout: number[] = [];
					const step = during === "both reads" ? 0 : 1_000;
					const answers = [...timeouts(), deferred<WireMutationResult>()];
					const made = await sentRepeatedly(
						1,
						answers.map(({ promise }) => promise),
						{
							acknowledgeDuplicateRisk: ({ createdAt }) => {
								askedAbout.push(createdAt);
								return true;
							},
						},
						step,
					);
					const { runner, inner, hook, sent, sentAt, id } = made;
					const abandonLatest = async () => {
						const index = sent.length - 1;
						answers[index]?.reject(httpError(0, "TIMEOUT"));
						expect(await sent[index]).toMatchObject({ status: "unknown" });
						expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
					};
					const replace = async (): Promise<undefined> => {
						await made.send();
						await abandonLatest();
						return undefined;
					};
					await abandonLatest();
					hook.found = async () => {
						await replace();
						if (during === "both reads") hook.found = replace;
						return undefined;
					};
					const released = await runner.release(scope, project, id);
					if (during === "the first read") {
						expect(released).toMatchObject({ status: "released" });
						expect(askedAbout).toEqual([sentAt[1] as number]);
						expect(await inner.entries()).toEqual([]);
						return;
					}
					expect(sent).toHaveLength(3);
					expect(released).toMatchObject({ reason: "ACKNOWLEDGEMENT_REQUIRED" });
					expect(await inner.entries()).toHaveLength(1);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				});
			}

			for (const step of [1_000, 0]) {
				const moment = step === 0 ? "at the same instant" : "later";
				test(`a retry that read one attempt does not claim another with its key made ${moment}`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {}, step);
					const { runner, client, registry, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
					const { permissions } = client;
					client.permissions = async (input) => {
						reached.resolve(undefined);
						await gate.promise;
						return permissions(input);
					};
					const retried = runner.retry(scope, project, id);
					await reached.promise;
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					const before = await registry.get(id);
					expect(before).toMatchObject({ attempts: 1, sentAt: sentAt[1] });
					gate.resolve(undefined);
					expect(await retried).toEqual({ status: "blocked", reason: "NOT_FOUND" });
					expect(await registry.get(id)).toEqual(before);
					expect(client.sent).toHaveLength(2);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				});

				for (const state of ["unknown", "in flight"] as const) {
					test(`an abandonment that read one attempt leaves another with its key made ${moment}, which is ${state}`, async () => {
						const [first, second] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise], {}, step);
						const { runner, client, inner, hook, sent, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const transition = holdNext(hook, "before");
						const abandoned = runner.abandon(scope, project, id);
						await transition.reached;
						await made.send();
						const timeOut = async () => {
							second.reject(httpError(0, "TIMEOUT"));
							expect(await sent[1]).toMatchObject({ status: "unknown" });
						};
						if (state === "unknown") await timeOut();
						const before = await inner.read(id);
						transition.gate.resolve(undefined);
						expect(await abandoned).toEqual({ status: "blocked", reason: "NOT_FOUND" });
						expect(await inner.read(id)).toBe(before);
						if (state === "in flight") await timeOut();
						// Only the page holds its command.
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(3);
					});
				}
			}

			test("a retry claims the attempt it read although a peer claimed it again since", async () => {
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise]);
				const { runner, client, registry, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const { permissions } = client;
				client.permissions = async (input) => {
					await registry.transition(id, "one-key", (current) => ({
						...current,
						attempts: current.attempts + 1,
					}));
					return permissions(input);
				};
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});

			test("an abandonment leaves an attempt that a retry sent since it was read", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise]);
				const { runner, client, registry, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const transition = holdNext(hook, "before");
				const abandoned = runner.abandon(scope, project, id);
				await transition.reached;
				const retried = runner.retry(scope, project, id);
				await until(() => client.sent.length === 2);
				transition.gate.resolve(undefined);
				expect(await abandoned).toEqual({
					...inFlight,
					kind: "grantRole",
					intentId: id,
					intentStatus: "pending",
				});
				expect(await registry.get(id)).toMatchObject({ status: "pending", attempts: 2 });
				second.resolve(APPLIED);
				expect(await retried).toMatchObject({ status: "applied" });
				expect(await registry.get(id)).toBeUndefined();
			});

			test("a record that an applied attempt was merged into is retried without a command store", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, client, registry, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key", "one-key"]);
				expect(await registry.get(id)).toBeUndefined();
			});

			for (const ending of ["applied", "undone"] as const) {
				test(`a submission that is ${ending} deletes no command saved while its own save was running`, async () => {
					const gate = deferred<undefined>();
					const deletes: (readonly [string, number | undefined, number | undefined])[] = [];
					let mark = 0;
					let active = true;
					const extra = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
						hasSaveStore: () => true,
						hasLoadStore: () => false,
						hasDeleteStore: () => true,
						mark: () => mark,
						save: async () => {
							mark += 1;
							if (mark === 1) await gate.promise;
							return true;
						},
						load: () => undefined,
						delete: (id, _key, cleared, own) => void deletes.push([id, cleared, own]),
					});
					const { runner, registry } = setup({
						newKey: () => "one-key",
						extra: { ...extra, isActive: () => active },
					});
					const submitted = runner.submit(scope, grant);
					await until(() => mark === 1);
					const [record] = await registry.list(scope, project);
					expect(await runner.submit(scope, other)).toMatchObject({ status: "applied" });
					expect(mark).toBe(2);
					active = ending === "applied";
					gate.resolve(undefined);
					expect(await submitted).toMatchObject({
						status: ending === "applied" ? "applied" : "blocked",
					});
					const own = deletes.filter(([id]) => id === record?.intentId);
					expect(own.map(([, , ownMark]) => ownMark)).toEqual([1]);
				});
			}

			test("a refusal of a later attempt does not forget that the command of one in flight was never saved", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], extra);
				const { inner, sent } = made;
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(retired).toEqual([]);
				give();
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				// What a store given since holds belongs to another submission.
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			test("a refusal does not forget that the command of an attempt handed to another submission was never saved", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const keys = ["one-key", "other-key", "one-key"];
				let active = true;
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => keys.shift() ?? "late-key",
					answers: [first.promise, second.promise],
					extra: { ...extra, isActive: () => active, resolveOutcome: () => "not_applied" },
				});
				const sent = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const gone = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
				};
				await gone();
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent).toMatchObject({ status: "unknown" });
				await gone();
				const refused = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(retired).toEqual([]);
				active = false;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				active = true;
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["other-key", "one-key"]);
			});

			for (const ends of ["before", "after"] as const) {
				test(`a success bounds the retry window of a later attempt that times out ${ends} it`, async () => {
					const [first, second] = timeouts();
					const last = deferred<WireMutationResult>();
					const made = await sentRepeatedly(2, [
						first.promise,
						second.promise,
						Promise.resolve(APPLIED),
						last.promise,
					]);
					const { runner, client, clock, registry, sent, sentAt, id } = made;
					const [earlier, later] = sentAt as [number, number];
					const timeOut = async () => {
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
					};
					if (ends === "before") {
						await timeOut();
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: later });
					}
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					if (ends === "after") {
						// Its own answer compares the record with what was written.
						expect(await registry.get(id)).toMatchObject({ status: "pending", sentAt: later });
						await timeOut();
					}
					// Only the window: `createdAt` still tells the later attempt from the earlier one.
					const bounded = { status: "unknown", createdAt: later, sentAt: earlier };
					expect(await registry.get(id)).toMatchObject(bounded);
					clock.now = earlier + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(2);
					clock.now = earlier + DAY - 1;
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(3);
					expect(await registry.get(id)).toBeUndefined();
					// Nothing with the key is left, so the next submission has a window of its own.
					const next = runner.submit(scope, grant);
					await until(() => client.sent.length === 4);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await next).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({ sentAt: clock.now, attempts: 1 });
				});
			}

			test("a success of a released attempt leaves the retry window of a later one", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, client, clock, registry, sent, sentAt, id } = made;
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "abandoned",
				}));
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				const later = sentAt[1] as number;
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: later });
				clock.now = later + DAY;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				clock.now = later + DAY - 1;
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			test("a success the store cannot record still bounds the retry window of a later attempt", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, client, clock, registry, hook, sent, sentAt, id } = made;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[1] });
				clock.now = (sentAt[0] as number) + DAY;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				expect(client.sent).toHaveLength(2);
			});

			test("a success bounds the retry window of a later attempt whose fence is lost", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				await inner.update(id, () => null);
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
			});

			test("an abandonment does not miss a record that a success bounded while it was read", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, registry, hook, sent, sentAt, id } = made;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
				hook.found = () => {
					reached.resolve(undefined);
					return gate.promise;
				};
				const abandoned = runner.abandon(scope, project, id);
				await reached.promise;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ status: "abandoned" });
				expect(await registry.get(id)).toMatchObject({
					status: "abandoned",
					sentAt: sentAt[0],
				});
			});

			for (const key of ["the same key", "another key"] as const) {
				for (const [state, readBack] of [
					["in flight", false],
					["timed out", false],
					["in flight", true],
					["timed out", true],
				] as const) {
					test(`a retry whose claim is confirmed only after a submission with ${key} replaced it is not sent, when that one is ${state}${readBack ? " and the store reads it back" : ""}`, async () => {
						const { inner, store, hook } = slowStore();
						const second = deferred<WireMutationResult>();
						const { runner, client, clock } = setup({
							store,
							retryWindow: window,
							answers: [httpError(0, "TIMEOUT"), second.promise],
							...(key === "the same key" ? { newKey: () => "one-key" } : {}),
						});
						const id = intentOf(await runner.submit(scope, grant));
						const claim = holdNext(hook, "after");
						const retried = runner.retry(scope, project, id);
						await claim.reached;
						await inner.update(id, () => null);
						clock.now += 1_000;
						const replaced = runner.submit(scope, grant);
						await until(() => client.sent.length === 2);
						const timeOut = async () => {
							second.reject(httpError(0, "TIMEOUT"));
							expect(await replaced).toMatchObject({ status: "unknown", code: "TIMEOUT" });
						};
						if (state === "timed out") await timeOut();
						const before = await inner.read(id);
						expect(before).not.toBeNull();
						if (readBack) hook.readBack = true;
						claim.gate.resolve(undefined);
						const reported =
							key === "the same key"
								? ({ kind: "grantRole", intentId: id, intentStatus: "pending" } as const)
								: {};
						expect(await retried).toEqual(
							state === "in flight"
								? { ...inFlight, ...reported }
								: { status: "blocked", reason: "NOT_FOUND" },
						);
						expect(client.sent).toHaveLength(2);
						expect(await inner.read(id)).toBe(before);
						if (state === "in flight") await timeOut();
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(3);
						expect(keyOf(client.sent[2])).toBe(keyOf(client.sent[1]));
					});
				}
			}

			/** A runner like that of `made`, with an application's own registry that passes no hook on. */
			function withoutHook(
				{
					client,
					registry,
					clock,
				}: Pick<ReturnType<typeof setup>, "client" | "registry" | "clock">,
				extra: Setup["extra"] = {},
			) {
				return createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: {
						...registry,
						begin: (input) =>
							registry.begin(
								"projected" in input
									? { scope: input.scope, projected: input.projected }
									: { scope: input.scope, command: input.command },
							),
					},
					...extra,
				});
			}

			for (const ending of ["refused", "undone", "applied"] as const) {
				test(`an attempt that is ${ending} leaves the record of a submission of the same instant whose registry still answers`, async () => {
					const { inner, store, hook } = slowStore();
					const [first, second] = timeouts();
					let active = true;
					const undone = ending === "undone";
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: undone ? [second.promise] : [first.promise, second.promise],
					});
					const { client } = made;
					const runner = withoutHook(made, { isActive: () => active });
					const admission = undone ? holdNext(hook, "after") : undefined;
					const earlier = runner.submit(scope, grant);
					if (admission === undefined) await until(() => client.sent.length === 1);
					else await admission.reached;
					const [[id, written]] = (await inner.entries()) as [[string, string]];
					await inner.update(id, () => null);
					const unannounced = holdNext(hook, "after");
					const later = runner.submit(scope, grant);
					await unannounced.reached;
					expect(await inner.read(id)).toBe(written);
					if (ending === "refused") first.resolve({ ok: false, code: "FORBIDDEN" });
					if (ending === "applied") first.resolve(APPLIED);
					if (undone) active = false;
					admission?.gate.resolve(undefined);
					expect(await earlier).toMatchObject(
						{
							refused: { status: "unknown", code: "FORBIDDEN", concurrentAttempt: true },
							applied: { status: "applied", recordRetained: true },
							undone: { status: "blocked", reason: "SCOPE_CHANGED" },
						}[ending],
					);
					active = true;
					expect(await inner.read(id)).not.toBeNull();
					unannounced.gate.resolve(undefined);
					await until(() => client.sent.length === (undone ? 1 : 2));
					expect(await inner.read(id)).not.toBeNull();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await later).toMatchObject({ status: "unknown" });
					expect(await made.registry.get(id)).toMatchObject({ status: "unknown" });
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
				});
			}

			test("an answer about a stored attempt leaves the record of a submission of the same instant whose registry still answers", async () => {
				const { inner, store, hook } = slowStore();
				const [asked, resolution] = [deferred<undefined>(), deferred<OutcomeResolution>()];
				const made = setup({ store, retryWindow: window, newKey: () => "one-key" });
				const { client } = made;
				// Left by a page that is gone.
				const { record } = await made.registry.begin({ scope, command: grant });
				const { intentId: id } = record;
				const runner = withoutHook(made, {
					resolveOutcome: () => {
						asked.resolve(undefined);
						return resolution.promise;
					},
				});
				const reconciling = runner.reconcile(scope, project, id);
				await asked.promise;
				await inner.update(id, () => null);
				const unannounced = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await unannounced.reached;
				expect(await inner.read(id)).toBe(serializeIntentRecord(record));
				resolution.resolve("not_applied");
				expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
				expect(await inner.read(id)).toBe(serializeIntentRecord(record));
				unannounced.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(1);
				expect(await inner.entries()).toEqual([]);
			});

			test("a retry window that a registry reports for another intent is not taken over", async () => {
				const made = setup({
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT")],
				});
				const { registry, client, clock, store } = made;
				const { record } = await registry.begin({ scope, command: other });
				const strict = { ...record, createdAt: 1, sentAt: 1, attempts: 7 };
				await store.update(record.intentId, () => serializeIntentRecord(strict));
				const update = store.update;
				const broken = createIntentRegistry({
					store: {
						...store,
						update: async (id, change) => {
							await update(id, change);
							return fail();
						},
					},
				});
				const foreign = await broken.preserve(record, clock.now).catch((error) => error);
				expect(requiredHorizonFrom(foreign)).toMatchObject({ sentAt: 1, attempts: 7 });
				let failing = true;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: {
						...registry,
						preserve: async (kept, at) => {
							if (failing) throw foreign;
							return registry.preserve(kept, at);
						},
					},
				});
				const sentAt = clock.now;
				const outcome = await runner.submit(scope, grant);
				expect(outcome).toMatchObject({ status: "storage_fault" });
				failing = false;
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(intentOf(outcome))).toMatchObject({ sentAt, attempts: 1 });
			});

			for (const relies of ["an unsent submission", "a failed undo"] as const) {
				test(`a shorter retry window found just before another key took its place outlives ${relies} that stood for the attempt`, async () => {
					const { inner, store, hook } = slowStore();
					const [first] = timeouts();
					const keys = ["one-key", "other-key"];
					let active = true;
					const { runner, client, clock, registry } = setup({
						store,
						retryWindow: window,
						newKey: () => keys.shift() ?? "late-key",
						answers: [first.promise],
						extra: { isActive: () => active },
					});
					const sent = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[id]] = (await inner.entries()) as [[string, string]];
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					await inner.update(id, () => null);
					clock.now += 1_000;
					const admission = holdNext(hook, "after");
					const stopped = runner.submit(scope, grant);
					await admission.reached;
					const stop = async () => {
						active = false;
						admission.gate.resolve(undefined);
						expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
						active = true;
					};
					if (relies === "a failed undo") {
						hook.before = fail;
						await stop();
					}
					const unsent = await inner.read(id);
					const earlier = record.sentAt - 1_000;
					const stricter = { createdAt: earlier, sentAt: earlier, attempts: 2 };
					await inner.update(id, () =>
						serializeIntentRecord({ ...record, ...stricter, status: "unknown" }),
					);
					hook.readBack = true;
					hook.after = async () => void (await inner.update(id, () => unsent));
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent).toMatchObject({ status: "unknown", concurrentAttempt: true });
					delete hook.readBack;
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "other-key" });
					if (relies === "an unsent submission") await stop();
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(id)).toMatchObject({
						idempotencyKey: "one-key",
						status: "unknown",
						...stricter,
					});
					clock.now = earlier + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(1);
				});
			}

			for (const saving of [false, true]) {
				test(`a refusal of a later attempt keeps the command of one in flight for a retry, ${saving ? "saved and in the page" : "without a command store"}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const answers = [first.promise, second.promise];
					const made = await sentRepeatedly(2, answers, saving ? { retryCommands } : {});
					const { runner, client, registry, inner, sent, sentAt, id } = made;
					second.resolve({ ok: false, code: "FORBIDDEN" });
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(await inner.entries()).toEqual([]);
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					expect(calls).toEqual(saving ? ["save", "save"] : []);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(3);
					expect(calls).toEqual(saving ? ["save", "save", "delete"] : []);
				});
			}

			for (const ending of [
				"is applied",
				"is applied while the refusal deletes its record",
				"was released and times out",
			] as const) {
				test(`the command kept by a refusal is deleted once when the attempt in flight ${ending}`, async () => {
					const deletes: (number | undefined)[] = [];
					let mark = 0;
					const extra = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
						hasSaveStore: () => true,
						hasLoadStore: () => false,
						hasDeleteStore: () => true,
						mark: () => mark,
						save: () => {
							mark += 1;
							return true;
						},
						load: () => undefined,
						delete: (_id, _key, _cleared, own) => void deletes.push(own),
					});
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						...extra,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, client, registry, inner, hook, sent, id } = made;
					const released = ending === "was released and times out";
					if (released) {
						await registry.transition(id, "one-key", (current) => ({
							...current,
							status: "abandoned",
						}));
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
						expect(deletes.splice(0)).toEqual([1]);
					}
					await made.send();
					const refuse = async () => {
						second.resolve({ ok: false, code: "FORBIDDEN" });
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						expect(deletes).toEqual([]);
					};
					if (ending === "is applied while the refusal deletes its record") {
						const settlement = holdNext(hook, "after");
						first.resolve(APPLIED);
						await settlement.reached;
						await refuse();
						settlement.gate.resolve(undefined);
					} else {
						await refuse();
						if (released) first.reject(httpError(0, "TIMEOUT"));
						else first.resolve(APPLIED);
					}
					expect(await sent[0]).toMatchObject({ status: released ? "unknown" : "applied" });
					expect(await inner.entries()).toEqual([]);
					// Up to the save of the refused one.
					expect(deletes).toEqual([2]);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(3);
					expect(deletes).toEqual([2, 3]);
				});
			}

			test("the command kept by a refusal is deleted before an applied invitation is handed over", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const { inner, store } = slowStore();
				const handedAfter: string[][] = [];
				const { runner, client } = setup({
					store,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
					extra: {
						retryCommands,
						onInvitationIssued: () => {
							handedAfter.push([...calls]);
							return undefined;
						},
					},
				});
				const sent = runner.submit(scope, invite);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const refused = runner.submit(scope, invite);
				await until(() => client.sent.length === 2);
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save"]);
				first.resolve({
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				});
				expect(await sent).toMatchObject({ status: "applied" });
				expect(handedAfter).toEqual([["save", "save", "delete"]]);
				expect(calls).toEqual(["save", "save", "delete"]);
			});

			test("an abandonment ends the fault of a retry that claimed the record while it waited", async () => {
				const { inner, store, hook } = slowStore();
				const { runner, client, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => crypto.randomUUID(),
					answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
				});
				const id = intentOf(await runner.submit(scope, grant));
				const transition = holdNext(hook, "before");
				const abandoned = runner.abandon(scope, project, id);
				await transition.reached;
				const { permissions } = client;
				client.permissions = async (input) => {
					// The claim is stored, and then nothing can be.
					hook.after = () => {
						hook.before = fail;
					};
					return permissions(input);
				};
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "storage_fault" });
				expect(await registry.get(id)).toMatchObject({ status: "pending", attempts: 2 });
				transition.gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ status: "abandoned" });
				expect(await registry.get(id)).toMatchObject({ status: "abandoned", attempts: 2 });
				// Another tab releases it.
				await inner.update(id, () => null);
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			for (const earlier of ["applied", "undone"] as const) {
				test(`a later attempt restored while an earlier one is ${earlier} gets its command back`, async () => {
					const { inner, store, hook } = slowStore();
					const [first, second] = timeouts();
					const keys = ["one-key", "one-key", "other-key"];
					let active = true;
					const undone = earlier === "undone";
					const refused = { ok: false, code: "FORBIDDEN" } as const;
					const { runner, client, clock } = setup({
						store,
						retryWindow: window,
						newKey: () => keys.shift() ?? "late-key",
						answers: undone ? [second.promise, refused] : [first.promise, second.promise, refused],
						extra: { isActive: () => active },
					});
					const admission = undone ? holdNext(hook, "after") : undefined;
					const ended = runner.submit(scope, grant);
					if (admission === undefined) await until(() => client.sent.length === 1);
					else await admission.reached;
					const [[id]] = (await inner.entries()) as [[string, string]];
					const gone = async () => {
						await inner.update(id, () => null);
						clock.now += 1_000;
					};
					await gone();
					const later = runner.submit(scope, grant);
					await until(() => client.sent.length === (undone ? 1 : 2));
					await gone();
					// With another key, so that the page holds the command for neither of the two any more.
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "not_applied" });
					const restoration = holdNext(hook, "before");
					second.reject(httpError(0, "TIMEOUT"));
					await restoration.reached;
					if (undone) active = false;
					admission?.gate.resolve(undefined);
					first.resolve(APPLIED);
					expect(await ended).toMatchObject({ status: undone ? "blocked" : "applied" });
					active = true;
					restoration.gate.resolve(undefined);
					expect(await later).toMatchObject({ status: "unknown" });
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				});
			}

			test("a delete owed for a resolved attempt keeps what was saved for its key since", async () => {
				const deletes: (readonly [string, number | undefined])[] = [];
				let mark = 0;
				const extra = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
					hasSaveStore: () => true,
					hasLoadStore: () => false,
					hasDeleteStore: () => true,
					mark: () => mark,
					save: () => {
						mark += 1;
						return true;
					},
					load: () => undefined,
					delete: (_id, key, _cleared, own) => void deletes.push([key, own]),
				});
				const made = await undoFailed(
					{
						...extra,
						resolveOutcome: () => {
							// The runner of another client saves the command under the same key.
							mark = 5;
							return "applied";
						},
					},
					false,
				);
				await made.timeOut(false);
				const { runner, inner, hook, id, sentKey } = made;
				expect(mark).toBe(1);
				// As above: the recovery fails, the settlement does not, and the undo it repeats fails.
				hook.before = () => {
					hook.before = () => {
						hook.before = fail;
					};
					return fail();
				};
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(deletes).toEqual([]);
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
				expect(deletes).toEqual([[sentKey, 1]]);
				expect(await inner.entries()).toEqual([]);
			});

			test("an attempt released while in flight is forgotten once its request ends", async () => {
				const { extra, retired } = givenLater();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					...extra,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, inner, sent, id } = made;
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "abandoned",
				}));
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				expect(retired).toEqual([]);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			test("an applied attempt whose record may still be stored is not forgotten once its request ends", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					...extra,
					resolveOutcome: () => "applied",
				});
				const { runner, hook, sent, id } = made;
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(retired).toEqual([]);
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			/** A retry is sent up to just before `start + DAY`, and not from then on. */
			async function expectWindowFrom(
				{ runner, client, clock }: Pick<ReturnType<typeof setup>, "runner" | "client" | "clock">,
				id: string,
				start: number,
			) {
				const before = client.sent.length;
				clock.now = start + DAY;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, status: "unknown", retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				expect(client.sent).toHaveLength(before);
				clock.now = start + DAY - 1;
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(before + 1);
			}
			const abandonedByPeer = (registry: IntentRegistry, id: string) =>
				registry.transition(id, "one-key", (current) => ({ ...current, status: "abandoned" }));

			test("the first of three attempts bounds the retry window of the last one, also when it is answered after the second", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const answers = [first.promise, second.promise, third.promise];
				const made = await sentRepeatedly(3, answers);
				const { registry, inner, sent, sentAt, id } = made;
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
				expect(await inner.entries()).toEqual([]);
			});

			test("a success that waits for the store while its attempt is released leaves the retry window of a later one", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, hook, sent, sentAt, id } = made;
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				const settlement = holdNext(hook, "before");
				first.resolve(APPLIED);
				await settlement.reached;
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				settlement.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				await expectWindowFrom(made, id, sentAt[1] as number);
			});

			test("a release confirmed late keeps the retry window that a later applied attempt set since", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, hook, sent, sentAt, id } = made;
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				await made.send();
				await made.send();
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				// The released one changes nothing any more.
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[1] as number);
				expect(await made.inner.entries()).toEqual([]);
			});

			test("a success confirmed late bounds the retry window of a later attempt that timed out meanwhile", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], extra);
				const { registry, hook, sent, sentAt, id } = made;
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				deletion.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				// Other tabs know the window from the record alone.
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				// Nor is it forgotten that the command of the later one was never saved.
				expect(retired).toEqual([]);
				give();
				await expectWindowFrom(made, id, sentAt[0] as number);
				expect(deleted).toEqual([]);
				expect(retired).toEqual(["one-key"]);
			});

			test("a success confirmed late does not forget that the command of a later attempt, superseded and restored meanwhile, was never saved", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const { inner, store, hook } = slowStore();
				const [first] = timeouts();
				const keys = ["one-key", "one-key", "other-key"];
				const { runner, client } = setup({
					store,
					retryWindow: window,
					newKey: () => keys.shift() ?? "late-key",
					answers: [first.promise, httpError(0, "TIMEOUT"), { ok: false, code: "FORBIDDEN" }],
					extra: { ...extra, resolveOutcome: () => "not_applied" },
				});
				const sent = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				const id = intentOf(await runner.submit(scope, grant));
				const left = await inner.read(id);
				await inner.update(id, () => null);
				// With another key, so that the page holds the command for neither of the two any more.
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => left);
				deletion.gate.resolve(undefined);
				expect(await sent).toMatchObject({ status: "applied" });
				expect(retired).toEqual(["other-key"]);
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect([deleted, retired]).toEqual([[], ["other-key", "one-key"]]);
				expect(await inner.entries()).toEqual([]);
			});

			test("an applied attempt deletes its own record after an earlier applied one bounded it", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { registry, inner, sent, sentAt, id } = made;
				// As another tab leaves it that retried it and heard nothing.
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "unknown",
					attempts: 2,
				}));
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				second.resolve(ALREADY);
				const settled = await sent[1];
				expect(settled).toMatchObject({ status: "applied" });
				expect(settled).not.toHaveProperty("recordRetained");
				expect(await inner.entries()).toEqual([]);
			});

			test("a listing reports the retry window of an applied attempt that the store could not record", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, clock, registry, hook, sent, sentAt, id } = made;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[1] });
				clock.now = (sentAt[0] as number) + DAY;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
			});

			for (const fails of [false, true]) {
				test(`an attempt resolved as applied bounds the retry window of a later one that is stored${fails ? ", also when the store fails" : ""}`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						resolveOutcome,
					});
					const { runner, registry, hook, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const reconciling = runner.reconcile(scope, project, id);
					await asked;
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					if (fails) hook.before = fail;
					resolution.resolve("applied");
					expect(await reconciling).toMatchObject(
						fails
							? { status: "applied", code: "RESOLVED_APPLIED", recordRetained: true }
							: { status: "unknown", code: "RESOLUTION_STALE" },
					);
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						sentAt: sentAt[fails ? 1 : 0],
					});
					await expectWindowFrom(made, id, sentAt[0] as number);
				});
			}

			test("a faulted attempt resolved as applied bounds the retry window of a later one in flight", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], { resolveOutcome });
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				// The recovery fails too, so the resolver is asked about the fault.
				hook.before = fail;
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				await made.send();
				await inner.update(id, () => null);
				resolution.resolve("applied");
				expect(await reconciling).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
			});

			for (const resolved of ["applied after its release", "not applied"] as const) {
				test(`an attempt resolved as ${resolved} leaves the retry window of a later one`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						resolveOutcome,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const applied = resolved !== "not applied";
					if (applied) await abandonedByPeer(registry, id);
					const reconciling = runner.reconcile(scope, project, id);
					await asked;
					if (applied)
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					resolution.resolve(applied ? "applied" : "not_applied");
					expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
					await expectWindowFrom(made, id, sentAt[1] as number);
				});
			}

			for (const ending of [
				"undone",
				"undone although the store fails",
				"refused",
				"applied",
			] as const) {
				test(`a submission that a registry without the hook confirms after a later one of the same instant leaves that one's record when it is ${ending}`, async () => {
					const { inner, store, hook } = slowStore();
					const [first, second] = timeouts();
					let active = true;
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise, second.promise],
					});
					const { client } = made;
					const runner = withoutHook(made, { isActive: () => active });
					const admission = holdNext(hook, "after");
					const delayed = runner.submit(scope, grant);
					await admission.reached;
					const [[id, written]] = (await inner.entries()) as [[string, string]];
					await inner.update(id, () => null);
					const later = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					expect(await inner.read(id)).toBe(written);
					if (ending === "undone" || ending === "undone although the store fails") {
						active = false;
						if (ending !== "undone") hook.before = fail;
						admission.gate.resolve(undefined);
						expect(await delayed).toMatchObject({ status: "blocked", reason: "SCOPE_CHANGED" });
						active = true;
						expect(await inner.read(id)).toBe(written);
						first.resolve(APPLIED);
						const settled = await later;
						expect(settled).toMatchObject({ status: "applied" });
						expect(settled).not.toHaveProperty("recordRetained");
						expect(client.sent).toHaveLength(1);
					} else {
						second.resolve(ending === "applied" ? APPLIED : { ok: false, code: "FORBIDDEN" });
						admission.gate.resolve(undefined);
						expect(await delayed).toMatchObject(
							ending === "applied"
								? { status: "applied", recordRetained: true }
								: { status: "unknown", code: "FORBIDDEN", concurrentAttempt: true },
						);
						expect(await made.registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
						first.reject(httpError(0, "TIMEOUT"));
						expect(await later).toMatchObject({ status: "unknown" });
						// Also once its key is known to be applied: it was answered, so the record is not `pending` any more.
						expect(await made.registry.get(id)).toMatchObject({ status: "unknown" });
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					}
					expect(await inner.entries()).toEqual([]);
				});
			}

			/** Its own inverse. */
			const renamed = (id: string) => [...id].reverse().join("");
			/** An application's registry that passes no hook on, and answers with intent ids of its own. `mapId` is its own inverse. */
			function withOwnIds(registry: IntentRegistry, mapId = renamed): IntentRegistry {
				const rename = <T extends { readonly intentId: string }>(record: T): T => ({
					...record,
					intentId: mapId(record.intentId),
				});
				return {
					...registry,
					begin: async (input) => {
						const { scope: from } = input;
						const begun = await registry.begin(
							"projected" in input
								? { scope: from, projected: input.projected }
								: { scope: from, command: input.command },
						);
						return { ...begun, record: rename(begun.record) };
					},
					get: async (id) => {
						const record = await registry.get(mapId(id));
						return record === undefined ? undefined : rename(record);
					},
					transition: async (id, key, change) => {
						const result = await registry.transition(mapId(id), key, (current) => {
							const next = change(rename(current));
							return next === undefined || next === null ? next : rename(next);
						});
						const { record } = result;
						return { ...result, record: record === undefined ? undefined : rename(record) };
					},
					list: async (from, resource) => (await registry.list(from, resource)).map(rename),
					preserve: async (record, at) => {
						const kept = await registry.preserve(rename(record), at);
						return { ...kept, record: rename(kept.record) };
					},
				};
			}

			test("a refusal leaves the record of a submission whose registry still answers and uses its own intent ids", async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [APPLIED, first.promise, second.promise],
				});
				const { client, clock, registry } = made;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: withOwnIds(registry),
				});
				// From this answer on the runner knows of those ids.
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				const [[id, written]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const unannounced = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await unannounced.reached;
				expect(await inner.read(id)).toBe(written);
				first.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await earlier).toMatchObject({
					status: "unknown",
					code: "FORBIDDEN",
					concurrentAttempt: true,
				});
				expect(await registry.get(id)).toMatchObject({ status: "unknown" });
				unannounced.gate.resolve(undefined);
				await until(() => client.sent.length === 3);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown", intentId: renamed(id) });
				expect(await registry.get(id)).toMatchObject({ status: "unknown" });
			});

			test("a retry whose claim is confirmed only after a replacement was admitted and undone is not sent", async () => {
				const { inner, store, hook } = slowStore();
				let active = true;
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT")],
					extra: { isActive: () => active },
				});
				const id = intentOf(await runner.submit(scope, grant));
				const claim = holdNext(hook, "after");
				const retried = runner.retry(scope, project, id);
				await claim.reached;
				await inner.update(id, () => null);
				clock.now += 1_000;
				const admission = holdNext(hook, "after");
				const replaced = runner.submit(scope, grant);
				await admission.reached;
				active = false;
				admission.gate.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				active = true;
				expect(await inner.entries()).toEqual([]);
				claim.gate.resolve(undefined);
				expect(await retried).toEqual({ status: "blocked", reason: "NOT_FOUND" });
				expect(client.sent).toHaveLength(1);
				expect(await inner.entries()).toEqual([]);
			});

			test("a retry that finds a replacement with another key in flight is in flight too", async () => {
				const { inner, store, hook } = slowStore();
				const second = deferred<WireMutationResult>();
				const { runner, client } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT"), second.promise],
				});
				const id = intentOf(await runner.submit(scope, grant));
				const claim = holdNext(hook, "before");
				const retried = runner.retry(scope, project, id);
				await claim.reached;
				await inner.update(id, () => null);
				const replaced = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				const before = await inner.read(id);
				claim.gate.resolve(undefined);
				expect(await retried).toEqual(inFlight);
				expect(await inner.read(id)).toBe(before);
				second.resolve(APPLIED);
				expect(await replaced).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});

			test("a retry is sent when a replacement ended before its claim and a peer restored the record", async () => {
				const { inner, store } = slowStore();
				const { runner, client } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT")],
				});
				const id = intentOf(await runner.submit(scope, grant));
				const stored = await inner.read(id);
				const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
				const { permissions } = client;
				client.permissions = async (input) => {
					reached.resolve(undefined);
					await gate.promise;
					return permissions(input);
				};
				const retried = runner.retry(scope, project, id);
				await reached.promise;
				await inner.update(id, () => null);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				await inner.update(id, () => stored);
				gate.resolve(undefined);
				expect(await retried).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
				expect(keyOf(client.sent[2])).toBe(keyOf(client.sent[0]));
				expect(await inner.entries()).toEqual([]);
			});

			for (const saving of [false, true]) {
				test(`a refusal confirmed late keeps the command of an attempt that timed out meanwhile, ${saving ? "saved and in the page" : "without a command store"}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const answers = [first.promise, second.promise];
					const made = await sentRepeatedly(2, answers, saving ? { retryCommands } : {});
					const { runner, client, registry, inner, hook, sent, sentAt, id } = made;
					const deletion = holdNext(hook, "after");
					second.resolve({ ok: false, code: "FORBIDDEN" });
					await deletion.reached;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					expect(calls).toEqual(saving ? ["save", "save"] : []);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(3);
					expect(calls).toEqual(saving ? ["save", "save", "delete"] : []);
					expect(await inner.entries()).toEqual([]);
				});
			}

			test("a refusal confirmed late keeps the command of a later attempt that was superseded and restored meanwhile", async () => {
				const { calls, retryCommands } = loggedCommands();
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const keys = ["one-key", "one-key", "other-key"];
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => keys.shift() ?? "late-key",
					answers: [first.promise, second.promise, third.promise],
					extra: { retryCommands },
				});
				const refused = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const deletion = holdNext(hook, "after");
				first.resolve({ ok: false, code: "FORBIDDEN" });
				await deletion.reached;
				const gone = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
				};
				await gone();
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await gone();
				// With another key, so that the page holds the command for that one alone.
				const last = runner.submit(scope, grant);
				await until(() => client.sent.length === 3);
				await gone();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				deletion.gate.resolve(undefined);
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				third.reject(httpError(0, "TIMEOUT"));
				expect(await last).toMatchObject({ status: "unknown", concurrentAttempt: true });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(calls).toEqual(["save", "save", "save", "delete"]);
			});

			for (const left of [
				"finds a peer's record with another key",
				"finds a record a peer abandoned",
				"cannot reach the store",
			] as const) {
				for (const saving of [true, false]) {
					test(`a success after a refusal with its key that ${left} forgets nothing ${saving ? "that is saved" : "of a command never saved"}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const { extra, deleted, retired, give } = givenLater();
						const [first, second] = timeouts();
						const answers = [first.promise, second.promise];
						const made = await sentRepeatedly(2, answers, saving ? { retryCommands } : extra);
						const { registry, inner, hook, sent, id } = made;
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						second.resolve({ ok: false, code: "FORBIDDEN" });
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						expect(await inner.entries()).toEqual([]);
						give();
						if (left === "cannot reach the store") hook.before = fail;
						else {
							const peer = left.endsWith("abandoned")
								? { status: "abandoned" as const }
								: { idempotencyKey: "peer-key" };
							await inner.update(id, () => serializeIntentRecord({ ...record, ...peer }));
						}
						first.resolve(APPLIED);
						expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
						expect(calls).toEqual(saving ? ["save", "save"] : []);
						expect([deleted, retired]).toEqual([[], []]);
					});
				}
			}

			test("the command kept by a refusal is deleted before an applied invitation whose answer still names the refused record is handed over", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const { inner, store, hook } = slowStore();
				const handedAfter: string[][] = [];
				const { runner, client } = setup({
					store,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
					extra: {
						retryCommands,
						onInvitationIssued: () => {
							handedAfter.push([...calls]);
							return undefined;
						},
					},
				});
				const sent = runner.submit(scope, invite);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const refused = runner.submit(scope, invite);
				await until(() => client.sent.length === 2);
				const settlement = holdNext(hook, "after");
				first.resolve({
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				});
				await settlement.reached;
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				expect(calls).toEqual(["save", "save"]);
				settlement.gate.resolve(undefined);
				const settled = await sent;
				expect(settled).toMatchObject({ status: "applied" });
				// The refusal confirmed that nothing is stored any more.
				expect(settled).not.toHaveProperty("recordRetained");
				expect(handedAfter).toEqual([["save", "save", "delete"]]);
				expect(calls).toEqual(["save", "save", "delete"]);
			});

			for (const confirmed of ["before", "after"] as const) {
				test(`an applied attempt does not forget what an attempt restored since its key was gone needs, when that is confirmed ${confirmed} the restoration`, async () => {
					const { extra, retired, give, deleted } = givenLater();
					const [first, second] = timeouts();
					let active = true;
					const made = await sentRepeatedly(2, [first.promise, second.promise], {
						...extra,
						isActive: () => active,
						resolveOutcome: () => "applied",
					});
					const { runner, inner, hook, sent, id } = made;
					// A third one is stopped, and its undo confirms that nothing is stored.
					await made.gone();
					const admission = holdNext(hook, "after");
					const stopped = runner.submit(scope, grant);
					await admission.reached;
					await inner.update(id, () => null);
					active = false;
					const undo = holdNext(hook, "after");
					admission.gate.resolve(undefined);
					await undo.reached;
					active = true;
					const confirm = async () => {
						undo.gate.resolve(undefined);
						expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
					};
					if (confirmed === "before") await confirm();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					if (confirmed === "after") await confirm();
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(retired).toEqual([]);
					give();
					expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
					expect([deleted, retired]).toEqual([[], ["one-key"]]);
				});
			}

			test("an undo confirmed late does not forget that the command of a later attempt was never saved", async () => {
				const { extra, retired, give, deleted } = givenLater();
				const { inner, store, hook } = slowStore();
				let active = true;
				const { runner } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT")],
					extra: { ...extra, isActive: () => active, resolveOutcome: () => "applied" },
				});
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				active = false;
				const undo = holdNext(hook, "after");
				admission.gate.resolve(undefined);
				await undo.reached;
				active = true;
				const later = await runner.submit(scope, grant);
				expect(later).toMatchObject({ status: "unknown" });
				undo.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(retired).toEqual([]);
				give();
				expect(await runner.reconcile(scope, project, intentOf(later))).toMatchObject({
					status: "applied",
				});
				expect([deleted, retired]).toEqual([[], ["one-key"]]);
				expect(await inner.entries()).toEqual([]);
			});

			test("a faulted attempt resolved as applied while the store fails bounds the retry window of a later one that timed out before", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { extra, saved } = savedInOrder();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], {
					...extra,
					resolveOutcome,
				});
				const { runner, client, clock, registry, hook, sent, sentAt, id } = made;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				// Neither the recovery nor the read finds what is stored, so the resolver is asked about the fault.
				hook.before = fail;
				hook.read = fail;
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				hook.before = fail;
				resolution.resolve("applied");
				expect(await reconciling).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				clock.now = (sentAt[0] as number) + DAY;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				expect(client.sent).toHaveLength(2);
				clock.now -= 1;
				// The later one keeps its command, in the page and in the application's store.
				expect(saved).toContain(2);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
			});

			test("a faulted attempt resolved as applied deletes only what was saved up to its own save", async () => {
				const { extra, saved } = savedInOrder();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					...extra,
					resolveOutcome: () => "applied",
				});
				const { runner, client, clock, registry, hook, sent, sentAt, id } = made;
				await made.gone();
				// The runner of another client, with the same stores.
				const other = createSharingMutationRunner({
					...extra,
					client,
					registry,
					now: () => clock.now,
				});
				const later = other.submit(scope, grant);
				await until(() => client.sent.length === 2);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				expect(saved).toEqual([1, 2]);
				const reconciling = (async () => {
					hook.before = async () => {
						// The recovery fails, and so does the settlement, after a read that finds nothing.
						hook.before = fail;
						hook.read = fail;
						throw new Error("store down");
					};
					return runner.reconcile(scope, project, id);
				})();
				expect(await reconciling).toMatchObject({ status: "applied", recordRetained: true });
				expect(saved).toEqual([2]);
				expect(await registry.get(id)).toMatchObject({
					status: "unknown",
					sentAt: (sentAt[0] as number) + 1_000,
				});
				expect(await other.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(saved).toEqual([]);
			});

			test("the first of three attempts bounds the last one also when it times out after the second was applied", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const made = await sentRepeatedly(3, [first.promise, second.promise, third.promise]);
				const { registry, sent, sentAt, id } = made;
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
			});

			for (const failsAgain of [false, true]) {
				test(`an attempt that times out bounds the record that a later applied one left when the store failed${failsAgain ? ", also when it fails again" : ""}`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise]);
					const { runner, client, clock, registry, hook, sent, sentAt, id } = made;
					hook.before = fail;
					second.resolve(ALREADY);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					if (failsAgain) hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					if (!failsAgain) {
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							sentAt: sentAt[0],
						});
						return expectWindowFrom(made, id, sentAt[0] as number);
					}
					expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[1] });
					clock.now = (sentAt[0] as number) + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(2);
				});
			}

			test("an applied submission that a registry without the hook confirms after a later one leaves the record of that one, which timed out before", async () => {
				const { inner, store, hook } = slowStore();
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
				});
				const { client, registry } = made;
				const runner = withoutHook(made, { retryCommands });
				const admission = holdNext(hook, "after");
				const delayed = runner.submit(scope, grant);
				await admission.reached;
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				first.reject(httpError(0, "TIMEOUT"));
				// The registry has not answered the delayed one yet.
				expect(await later).toMatchObject({ status: "unknown" });
				const left = await registry.get(id);
				expect(left).toMatchObject({ status: "unknown" });
				second.resolve(APPLIED);
				admission.gate.resolve(undefined);
				expect(await delayed).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toEqual(left);
				expect(calls).toEqual(["save", "save"]);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(calls).toEqual(["save", "save", "delete"]);
				expect(await inner.entries()).toEqual([]);
			});

			test("every method finds an intent in flight while a registry that uses its own intent ids still answers", async () => {
				const { store, hook } = slowStore();
				const made = setup({ store, retryWindow: window, answers: [httpError(0, "TIMEOUT")] });
				const { client, clock } = made;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: withOwnIds(made.registry),
					resolveOutcome: () => "applied",
				});
				const id = intentOf(await runner.submit(scope, grant));
				expect(await made.registry.get(id)).toBeUndefined();
				// This one has read the record already when the submission below starts.
				const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
				const { permissions } = client;
				client.permissions = async (input) => {
					reached.resolve(undefined);
					await gate.promise;
					return permissions(input);
				};
				const waiting = runner.retry(scope, project, id);
				await reached.promise;
				const admission = holdNext(hook, "after");
				const again = runner.submit(scope, grant);
				await admission.reached;
				gate.resolve(undefined);
				expect(await waiting).toMatchObject(inFlight);
				for (const method of ["retry", "reconcile", "abandon"] as const)
					expect(await runner[method](scope, project, id)).toMatchObject(inFlight);
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, status: "unknown", inFlight: true, retryBlocked: "IN_FLIGHT" },
				]);
				admission.gate.resolve(undefined);
				expect(await again).toMatchObject({ reason: "UNRESOLVED_INTENT", intentId: id });
				expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
				expect(client.sent).toHaveLength(1);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
			});

			test("a retry whose claim is confirmed only after a submission replaced it is not sent, also when a peer changed that one before its own answer", async () => {
				const { inner, store, hook } = slowStore();
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT")],
				});
				const id = intentOf(await runner.submit(scope, grant));
				const claim = holdNext(hook, "after");
				const retried = runner.retry(scope, project, id);
				await claim.reached;
				await inner.update(id, () => null);
				clock.now += 1_000;
				hook.readBack = true;
				hook.after = async () => {
					const written = await registry.get(id);
					if (written === undefined) throw new Error("no record");
					const changed = serializeIntentRecord({ ...written, status: "unknown", attempts: 2 });
					await inner.update(id, () => changed);
				};
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				delete hook.readBack;
				const left = await inner.read(id);
				claim.gate.resolve(undefined);
				expect(await retried).toEqual({ status: "blocked", reason: "NOT_FOUND" });
				expect(client.sent).toHaveLength(1);
				expect(await inner.read(id)).toBe(left);
			});

			test("a retry whose record is gone once the store runs its claim reports the fault of another call meanwhile", async () => {
				const { inner, store, hook } = slowStore();
				const second = deferred<WireMutationResult>();
				const { runner, client } = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT"), second.promise],
				});
				const id = intentOf(await runner.submit(scope, grant));
				const other = runner.submit(scope, { ...grant, role: "editor" });
				await until(() => client.sent.length === 2);
				const claim = holdNext(hook, "before");
				const retried = runner.retry(scope, project, id);
				await claim.reached;
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await other).toMatchObject({ status: "storage_fault" });
				await inner.update(id, () => null);
				claim.gate.resolve(undefined);
				expect(await retried).toEqual(faultBlocked);
				expect(client.sent).toHaveLength(2);
			});

			test("an applied attempt does not forget what a later one, stored as unknown before the release of the applied one was confirmed, needs", async () => {
				const { extra, deleted, retired, give } = givenLater();
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const keys = ["one-key", "one-key", "other-key"];
				const { runner, client, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => keys.shift() ?? "late-key",
					answers: [first.promise, second.promise, { ok: false, code: "FORBIDDEN" }],
					extra: {
						...extra,
						acknowledgeDuplicateRisk: () => true,
						resolveOutcome: () => "applied",
					},
				});
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				const left = await inner.read(id);
				expect(left).not.toBeNull();
				await inner.update(id, () => null);
				// With another key, so that the page holds the command for the stored one no more.
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => left);
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				first.resolve(APPLIED);
				expect(await earlier).toMatchObject({ status: "applied", recordRetained: true });
				expect(retired).toEqual(["other-key"]);
				give();
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect([deleted, retired]).toEqual([[], ["other-key", "one-key"]]);
			});

			for (const fails of [false, true]) {
				test(`an attempt that a registry which does not wait restored during its release ${fails ? "stays stored once the release fails" : "is removed again once the release is confirmed"}`, async () => {
					const { inner, store, hook } = slowStore();
					const [first] = timeouts();
					const { client, clock, registry } = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise],
					});
					const runner = createSharingMutationRunner({
						client,
						now: () => clock.now,
						// An application's own, whose copy of the record no longer tells it to wait.
						registry: {
							...registry,
							preserve: (record, at) => registry.preserve({ ...record }, at),
						},
						acknowledgeDuplicateRisk: () => true,
					});
					const sentAt = clock.now;
					const sent = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[id]] = (await inner.entries()) as [[string, string]];
					const preservation = holdNext(hook, "before");
					first.reject(httpError(0, "TIMEOUT"));
					await preservation.reached;
					await abandonedByPeer(registry, id);
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					const settled = settlementOf(sent);
					preservation.gate.resolve(undefined);
					await until(async () => (await inner.entries()).length === 1);
					await new Promise((resolve) => setTimeout(resolve, 5));
					expect(settled()).toBe(false);
					if (fails) deletion.gate.reject(new Error("store down"));
					else deletion.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: fails ? "unavailable" : "released" });
					expect(await sent).toMatchObject({ status: "unknown", concurrentAttempt: true });
					if (fails) {
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt });
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
						});
						expect(client.sent).toHaveLength(1);
						return;
					}
					expect(await inner.entries()).toEqual([]);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(2);
				});
			}

			/** Tells whether `outcome` has settled by now. */
			function settlementOf(outcome: Promise<unknown> | undefined): () => boolean {
				if (outcome === undefined) throw new Error("not sent");
				let settled = false;
				const note = () => {
					settled = true;
				};
				void outcome.then(note, note);
				return () => settled;
			}

			/** `one-key` was sent, abandoned and released: the store has deleted it, but not said so yet. */
			async function releasing(
				answers: Promise<WireMutationResult>[],
				abandon: (made: Awaited<ReturnType<typeof sentRepeatedly>>) => Promise<unknown> = (made) =>
					abandonedByPeer(made.registry, made.id),
			) {
				const made = await sentRepeatedly(1, answers, { acknowledgeDuplicateRisk: () => true });
				const { runner, hook, id } = made;
				await abandon(made);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				/** `sent[1]` is still stored, and could no longer be retried if the released one counted. */
				const expectBoundByFirst = async () => {
					const at = made.clock.now;
					made.clock.now = (made.sentAt[0] as number) + DAY;
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ retryBlocked: "RETRY_WINDOW_EXPIRED" },
					]);
					made.clock.now = at;
				};
				const confirm = async (fails: boolean) => {
					if (fails) deletion.gate.reject(new Error("store down"));
					else deletion.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: fails ? "unavailable" : "released" });
				};
				return { ...made, expectBoundByFirst, confirm };
			}

			/** For `releasing`: the attempt times out, and its preservation waits for the store since before that. */
			function timedOutThenAbandoned(first: { readonly reject: (error: Error) => void }) {
				const gate = deferred<undefined>();
				return {
					preservation: { gate },
					abandon: async (made: Awaited<ReturnType<typeof sentRepeatedly>>) => {
						const held = holdNext(made.hook, "before");
						void gate.promise.then(held.gate.resolve, held.gate.reject);
						first.reject(httpError(0, "TIMEOUT"));
						await held.reached;
						await abandonedByPeer(made.registry, made.id);
					},
				};
			}

			for (const fails of [false, true]) {
				const release = `a release that ${fails ? "fails" : "is confirmed"} late`;
				for (const ends of ["before", "after"] as const) {
					test(`${release} ${fails ? "leaves the released attempt's retry window to" : "frees"} a later one that timed out ${ends} the released one was applied`, async () => {
						const [first, second] = timeouts();
						const made = await releasing([first.promise, second.promise]);
						const { registry, sent, sentAt, id } = made;
						await made.send();
						const apply = async () => {
							first.resolve(APPLIED);
							expect(await sent[0]).toMatchObject({ status: "applied" });
						};
						if (ends === "after") await apply();
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						if (ends === "before") await apply();
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
						await made.expectBoundByFirst();
						await made.confirm(fails);
						const start = sentAt[fails ? 0 : 1] as number;
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
						await expectWindowFrom(made, id, start);
					});
				}

				test(`${release} ${fails ? "leaves" : "ends"} an attempt that times out meanwhile, and a later one ${fails ? "takes its retry window" : "keeps its own"}`, async () => {
					const [first, second] = timeouts();
					const made = await releasing([first.promise, second.promise]);
					const { runner, registry, sent, sentAt, id } = made;
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					first.reject(httpError(0, "TIMEOUT"));
					await new Promise((resolve) => setTimeout(resolve, 5));
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
					// The released one waits for the release, and nothing is retried before.
					expect(await runner.retry(scope, project, id)).toMatchObject(inFlight);
					await made.confirm(fails);
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const start = sentAt[fails ? 0 : 1] as number;
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					await expectWindowFrom(made, id, start);
				});
			}

			test("a retry sent while a release is not confirmed does not take the released attempt's retry window for good", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const made = await releasing([first.promise, second.promise, third.promise]);
				const { runner, client, registry, sent, sentAt, id } = made;
				await made.send();
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const retried = runner.retry(scope, project, id);
				await until(() => client.sent.length === 3);
				expect(await registry.get(id)).toMatchObject({ status: "pending", sentAt: sentAt[1] });
				third.reject(httpError(0, "TIMEOUT"));
				expect(await retried).toMatchObject({ status: "unknown" });
				await made.expectBoundByFirst();
				await made.confirm(false);
				await expectWindowFrom(made, id, sentAt[1] as number);
			});

			test("a later attempt that lost its fence together with one whose release is not confirmed keeps its own retry window", async () => {
				const [first, second] = timeouts();
				const { abandon, preservation } = timedOutThenAbandoned(first);
				const made = await releasing([first.promise, second.promise], abandon);
				const { runner, registry, hook, sent, sentAt, id } = made;
				await made.send();
				preservation.gate.reject(new Error("store down"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				await made.confirm(false);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				await expectWindowFrom(made, id, sentAt[1] as number);
			});

			test("a released attempt resolved as applied before its release is confirmed leaves the retry window of a later one", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					resolveOutcome,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				await abandonedByPeer(registry, id);
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				resolution.resolve("applied");
				expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				await expectWindowFrom(made, id, sentAt[1] as number);
			});

			test("a release that the store runs again, and that then deletes nothing, leaves the retry window of its attempt to a later one", async () => {
				const { inner, store } = slowStore();
				const [first, second] = timeouts();
				const [ran, again] = [deferred<undefined>(), deferred<undefined>()];
				let releasing = false;
				const made = setup({
					store: {
						...store,
						async update(id, change) {
							if (releasing) {
								releasing = false;
								// An optimistic store, whose first write loses.
								change(await inner.read(id));
								ran.resolve(undefined);
								await again.promise;
							}
							return store.update(id, change);
						},
					},
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
					extra: { acknowledgeDuplicateRisk: () => true },
				});
				const { runner, client, clock, registry } = made;
				const start = clock.now;
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await abandonedByPeer(registry, id);
				releasing = true;
				const released = runner.release(scope, project, id);
				await ran.promise;
				await inner.update(id, () => null);
				clock.now += 1_000;
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				first.resolve(APPLIED);
				expect(await earlier).toMatchObject({ status: "applied" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start + 1_000 });
				again.resolve(undefined);
				expect(await released).toMatchObject({ reason: "ACKNOWLEDGEMENT_REQUIRED" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
				await expectWindowFrom(made, id, start);
			});

			test("an abandonment leaves the record of a submission whose intent could not be identified before its registry answers", async () => {
				const made = setup({ retryWindow: window });
				const { client, clock, registry } = made;
				const [asked, create, created, answer] = [
					deferred<undefined>(),
					deferred<undefined>(),
					deferred<string>(),
					deferred<undefined>(),
				];
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: {
						...registry,
						begin: async () => {
							asked.resolve(undefined);
							await create.promise;
							const begun = await registry.begin({ scope, command: grant });
							created.resolve(begun.record.intentId);
							await answer.promise;
							return begun;
						},
					},
				});
				const { submitted } = await withoutGlobal("crypto", async () => {
					const started = runner.submit(scope, grant);
					await asked.promise;
					return { submitted: started };
				});
				create.resolve(undefined);
				const id = await created.promise;
				expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
				expect(await registry.get(id)).toMatchObject({ status: "pending" });
				answer.resolve(undefined);
				expect(await submitted).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(1);
			});

			for (const order of [
				[0, 1],
				[1, 0],
			] as const) {
				test(`a release confirmed late forgets the retry window of the released attempt alone, applied ${order[0] === 0 ? "before" : "after"} a later one`, async () => {
					const [first, second] = timeouts();
					const third = deferred<WireMutationResult>();
					const made = await releasing([first.promise, second.promise, third.promise]);
					const { registry, sent, sentAt, id } = made;
					await made.send();
					await made.send();
					for (const index of order) {
						[first, second][index]?.resolve(APPLIED);
						expect(await sent[index]).toMatchObject({ status: "applied", recordRetained: true });
					}
					await made.confirm(false);
					third.reject(httpError(0, "TIMEOUT"));
					expect(await sent[2]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
					await expectWindowFrom(made, id, sentAt[1] as number);
				});
			}

			for (const confirmed of ["refusal", "success"] as const) {
				test(`an attempt restored while a success and a refusal with its key wait for the store keeps its command, when the ${confirmed} is confirmed first`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const third = deferred<WireMutationResult>();
					const answers = [first.promise, second.promise, third.promise];
					const made = await sentRepeatedly(3, answers, { retryCommands });
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					const refusal = holdNext(hook, "after");
					third.resolve({ ok: false, code: "FORBIDDEN" });
					await refusal.reached;
					const settlement = holdNext(hook, "after");
					first.resolve(APPLIED);
					await settlement.reached;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					const refuse = async () => {
						refusal.gate.resolve(undefined);
						expect(await sent[2]).toMatchObject({ status: "not_applied" });
					};
					if (confirmed === "refusal") await refuse();
					settlement.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied" });
					if (confirmed === "success") await refuse();
					expect(calls).toEqual(["save", "save", "save"]);
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(calls).toEqual(["save", "save", "save", "delete"]);
					expect(await inner.entries()).toEqual([]);
				});
			}

			/** Nothing of the command is held any more, here or in `calls`, although a peer brings `record` back. */
			async function expectForgotten(
				{ runner }: Pick<ReturnType<typeof setup>, "runner">,
				inner: IntentStore,
				id: string,
				record: string,
			) {
				await inner.update(id, () => record);
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
			}

			for (const saving of [true, false]) {
				test(`a success confirmed late forgets a later attempt that was admitted and refused meanwhile, ${saving ? "saved" : "never saved"}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const { extra, deleted, retired, give } = givenLater();
					const [first, second] = timeouts();
					const { inner, store, hook } = slowStore();
					const handedAfter: string[][] = [];
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise, second.promise],
						extra: {
							...(saving ? { retryCommands } : extra),
							onInvitationIssued: () => {
								handedAfter.push([...calls, ...retired]);
								return undefined;
							},
						},
					});
					const { runner, client, clock } = made;
					const sent = runner.submit(scope, invite);
					await until(() => client.sent.length === 1);
					const settlement = holdNext(hook, "after");
					first.resolve({
						ok: true,
						code: "APPLIED",
						sharingRevision: "3",
						invitation: { id: "inv_1", token: "tok_SECRET" },
					});
					await settlement.reached;
					clock.now += 1_000;
					const refused = runner.submit(scope, invite);
					await until(() => client.sent.length === 2);
					const [[id, written]] = (await inner.entries()) as [[string, string]];
					second.resolve({ ok: false, code: "FORBIDDEN" });
					expect(await refused).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual(saving ? ["save", "save"] : []);
					expect(retired).toEqual([]);
					settlement.gate.resolve(undefined);
					const settled = await sent;
					expect(settled).toMatchObject({ status: "applied" });
					expect(settled).not.toHaveProperty("recordRetained");
					const forgotten = saving ? ["save", "save", "delete"] : ["one-key"];
					expect(handedAfter).toEqual([forgotten]);
					expect([...calls, ...retired]).toEqual(forgotten);
					give();
					// The later record alone counts for the window: the horizon of the applied one is gone too.
					// Its record was stored with that horizon, which is lifted here.
					const later = JSON.parse(written) as { createdAt: number; sentAt: number };
					expect(later.sentAt).toBe(later.createdAt - 1_000);
					const own = JSON.stringify({ ...later, sentAt: later.createdAt });
					clock.now = Date.parse("2026-01-01T00:00:00Z") + DAY;
					await expectForgotten(made, inner, id, own);
					expect(deleted).toEqual([]);
				});
			}

			test("a refusal confirmed after that of a later attempt still leaves both to be forgotten", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const zero = deferred<WireMutationResult>();
				const answers = [zero.promise, first.promise, second.promise];
				const made = await sentRepeatedly(2, answers, { retryCommands });
				const { inner, hook, sent, id } = made;
				const deletion = holdNext(hook, "after");
				first.resolve({ ok: false, code: "FORBIDDEN" });
				await deletion.reached;
				await made.send();
				const written = (await inner.read(id)) as string;
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				deletion.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				zero.resolve(APPLIED);
				const settled = await sent[0];
				expect(settled).toMatchObject({ status: "applied" });
				expect(settled).not.toHaveProperty("recordRetained");
				expect(calls).toEqual(["save", "save", "save", "delete"]);
				await expectForgotten(made, inner, id, written);
			});

			for (const peer of ["abandoned", "replaced"] as const) {
				for (const when of ["before the refusal deleted its own", "after that"] as const) {
					test(`a success that finds a record a peer ${peer} ${when} ${when === "after that" ? "keeps" : "forgets"} what the refused attempt left`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const answers = [first.promise, second.promise];
						const made = await sentRepeatedly(2, answers, { retryCommands });
						const { registry, inner, hook, sent, id } = made;
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const changed = serializeIntentRecord(
							peer === "abandoned"
								? { ...record, status: "abandoned" }
								: { ...record, idempotencyKey: "peer-key" },
						);
						const refusal = async () => {
							const deletion = holdNext(hook, "after");
							second.resolve({ ok: false, code: "FORBIDDEN" });
							await deletion.reached;
							return deletion.gate;
						};
						const settle = async () => {
							const settlement = holdNext(hook, "after");
							first.resolve(APPLIED);
							await settlement.reached;
							return settlement.gate;
						};
						const forgets = when !== "after that";
						const early = forgets ? undefined : await refusal();
						await inner.update(id, () => changed);
						const settling = await settle();
						if (forgets) await inner.update(id, () => serializeIntentRecord(record));
						const refusing = early ?? (await refusal());
						refusing.resolve(undefined);
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						settling.resolve(undefined);
						const settled = await sent[0];
						expect(settled).toMatchObject({ status: "applied" });
						if (forgets) {
							expect(settled).not.toHaveProperty("recordRetained");
							expect(calls).toEqual(["save", "save", "delete"]);
							expect(await inner.entries()).toEqual([]);
						} else {
							expect(settled).toHaveProperty("recordRetained", true);
							expect(calls).toEqual(["save", "save"]);
							expect(await inner.read(id)).toBe(changed);
						}
					});
				}
			}

			/** For `releasing`: the attempt has ended as unresolved, and this page abandoned it. */
			const abandonedHere =
				(first: { readonly reject: (error: Error) => void }) =>
				async ({ runner, sent, id }: Awaited<ReturnType<typeof sentRepeatedly>>) => {
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
				};

			for (const [release, fails, storeFails] of [
				["is confirmed", false, false],
				["fails", true, false],
				["fails, as does the store afterwards,", true, true],
			] as const) {
				test(`an abandoned attempt bounds a later one until its release ${release} and ${fails ? "from then on too" : "not from then on"}`, async () => {
					const [first, second] = timeouts();
					const made = await releasing([first.promise, second.promise], abandonedHere(first));
					const { registry, hook, sent, sentAt, id } = made;
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					// Only the page knows of it: the record of the later one would keep it for good.
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
					await made.expectBoundByFirst();
					if (storeFails) hook.before = fail;
					await made.confirm(fails);
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						sentAt: sentAt[fails && !storeFails ? 0 : 1],
					});
					await expectWindowFrom(made, id, sentAt[fails ? 0 : 1] as number);
				});
			}

			test("an abandoned attempt whose release failed bounds a later one submitted only after that", async () => {
				const [first, second] = timeouts();
				const made = await releasing([first.promise, second.promise], abandonedHere(first));
				const { registry, sent, sentAt, id } = made;
				await made.confirm(true);
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
			});

			test("an attempt whose release was confirmed leaves the retry window of a later one, although an overlapping release fails afterwards", async () => {
				const { inner, store } = slowStore();
				const [ran, again] = [deferred<undefined>(), deferred<undefined>()];
				let overlapping = false;
				const { runner, client, clock, registry } = setup({
					store: {
						...store,
						async update(id, change) {
							if (!overlapping) return store.update(id, change);
							overlapping = false;
							// An optimistic store, whose first write loses, and which then cannot be reached.
							change(await inner.read(id));
							ran.resolve(undefined);
							await again.promise;
							throw new Error("store down");
						},
					},
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
					extra: { acknowledgeDuplicateRisk: () => true },
				});
				const original = clock.now;
				const id = intentOf(await runner.submit(scope, grant));
				expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
				overlapping = true;
				const failing = runner.release(scope, project, id);
				await ran.promise;
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				clock.now += 1_000;
				const start = clock.now;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unknown" });
				// Already while the other release is still running.
				clock.now = original + DAY;
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).toMatchObject({ intentId: id, status: "unknown" });
				expect(listed).not.toHaveProperty("retryBlocked");
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "unknown" });
				expect(client.sent).toHaveLength(3);
				again.resolve(undefined);
				expect(await failing).toMatchObject({ status: "unavailable" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
				await expectWindowFrom({ runner, client, clock }, id, start);
			});

			for (const fails of [false, true]) {
				for (const throws of [false, true]) {
					test(`an attempt whose preservation reaches the store${throws ? ", which then throws," : ""} only after its release deleted the record ${fails ? "bounds a later one once the release fails" : "leaves a later one alone once the release is confirmed"}`, async () => {
						const [first, second] = timeouts();
						const { abandon, preservation } = timedOutThenAbandoned(first);
						const made = await releasing([first.promise, second.promise], abandon);
						const { registry, hook, sent, sentAt, id } = made;
						await made.send();
						if (throws) hook.after = fail;
						const settled = settlementOf(sent[0]);
						preservation.gate.resolve(undefined);
						await new Promise((resolve) => setTimeout(resolve, 5));
						const own = { status: "pending", sentAt: sentAt[1] };
						expect(await registry.get(id)).toMatchObject(own);
						expect(settled()).toBe(false);
						await made.confirm(fails);
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						expect(settled()).toBe(true);
						expect(await registry.get(id)).toMatchObject(
							fails ? { status: "unknown", sentAt: sentAt[0] } : own,
						);
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						await expectWindowFrom(made, id, sentAt[fails ? 0 : 1] as number);
					});
				}

				for (const when of ["before", "after"] as const) {
					test(`an attempt that times out ${when} its release deleted the record is ${fails ? "restored once the release fails" : "not restored once the release is confirmed"}`, async () => {
						const [first] = timeouts();
						const { abandon, preservation } = timedOutThenAbandoned(first);
						const made = await (when === "before"
							? releasing([first.promise], abandon)
							: releasing([first.promise]));
						const { runner, client, registry, inner, sent, sentAt, id } = made;
						const settled = settlementOf(sent[0]);
						if (when === "before") preservation.gate.resolve(undefined);
						else first.reject(httpError(0, "TIMEOUT"));
						await new Promise((resolve) => setTimeout(resolve, 5));
						expect(await inner.entries()).toEqual([]);
						expect(settled()).toBe(false);
						await made.confirm(fails);
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						expect(settled()).toBe(true);
						if (fails) {
							expect(await registry.get(id)).toMatchObject({
								status: "unknown",
								sentAt: sentAt[0],
							});
							return;
						}
						expect(await inner.entries()).toEqual([]);
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(2);
					});
				}
			}

			for (const [peer, change] of [
				["abandoned it", { status: "abandoned" }],
				["marked it unknown", { status: "unknown" }],
				["claimed it again", { attempts: 2 }],
			] as const) {
				test(`an applied attempt leaves the record of a submission of the same instant whose registry still answers, once a peer has ${peer}`, async () => {
					const { inner, store, hook } = slowStore();
					const [first, second] = timeouts();
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise, second.promise],
					});
					const { client, registry } = made;
					const runner = withoutHook(made);
					const earlier = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[id, written]] = (await inner.entries()) as [[string, string]];
					await inner.update(id, () => null);
					const unannounced = holdNext(hook, "after");
					const later = runner.submit(scope, grant);
					await unannounced.reached;
					expect(await inner.read(id)).toBe(written);
					await registry.transition(id, "one-key", (current) => ({ ...current, ...change }));
					const left = await inner.read(id);
					first.resolve(APPLIED);
					expect(await earlier).toMatchObject({ status: "applied", recordRetained: true });
					expect(await inner.read(id)).toBe(left);
					unannounced.gate.resolve(undefined);
					await until(() => client.sent.length === 2);
					second.reject(httpError(0, "TIMEOUT"));
					expect(await later).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
				});
			}

			test("an attempt that times out leaves a record that a peer claimed while the registry that created it still answers", async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
				});
				const { client, clock, registry } = made;
				const runner = withoutHook(made);
				const gone = async () => {
					const [[stored]] = (await inner.entries()) as [[string, string]];
					await inner.update(stored, () => null);
					clock.now += 1_000;
					return stored;
				};
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				await gone();
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				const id = await gone();
				const unannounced = holdNext(hook, "after");
				const last = runner.submit(scope, grant);
				await unannounced.reached;
				await registry.transition(id, "one-key", (current) => ({ ...current, attempts: 2 }));
				const left = await inner.read(id);
				second.resolve(APPLIED);
				expect(await later).toMatchObject({ status: "applied", recordRetained: true });
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "unknown" });
				// Its own answer is still to come, and compares it with what was written.
				expect(await inner.read(id)).toBe(left);
				unannounced.gate.resolve(undefined);
				expect(await last).toMatchObject({ status: "applied" });
			});

			test("an answer about an unknown attempt leaves the record of a submission of the same instant that a peer marked unknown while its registry still answers", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { inner, store, hook } = slowStore();
				const made = setup({ store, retryWindow: window, newKey: () => "one-key" });
				const { registry } = made;
				// Left by a page that is gone.
				const { record } = await registry.begin({ scope, command: grant });
				const { intentId: id } = record;
				const unknown = serializeIntentRecord({ ...record, status: "unknown" });
				await inner.update(id, () => unknown);
				const runner = withoutHook(made, { resolveOutcome });
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => null);
				const unannounced = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await unannounced.reached;
				await inner.update(id, () => unknown);
				resolution.resolve("not_applied");
				expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
				expect(await inner.read(id)).toBe(unknown);
				unannounced.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "applied" });
			});

			for (const check of ["finds a peer's record", "fails"] as const) {
				test(`a success that finds another key after a refusal deleted its own record keeps the saved command when asking again ${check}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const answers = [first.promise, second.promise];
					const made = await sentRepeatedly(2, answers, { retryCommands });
					const { registry, inner, hook, sent, id } = made;
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					const changed = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
					const refuse = async () => {
						second.resolve({ ok: false, code: "FORBIDDEN" });
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						expect(await inner.entries()).toEqual([]);
					};
					const found = check === "finds a peer's record";
					if (!found) await inner.update(id, () => changed);
					const settlement = holdNext(hook, found ? "before" : "after");
					first.resolve(APPLIED);
					await settlement.reached;
					if (!found) await inner.update(id, () => serializeIntentRecord(record));
					await refuse();
					if (found) await inner.update(id, () => changed);
					else hook.read = fail;
					settlement.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save", "save"]);
					expect(await inner.read(id)).toBe(found ? changed : null);
				});
			}

			test("an answer about a faulted attempt is stale when a later one of the same instant was stored before the resolver was asked", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const answers = [first.promise, second.promise];
				const made = await sentRepeatedly(2, answers, { resolveOutcome }, 0);
				const { runner, client, inner, hook, sent, id } = made;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const left = await inner.read(id);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				hook.read = fail;
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				resolution.resolve("not_applied");
				expect(await reconciling).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				expect(await inner.read(id)).toBe(left);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(2);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
			});

			test("a faulted attempt resolved as applied while the store fails keeps the command of a later one that is being restored", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				let key = "one-key";
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					newKey: () => key,
					answers: [first.promise, second.promise, { ok: false, code: "FORBIDDEN" }],
					extra: { resolveOutcome },
				});
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const gone = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
				};
				await gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const reconciling = runner.reconcile(scope, project, id);
				await asked;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				await gone();
				const later = runner.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await gone();
				// With another key, so that the page holds the command for the later one no more.
				key = "other-key";
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "not_applied" });
				const restoration = holdNext(hook, "after");
				second.reject(httpError(0, "TIMEOUT"));
				await restoration.reached;
				hook.before = fail;
				resolution.resolve("applied");
				expect(await reconciling).toMatchObject({ status: "applied", recordRetained: true });
				restoration.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "unknown" });
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(keyOf(client.sent[3])).toBe("one-key");
			});

			test("a faulted attempt resolved while nothing is stored ends the command of a later one with another key that a peer removed", async () => {
				const { calls, retryCommands } = loggedCommands();
				const { inner, store, hook } = slowStore();
				const [first] = timeouts();
				const { runner, client } = setup({
					store,
					retryWindow: window,
					answers: [first.promise, httpError(0, "TIMEOUT")],
					extra: { retryCommands, resolveOutcome: () => "not_applied" },
				});
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unknown" });
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "storage_fault" });
				await inner.update(id, () => null);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "delete"]);
				expect(await inner.entries()).toEqual([]);
			});

			for (const resolved of [
				"after its release is confirmed",
				"before that",
				"before that while the store fails",
			] as const) {
				test(`a faulted attempt that was read during its release and is resolved as applied ${resolved} leaves the retry window of a later one`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						resolveOutcome,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, hook, sent, sentAt, id } = made;
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					await abandonedByPeer(registry, id);
					// The recovery fails, and the read waits until the release has deleted the record.
					hook.before = fail;
					const [reading, read] = [deferred<undefined>(), deferred<undefined>()];
					hook.read = () => {
						reading.resolve(undefined);
						return read.promise;
					};
					const reconciling = runner.reconcile(scope, project, id);
					await reading.promise;
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					read.resolve(undefined);
					await asked;
					const confirm = async () => {
						deletion.gate.resolve(undefined);
						expect(await released).toMatchObject({ status: "released" });
					};
					const later = async () => {
						await made.send();
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
					};
					if (resolved === "after its release is confirmed") {
						await confirm();
						await later();
						resolution.resolve("applied");
						expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
					} else {
						if (resolved !== "before that") hook.before = fail;
						resolution.resolve("applied");
						expect(await reconciling).toMatchObject({ status: "applied" });
						await later();
						await confirm();
					}
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
					await expectWindowFrom(made, id, sentAt[1] as number);
				});
			}

			for (const forwards of [false, true]) {
				test(`every method finds an intent in flight while a submission that could not be identified waits for its registry${forwards ? ", which passed the hook on and found the intent unresolved" : ""}`, async () => {
					let resolverCalls = 0;
					const made = setup({
						retryWindow: window,
						answers: forwards ? [httpError(0, "TIMEOUT")] : [],
					});
					const { client, clock, registry } = made;
					// Before the runner below, which knows nothing of it.
					if (forwards)
						expect(await made.runner.submit(scope, grant)).toMatchObject({ status: "unknown" });
					const before = client.sent.length;
					const [asked, create, created, answer] = [
						deferred<undefined>(),
						deferred<undefined>(),
						deferred<string>(),
						deferred<undefined>(),
					];
					const runner = createSharingMutationRunner({
						client,
						now: () => clock.now,
						resolveOutcome: () => {
							resolverCalls += 1;
							return "not_applied";
						},
						registry: {
							...registry,
							begin: async (input) => {
								asked.resolve(undefined);
								await create.promise;
								const begun = await registry.begin(forwards ? input : { scope, command: grant });
								created.resolve(begun.record.intentId);
								await answer.promise;
								return begun;
							},
						},
					});
					const { submitted } = await withoutGlobal("crypto", async () => {
						const started = runner.submit(scope, grant);
						await asked.promise;
						return { submitted: started };
					});
					create.resolve(undefined);
					const id = await created.promise;
					const status = forwards ? "unknown" : "pending";
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, status, inFlight: true, retryBlocked: "IN_FLIGHT" },
					]);
					expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject(
						inFlight,
					);
					expect(await runner.reconcile(scope, project, id)).toMatchObject(inFlight);
					expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
					expect([resolverCalls, client.sent.length]).toEqual([0, before]);
					expect(await registry.get(id)).toMatchObject({ status, attempts: 1 });
					answer.resolve(undefined);
					expect(await submitted).toMatchObject(
						forwards ? { reason: "UNRESOLVED_INTENT" } : { status: "applied" },
					);
					expect(client.sent).toHaveLength(1);
					if (!forwards) return;
					expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
					expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
				});
			}

			test("an attempt that lost its fence before a release was confirmed leaves the retry window of one made after it", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const answers = [first.promise, second.promise, third.promise];
				const made = await sentRepeatedly(2, answers, { acknowledgeDuplicateRisk: () => true });
				const { runner, registry, hook, sent, sentAt, id } = made;
				const preservation = holdNext(hook, "before");
				first.reject(httpError(0, "TIMEOUT"));
				await preservation.reached;
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				await made.send();
				preservation.gate.reject(new Error("store down"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[2] });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[2] as number);
			});

			for (const within of [true, false]) {
				test(`a retry that read an attempt before a failed release bounded it ${within ? "is sent within" : "is refused after"} the shorter window`, async () => {
					const [first, second] = timeouts();
					const made = await releasing([first.promise, second.promise], abandonedHere(first));
					const { runner, client, clock, registry, sent, sentAt, id } = made;
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
					const { permissions } = client;
					client.permissions = async (input) => {
						reached.resolve(undefined);
						await gate.promise;
						return permissions(input);
					};
					const retried = runner.retry(scope, project, id);
					await reached.promise;
					await made.confirm(true);
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					clock.now = (sentAt[0] as number) + DAY - (within ? 1 : 0);
					gate.resolve(undefined);
					expect(await retried).toMatchObject(
						within ? { status: "applied" } : { reason: "RETRY_WINDOW_EXPIRED" },
					);
					expect(client.sent).toHaveLength(within ? 3 : 2);
				});
			}

			/** The next submission is stored, and a peer claims it before the store reads it back. */
			function changedBeforeReadBack({
				inner,
				hook,
				registry,
			}: Pick<Awaited<ReturnType<typeof sentRepeatedly>>, "inner" | "hook" | "registry">) {
				hook.readBack = true;
				hook.after = async (id) => {
					const written = await registry.get(id);
					if (written === undefined) throw new Error("no record");
					const changed = serializeIntentRecord({ ...written, status: "unknown", attempts: 2 });
					await inner.update(id, () => changed);
				};
			}

			test("a submission that a peer claimed before it was confirmed is not deleted from a command store given later", async () => {
				const { extra, deleted, give } = givenLater();
				const { inner, store, hook } = slowStore();
				const { runner, client, registry } = setup({
					store,
					retryWindow: window,
					extra: { ...extra, resolveOutcome: () => "not_applied" },
				});
				changedBeforeReadBack({ inner, hook, registry });
				const submitted = await runner.submit(scope, grant);
				expect(submitted).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				give();
				expect(await runner.reconcile(scope, project, intentOf(submitted))).toMatchObject({
					status: "not_applied",
				});
				expect(deleted).toEqual([]);
				expect(client.sent).toEqual([]);
				expect(await inner.entries()).toEqual([]);
			});

			test("an applied attempt leaves a submission of the same instant that a peer claimed before it was confirmed", async () => {
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {}, 0);
				const { runner, client, inner, sent, id } = made;
				await made.gone();
				changedBeforeReadBack(made);
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				const left = await inner.read(id);
				expect(left).not.toBeNull();
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await inner.read(id)).toBe(left);
				expect(client.sent).toHaveLength(1);
			});

			for (const resolution of ["not_applied", "applied"] as const) {
				const applied = resolution === "applied";
				test(`a faulted attempt ${applied ? "bounds" : "does not bound"} one made after a later one was resolved as ${resolution} and nothing was stored${applied ? ", until an attempt with their key is settled" : ""}`, async () => {
					const [first, second] = timeouts();
					const [third, last] = timeouts();
					const answers = [first.promise, second.promise, third.promise];
					// The retry that ends the window of the third one.
					if (applied) answers.push(Promise.resolve(APPLIED), last.promise);
					const made = await sentRepeatedly(2, answers, { resolveOutcome: () => resolution });
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					// The recovery of the first one fails, and the second one is read and resolved.
					hook.before = fail;
					expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: resolution });
					expect(await inner.entries()).toEqual([]);
					await made.send();
					third.reject(httpError(0, "TIMEOUT"));
					expect(await sent[2]).toMatchObject({ status: "unknown" });
					// The server may have seen the key first with the faulted one, whose outcome nobody told. Only an
					// attempt's own answer tells that its record is gone for good, and not what a resolver says of it.
					const start = sentAt[applied ? 0 : 2] as number;
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					await expectWindowFrom(made, id, start);
					if (!applied) return;
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[3]).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt[3] as number);
				});
			}

			test("the command kept by a refusal is deleted before an applied invitation is handed over, also when another attempt was restored before that refusal", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const { inner, store, hook } = slowStore();
				const handedAfter: string[][] = [];
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise, second.promise, third.promise],
					extra: {
						retryCommands,
						onInvitationIssued: () => {
							handedAfter.push([...calls]);
							return undefined;
						},
					},
				});
				const applied = runner.submit(scope, invite);
				await until(() => client.sent.length === 1);
				const [[id]] = (await inner.entries()) as [[string, string]];
				const gone = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
				};
				await gone();
				const restored = runner.submit(scope, invite);
				await until(() => client.sent.length === 2);
				await gone();
				const settlement = holdNext(hook, "after");
				first.resolve({
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				});
				await settlement.reached;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await restored).toMatchObject({ status: "unknown" });
				await gone();
				const refused = runner.submit(scope, invite);
				await until(() => client.sent.length === 3);
				third.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				settlement.gate.resolve(undefined);
				expect(await applied).toMatchObject({ status: "applied" });
				expect(handedAfter).toEqual([["save", "save", "save", "delete"]]);
				expect(calls).toEqual(["save", "save", "save", "delete"]);
			});

			test("a release leaves the record of a submission of the same instant whose registry still answers, once a peer has abandoned that one", async () => {
				const { inner, store, hook } = slowStore();
				const [, second] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT"), second.promise],
				});
				const { client, registry } = made;
				let during: () => Promise<void> = async () => undefined;
				const runner = withoutHook(made, {
					acknowledgeDuplicateRisk: async () => {
						await during();
						return true;
					},
				});
				const id = intentOf(await runner.submit(scope, grant));
				await abandonedByPeer(registry, id);
				const abandoned = await inner.read(id);
				const unannounced = holdNext(hook, "after");
				let later: Promise<SharingMutationOutcome> | undefined;
				during = async () => {
					await inner.update(id, () => null);
					later = runner.submit(scope, grant);
					await unannounced.reached;
					await abandonedByPeer(registry, id);
				};
				expect(await runner.release(scope, project, id)).toMatchObject({
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				expect(await inner.read(id)).toBe(abandoned);
				unannounced.gate.resolve(undefined);
				await until(() => client.sent.length === 2);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				expect(await inner.read(id)).toBe(abandoned);
			});

			test("an attempt that was restored too late leaves the same bytes of a submission whose registry still answers", async () => {
				const { inner, store, hook } = slowStore();
				const [first, second] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise, second.promise],
				});
				const { client, registry } = made;
				const runner = withoutHook(made, { acknowledgeDuplicateRisk: () => true });
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id, written]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const restoration = holdNext(hook, "after");
				first.reject(httpError(0, "TIMEOUT"));
				await restoration.reached;
				const restored = await inner.read(id);
				await abandonedByPeer(registry, id);
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				const unannounced = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await unannounced.reached;
				expect(await inner.read(id)).toBe(written);
				await registry.transition(id, "one-key", (current) => ({ ...current, status: "unknown" }));
				expect(await inner.read(id)).toBe(restored);
				restoration.gate.resolve(undefined);
				expect(await earlier).toMatchObject({ status: "unknown" });
				expect(await inner.read(id)).toBe(restored);
				unannounced.gate.resolve(undefined);
				await until(() => client.sent.length === 2);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			});

			for (const ends of ["before", "after"] as const) {
				test(`a retry claimed while its release waited for the acknowledgment is not restored when it times out ${ends} the release is confirmed, also with the default key`, async () => {
					const { inner, store, hook } = slowStore();
					const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
					const third = deferred<WireMutationResult>();
					const client = scriptedClient([
						httpError(0, "TIMEOUT"),
						httpError(0, "TIMEOUT"),
						third.promise,
					]);
					const registry = createIntentRegistry({
						store,
						retryWindow: window,
						now: () => clock.now,
					});
					const [asked, acknowledgment] = [deferred<undefined>(), deferred<boolean>()];
					const runner = createSharingMutationRunner({
						client,
						registry,
						now: () => clock.now,
						acknowledgeDuplicateRisk: () => {
							asked.resolve(undefined);
							return acknowledgment.promise;
						},
					});
					const id = intentOf(await runner.submit(scope, grant));
					const once = await inner.read(id);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "unknown" });
					expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
					const released = runner.release(scope, project, id);
					await asked.promise;
					await inner.update(id, () => once);
					const retried = runner.retry(scope, project, id, { command: grant });
					await until(() => client.sent.length === 3);
					const claimed = await registry.get(id);
					expect(claimed).toMatchObject({ status: "pending", attempts: 2 });
					await registry.transition(id, claimed?.idempotencyKey as string, (current) => ({
						...current,
						status: "abandoned",
					}));
					const deletion = holdNext(hook, "after");
					acknowledgment.resolve(true);
					await deletion.reached;
					if (ends === "before") {
						const settled = settlementOf(retried);
						third.reject(httpError(0, "TIMEOUT"));
						await new Promise((resolve) => setTimeout(resolve, 5));
						expect(settled()).toBe(false);
					}
					deletion.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: "released" });
					if (ends === "after") third.reject(httpError(0, "TIMEOUT"));
					expect(await retried).toMatchObject({ status: "unknown" });
					expect(await inner.entries()).toEqual([]);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(4);
				});
			}

			test("a retry that lost its fence while its release waited for the acknowledgment is no longer unresolved once that release is confirmed", async () => {
				const [asked, acknowledgment] = [deferred<undefined>(), deferred<boolean>()];
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					acknowledgeDuplicateRisk: () => {
						asked.resolve(undefined);
						return acknowledgment.promise;
					},
				});
				const { runner, client, registry, inner, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const once = await inner.read(id);
				// As a peer leaves it that retried and abandoned it.
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "abandoned",
					attempts: 2,
				}));
				const released = runner.release(scope, project, id);
				await asked.promise;
				await inner.update(id, () => once);
				const retried = runner.retry(scope, project, id, { command: grant });
				await until(() => client.sent.length === 2);
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await retried).toMatchObject({ status: "storage_fault" });
				await abandonedByPeer(registry, id);
				acknowledgment.resolve(true);
				expect(await released).toMatchObject({ status: "released" });
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			});

			for (const [fails, answersFirst] of [
				[false, "registry"],
				[true, "registry"],
				[false, "release"],
				[true, "release"],
			] as const) {
				test(`an attempt whose fence was confirmed only after its release deleted that is ${fails ? "restored once the release fails" : "not restored once the release is confirmed"}, when the ${answersFirst} answers first`, async () => {
					const [first] = timeouts();
					const confirmation = deferred<undefined>();
					const made = await releasing([first.promise], async ({ registry, hook, id }) => {
						const preservation = holdNext(hook, "after");
						void confirmation.promise.then(preservation.gate.resolve);
						first.reject(httpError(0, "TIMEOUT"));
						await preservation.reached;
						await abandonedByPeer(registry, id);
					});
					const { registry, inner, sent, sentAt, id } = made;
					const settled = settlementOf(sent[0]);
					if (answersFirst === "release") await made.confirm(fails);
					else confirmation.resolve(undefined);
					await new Promise((resolve) => setTimeout(resolve, 5));
					expect(settled()).toBe(false);
					if (answersFirst === "release") confirmation.resolve(undefined);
					else await made.confirm(fails);
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					if (fails)
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
					else expect(await inner.entries()).toEqual([]);
				});
			}

			test("an attempt that loses its fence while its release is not confirmed does not take the retry window of one released after it", async () => {
				const [first, second] = timeouts();
				const { abandon, preservation } = timedOutThenAbandoned(first);
				const made = await releasing([first.promise, second.promise], abandon);
				const { runner, client, clock, registry, inner, hook, sent, sentAt, id } = made;
				// Set back, so that the later one has the stricter window.
				clock.now -= 10_000;
				await made.send();
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				preservation.gate.reject(new Error("store down"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, sentAt: sentAt[0], storageFault: true },
				]);
				await made.confirm(false);
				// Its own release ends the fault, although the other one is still running.
				expect(await runner.unresolved(scope, project)).toEqual([]);
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			test("a failed submission cannot revive a released attempt after a later send with its key was applied", async () => {
				const { inner, store, hook } = slowStore();
				const [first] = timeouts();
				const keys = ["one-key", "other-key", "one-key"];
				const { runner, client, clock } = setup({
					store,
					retryWindow: window,
					newKey: () => keys.shift() ?? "late-key",
					answers: [first.promise],
					extra: { acknowledgeDuplicateRisk: () => true },
				});
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				const [[id, written]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				const admission = holdNext(hook, "after");
				const failing = runner.submit(scope, grant);
				await admission.reached;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "unknown", concurrentAttempt: true });
				// A peer replaces that submission by the first attempt, which it abandoned.
				const abandoned = JSON.stringify({ ...JSON.parse(written), status: "abandoned" });
				await inner.update(id, () => abandoned);
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				clock.now -= 10_000;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				admission.gate.reject(new Error("store down"));
				expect(await failing).toMatchObject({ status: "unavailable" });
				expect(await runner.unresolved(scope, project)).toEqual([]);
				expect(await runner.retry(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
				expect(client.sent).toHaveLength(2);
			});

			test("a failed release that binds a retry window only after another release deleted the record leaves one submitted since alone", async () => {
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const answers = [first.promise, second.promise, third.promise];
				const made = await releasing(answers, abandonedHere(first));
				const { runner, registry, hook, sent, sentAt, id } = made;
				await made.send();
				await abandonedByPeer(registry, id);
				const binding = holdNext(hook, "before");
				const failed = made.confirm(true);
				await binding.reached;
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				await made.send();
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				const own = { status: "unknown", sentAt: sentAt[2] };
				expect(await registry.get(id)).toMatchObject(own);
				binding.gate.resolve(undefined);
				await failed;
				expect(await registry.get(id)).toMatchObject(own);
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[2] as number);
			});

			test("the retry window of an applied attempt outlives a release that emptied the store and then fails, also when an earlier attempt times out meanwhile", async () => {
				const [zero, one] = timeouts();
				const [two, three] = timeouts();
				const answers = [zero.promise, one.promise, two.promise, three.promise];
				const made = await sentRepeatedly(3, answers, { acknowledgeDuplicateRisk: () => true });
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				one.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await abandonedByPeer(registry, id);
				two.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				zero.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				deletion.gate.reject(new Error("store down"));
				expect(await released).toMatchObject({ status: "unavailable" });
				await made.send();
				three.reject(httpError(0, "TIMEOUT"));
				expect(await sent[3]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
			});

			for (const answered of ["applied", "resolved as applied"] as const) {
				for (const fails of [false, true]) {
					test(`an attempt ${answered} during its release ${fails ? "bounds what a peer submitted since only once the release fails" : "leaves what a peer submitted since its own retry window"}`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							resolveOutcome,
							acknowledgeDuplicateRisk: () => true,
						});
						const { runner, registry, inner, hook, sent, sentAt, id } = made;
						const resolving = answered === "resolved as applied";
						if (resolving) {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
						}
						await abandonedByPeer(registry, id);
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const reconciling = resolving ? runner.reconcile(scope, project, id) : undefined;
						if (resolving) await asked;
						const deletion = holdNext(hook, "after");
						const released = runner.release(scope, project, id);
						await deletion.reached;
						const start = (sentAt[0] as number) + 5_000;
						const peers = serializeIntentRecord({
							...record,
							status: "unknown",
							createdAt: start,
							sentAt: start,
							updatedAt: start,
						});
						await inner.update(id, () => peers);
						if (resolving) {
							resolution.resolve("applied");
							expect(await reconciling).toMatchObject({ code: "RESOLUTION_STALE" });
						} else {
							first.resolve(APPLIED);
							expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
						}
						expect(await inner.read(id)).toBe(peers);
						if (fails) deletion.gate.reject(new Error("store down"));
						else deletion.gate.resolve(undefined);
						expect(await released).toMatchObject({ status: fails ? "unavailable" : "released" });
						if (fails) expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[0] });
						else expect(await inner.read(id)).toBe(peers);
					});
				}
			}

			/**
			 * `invite` was sent three times with one key. The third was refused, and a peer's record with another
			 * key was stored, while the settlement of the second waited for the store. The first was applied before
			 * that, and has not ended yet: it waits for the store too, or for the handoff of its invitation. The
			 * store confirms the refusal before or after the second one finds the peer's record.
			 */
			async function refusedBeforePeer(
				firstWaits: "for the store" | "for its handoff",
				refusalConfirmed: "before" | "after" = "before",
			) {
				const { calls, retryCommands } = loggedCommands();
				const { inner, store, hook } = slowStore();
				const answers = [
					deferred<WireMutationResult>(),
					deferred<WireMutationResult>(),
					deferred<WireMutationResult>(),
					deferred<WireMutationResult>(),
				] as const;
				const [handed, handoff] = [deferred<undefined>(), deferred<undefined>()];
				const { runner, client, clock, registry } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: answers.map(({ promise }) => promise),
					extra: {
						retryCommands,
						onInvitationIssued: async () => {
							handed.resolve(undefined);
							await handoff.promise;
							return undefined;
						},
					},
				});
				const sent: Promise<SharingMutationOutcome>[] = [];
				let id = "";
				for (const count of [1, 2, 3]) {
					if (count > 1) await inner.update(id, () => null);
					clock.now += 1_000;
					sent.push(runner.submit(scope, invite));
					await until(() => client.sent.length === count);
					[[id]] = (await inner.entries()) as [[string, string]];
				}
				const [applied, second, refused] = sent as [
					Promise<SharingMutationOutcome>,
					Promise<SharingMutationOutcome>,
					Promise<SharingMutationOutcome>,
				];
				const firstSettles = firstWaits === "for the store" ? holdNext(hook, "before") : undefined;
				answers[0].resolve({
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				});
				await (firstSettles === undefined ? handed.promise : firstSettles.reached);
				const secondSettles = holdNext(hook, "before");
				answers[1].resolve(ALREADY);
				await secondSettles.reached;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
				const refusal = refusalConfirmed === "after" ? holdNext(hook, "after") : undefined;
				answers[2].resolve({ ok: false, code: "FORBIDDEN" });
				await (refusal === undefined ? refused : refusal.reached);
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => peers);
				secondSettles.gate.resolve(undefined);
				expect(await second).toMatchObject({ status: "applied", recordRetained: true });
				refusal?.gate.resolve(undefined);
				expect(await refused).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				/** One more attempt with the key, whose refusal deletes its own record. */
				const refuseAnother = async () => {
					await inner.update(id, () => null);
					clock.now += 1_000;
					const another = runner.submit(scope, invite);
					await until(() => client.sent.length === 4);
					answers[3].resolve({ ok: false, code: "FORBIDDEN" });
					expect(await another).toMatchObject({ status: "not_applied" });
					expect(await inner.entries()).toEqual([]);
				};
				return { calls, inner, hook, id, peers, applied, handoff, firstSettles, refuseAnother };
			}

			for (const found of ["a peer's record", "nothing", "no answer"] as const) {
				test(`the last request with a key asks the store again before it forgets what a refusal left, and finds ${found}`, async () => {
					const made = await refusedBeforePeer("for its handoff");
					const { calls, inner, hook, id, peers, applied, handoff } = made;
					if (found === "nothing") await inner.update(id, () => null);
					if (found === "no answer") hook.read = fail;
					handoff.resolve(undefined);
					expect(await applied).toMatchObject({ status: "applied" });
					expect(calls).toEqual([
						"save",
						"save",
						"save",
						...(found === "nothing" ? ["delete"] : []),
					]);
					expect(await inner.read(id)).toBe(found === "nothing" ? null : peers);
				});

				for (const flagged of ["that the store confirmed late", "after an earlier one"] as const) {
					test(`the last request with a key asks the store again before it forgets what a refusal ${flagged} left, and finds ${found}`, async () => {
						const late = flagged === "that the store confirmed late";
						const made = await refusedBeforePeer("for its handoff", late ? "after" : "before");
						const { calls, inner, hook, id, peers, applied, handoff } = made;
						if (!late) {
							await made.refuseAnother();
							await inner.update(id, () => peers);
						}
						if (found === "nothing") await inner.update(id, () => null);
						if (found === "no answer") hook.read = fail;
						const before = [...calls];
						handoff.resolve(undefined);
						expect(await applied).toMatchObject({ status: "applied" });
						expect(before).toEqual(Array(late ? 3 : 4).fill("save"));
						expect(calls).toEqual([...before, ...(found === "nothing" ? ["delete"] : [])]);
						expect(await inner.read(id)).toBe(found === "nothing" ? null : peers);
					});
				}

				test(`a success that finds nothing stored asks the store again before it forgets what a refusal left, and finds ${found}`, async () => {
					const made = await refusedBeforePeer("for the store");
					const { calls, inner, hook, id, peers, applied, handoff, firstSettles } = made;
					handoff.resolve(undefined);
					await inner.update(id, () => null);
					const settlement = holdNext(hook, "after");
					firstSettles?.gate.resolve(undefined);
					await settlement.reached;
					if (found === "a peer's record") await inner.update(id, () => peers);
					if (found === "no answer") hook.read = fail;
					settlement.gate.resolve(undefined);
					const settled = await applied;
					expect(settled).toMatchObject({ status: "applied" });
					expect(settled).not.toHaveProperty("recordRetained");
					expect(calls).toEqual([
						"save",
						"save",
						"save",
						...(found === "nothing" ? ["delete"] : []),
					]);
				});
			}

			for (const [others, found] of [
				["none", "a peer's record"],
				["none", "nothing"],
				["one", "a peer's record"],
				["one", "nothing"],
			] as const) {
				test(`a success of the latest attempt, while ${others} of the others runs, ${found === "nothing" ? "deletes the saved command when nothing is stored" : "keeps the saved command that a peer's record may need"}, when an earlier one was refused before a peer stored a record`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const [third, running] = timeouts();
					const answers = [first.promise, second.promise, third.promise];
					if (others === "one") answers.unshift(running.promise);
					// Before the client takes the answers away.
					const saves = answers.map(() => "save");
					const made = await sentRepeatedly(answers.length - 1, answers, { retryCommands });
					const { registry, inner, hook, id } = made;
					/** Without the one that still runs. */
					const sentAs = (index: number) => made.sent[others === "one" ? index + 1 : index];
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
					const firstSettles = holdNext(hook, "before");
					first.resolve(APPLIED);
					await firstSettles.reached;
					const refusal = holdNext(hook, "after");
					second.resolve({ ok: false, code: "FORBIDDEN" });
					await refusal.reached;
					await made.send();
					const thirdSettles = holdNext(hook, "before");
					third.resolve(ALREADY);
					await thirdSettles.reached;
					refusal.gate.resolve(undefined);
					expect(await sentAs(1)).toMatchObject({ status: "not_applied" });
					await inner.update(id, () => peers);
					firstSettles.gate.resolve(undefined);
					expect(await sentAs(0)).toMatchObject({ status: "applied", recordRetained: true });
					await inner.update(id, () => null);
					const emptied = holdNext(hook, "after");
					thirdSettles.gate.resolve(undefined);
					await emptied.reached;
					const stored = found === "nothing" ? null : peers;
					await inner.update(id, () => stored);
					emptied.gate.resolve(undefined);
					expect(await sentAs(2)).toMatchObject({ status: "applied" });
					expect(calls).toEqual([...saves, ...(found === "nothing" ? ["delete"] : [])]);
					expect(await inner.read(id)).toBe(stored);
				});
			}

			for (const site of [
				"finds nothing after one was restored",
				"had found the refused one",
			] as const) {
				for (const found of ["a peer's record", "nothing", "no answer"] as const) {
					test(`a success that ${site} asks the store again before it forgets what the refusal left, and finds ${found}`, async () => {
						const restores = site === "finds nothing after one was restored";
						const { calls, retryCommands } = loggedCommands();
						const [zero, first] = timeouts();
						const [restored, refused] = timeouts();
						const waiting = restores ? [zero, first, restored] : [zero, first, refused];
						const answers = [...waiting, ...(restores ? [refused] : [])];
						const made = await sentRepeatedly(
							3,
							answers.map(({ promise }) => promise),
							{ retryCommands },
						);
						const { registry, inner, hook, sent, id } = made;
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
						if (restores) await made.gone();
						// It asks before the refusal, and finds the peer's record after that.
						const otherKey = holdNext(hook, "before");
						zero.resolve(ALREADY);
						await otherKey.reached;
						// It finds nothing, or the record of the one that is refused below.
						const settlement = holdNext(hook, "after");
						first.resolve(APPLIED);
						await settlement.reached;
						if (restores) {
							restored.reject(httpError(0, "TIMEOUT"));
							expect(await sent[2]).toMatchObject({ status: "unknown" });
							await made.send();
						}
						refused.resolve({ ok: false, code: "FORBIDDEN" });
						expect(await sent.at(-1)).toMatchObject({ status: "not_applied" });
						expect(await inner.entries()).toEqual([]);
						await inner.update(id, () => peers);
						otherKey.gate.resolve(undefined);
						expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
						if (found === "nothing") await inner.update(id, () => null);
						if (found === "no answer") hook.read = fail;
						const saves = answers.map(() => "save");
						expect(calls).toEqual(saves);
						settlement.gate.resolve(undefined);
						const settled = await sent[1];
						expect(settled).toMatchObject({ status: "applied" });
						// Without an answer, it asks once more, and finds the peer's record then.
						expect(settled !== undefined && "recordRetained" in settled).toBe(
							found === "no answer" || (!restores && found !== "nothing"),
						);
						expect(calls).toEqual([...saves, ...(found === "nothing" ? ["delete"] : [])]);
						expect(await inner.read(id)).toBe(found === "nothing" ? null : peers);
					});
				}
			}

			test("a faulted attempt resolved together with a submission of its key that started before it, but was never saved, deletes its own save", async () => {
				const { extra, saved } = savedInOrder();
				const { inner, store, hook } = slowStore();
				const [first] = timeouts();
				const { runner, client } = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise],
					extra: { ...extra, resolveOutcome: () => "applied" },
				});
				const admission = holdNext(hook, "before");
				const unsent = runner.submit(scope, grant);
				await admission.reached;
				const faulting = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				expect(saved).toEqual([1]);
				const [[id]] = (await inner.entries()) as [[string, string]];
				await inner.update(id, () => null);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await faulting).toMatchObject({ status: "storage_fault" });
				// It is admitted only now, finds the fault, and cannot be undone.
				hook.after = () => {
					hook.before = fail;
				};
				admission.gate.resolve(undefined);
				expect(await unsent).toEqual(faultBlocked);
				expect(await inner.entries()).toHaveLength(1);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				expect(saved).toEqual([]);
				expect(client.sent).toHaveLength(1);
			});

			test("a submission with ids of the registry's own keeps every intent in flight until it is answered, also when the hook found it unresolved", async () => {
				const { store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					answers: [APPLIED, httpError(0, "TIMEOUT")],
				});
				const { client, clock, registry } = made;
				const own = withOwnIds(registry);
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					resolveOutcome: () => "not_applied",
					registry: {
						...own,
						// Passes the hook on, with the id that this registry gives.
						begin: async (input) => {
							const begun = await registry.begin(input);
							const { record } = begun;
							return { ...begun, record: { ...record, intentId: renamed(record.intentId) } };
						},
					},
				});
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
				const id = intentOf(await runner.submit(scope, grant));
				const admission = holdNext(hook, "after");
				const again = runner.submit(scope, grant);
				await admission.reached;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, status: "unknown", inFlight: true },
				]);
				expect(await runner.retry(scope, project, id)).toMatchObject(inFlight);
				expect(await runner.reconcile(scope, project, id)).toMatchObject(inFlight);
				expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
				admission.gate.resolve(undefined);
				expect(await again).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
				expect(client.sent).toHaveLength(2);
			});

			test("a faulted attempt resolved while nothing is stored ends the command of a later one with its key that was refused before", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], {
					retryCommands,
					resolveOutcome: () => "applied",
				});
				const { runner, inner, hook, sent, id } = made;
				const written = (await inner.read(id)) as string;
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save"]);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(calls).toEqual(["save", "save", "delete"]);
				await expectForgotten(made, inner, id, written);
			});

			test("a faulted attempt resolved while nothing is stored leaves what another runner saved for its key since", async () => {
				const { extra, saved } = savedInOrder();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					...extra,
					resolveOutcome: () => "applied",
				});
				const { runner, client, clock, registry, inner, hook, sent, id } = made;
				await made.gone();
				const other = createSharingMutationRunner({
					...extra,
					client,
					registry,
					now: () => clock.now,
				});
				const later = other.submit(scope, grant);
				await until(() => client.sent.length === 2);
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				expect(saved).toEqual([1, 2]);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				expect(saved).toEqual([2]);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
			});

			for (const order of [
				[0, 1],
				[1, 0],
			] as const) {
				test(`two attempts with one key that were confirmed and saved in reverse order are both deleted once resolved, when the ${order[0] === 0 ? "earlier" : "later"} one faulted first`, async () => {
					const { extra, saved } = savedInOrder();
					const { inner, store, hook } = slowStore();
					const [first, second] = timeouts();
					const { runner, client } = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise, second.promise],
						extra: { ...extra, resolveOutcome: () => "applied" },
					});
					const admission = holdNext(hook, "after");
					const earlier = runner.submit(scope, grant);
					await admission.reached;
					const [[id]] = (await inner.entries()) as [[string, string]];
					await inner.update(id, () => null);
					const later = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					admission.gate.resolve(undefined);
					await until(() => client.sent.length === 2);
					expect(saved).toEqual([1, 2]);
					await inner.update(id, () => null);
					// The later one was sent first.
					const sent = [
						[second, earlier],
						[first, later],
					] as const;
					for (const index of order) {
						const [answer, outcome] = sent[index];
						hook.before = fail;
						answer.reject(httpError(0, "TIMEOUT"));
						expect(await outcome).toMatchObject({ status: "storage_fault" });
					}
					hook.before = fail;
					expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					expect(saved).toEqual([]);
				});
			}

			for (const overlaps of [false, true]) {
				test(`an attempt made after a release that is not confirmed yet bounds nothing once it is settled and that release is confirmed${overlaps ? ", also when it was applied while another one ran" : ""}`, async () => {
					const [first, last] = timeouts();
					const [second, third] = timeouts();
					const between = overlaps ? [second, third] : [second];
					const answers = [first, ...between, last].map(({ promise }) => promise);
					const made = await releasing(answers, abandonedHere(first));
					const { inner, sent, sentAt, id } = made;
					for (const _ of between) await made.send();
					for (const [index, answer] of between.entries()) {
						answer.resolve(APPLIED);
						expect(await sent[index + 1]).toMatchObject({ status: "applied" });
					}
					expect(await inner.entries()).toEqual([]);
					await made.confirm(false);
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent.at(-1)).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt.at(-1) as number);
				});
			}

			for (const [stricter, answersFirst] of [
				["found with the key", "registry"],
				["found with the key", "release"],
				["found just before another key took its place", "registry"],
			] as const) {
				test(`an attempt restored after its release failed keeps the stricter retry window that its preservation ${stricter}, when the ${answersFirst} answers first`, async () => {
					const [first] = timeouts();
					const confirmation = deferred<undefined>();
					const replaced = stricter !== "found with the key";
					const made = await releasing(
						[first.promise],
						async ({ registry, inner, hook, sentAt, id }) => {
							const written = await inner.read(id);
							await registry.transition(id, "one-key", (current) => ({
								...current,
								createdAt: (sentAt[0] as number) - 5_000,
								sentAt: (sentAt[0] as number) - 5_000,
							}));
							const preservation = holdNext(hook, "after");
							if (replaced) hook.readBack = true;
							void confirmation.promise.then(preservation.gate.resolve);
							first.reject(httpError(0, "TIMEOUT"));
							await preservation.reached;
							// What is released is not what the preservation found.
							await inner.update(id, () => written);
							await abandonedByPeer(registry, id);
						},
					);
					const { runner, registry, inner, sent, sentAt, id } = made;
					const start = (sentAt[0] as number) - 5_000;
					if (replaced) {
						const peers = serializeIntentRecord({
							intentId: id,
							resourceDigest: "0".repeat(64),
							kind: "grantRole",
							idempotencyKey: "peer-key",
							status: "pending",
							createdAt: start,
							sentAt: start,
							updatedAt: start,
							retentionMs: DAY,
							attempts: 1,
						});
						await inner.update(id, () => peers);
					}
					if (answersFirst === "release") await made.confirm(true);
					confirmation.resolve(undefined);
					await new Promise((resolve) => setTimeout(resolve, 5));
					if (replaced) await inner.update(id, () => null);
					if (answersFirst === "registry") await made.confirm(true);
					expect(await sent[0]).toMatchObject({ status: "unknown", concurrentAttempt: true });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					await expectWindowFrom(made, id, start);
				});
			}

			/**
			 * Two attempts with one key: the first was applied, or lost its fence, while the second ran, and the
			 * second one was applied while its release, which has deleted its record, was not confirmed. The answers
			 * of later ones are `later`.
			 */
			async function appliedDuringRelease(
				later: Promise<WireMutationResult>[],
				earlier: "applied" | "faulted" = "applied",
			) {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise, ...later], {
					acknowledgeDuplicateRisk: () => true,
					resolveOutcome: () => "applied",
				});
				const { runner, registry, inner, hook, sent, id } = made;
				if (earlier === "faulted") {
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				} else {
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				}
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				const confirm = async (fails: boolean) => {
					if (fails) deletion.gate.reject(new Error("store down"));
					else deletion.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: fails ? "unavailable" : "released" });
				};
				return { ...made, confirm };
			}

			for (const fails of [false, true]) {
				for (const earlier of ["applied", "faulted"] as const) {
					test(`the last running attempt, applied during its release, ${fails ? `leaves the retry window of an earlier ${earlier} one to a later one once the release fails` : `bounds nothing once the release is confirmed, with an earlier ${earlier} one`}`, async () => {
						const [third] = timeouts();
						const made = await appliedDuringRelease([third.promise], earlier);
						const { registry, sent, sentAt, id } = made;
						await made.confirm(fails);
						await made.send();
						third.reject(httpError(0, "TIMEOUT"));
						expect(await sent[2]).toMatchObject({ status: "unknown" });
						const start = sentAt[fails ? 0 : 2] as number;
						expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
						await expectWindowFrom(made, id, start);
					});
				}
			}

			for (const ends of ["applied", "resolved as applied", "released"] as const) {
				test(`the retry window kept by a failed release is forgotten once a later attempt is ${ends} and nothing is stored`, async () => {
					const [third, last] = timeouts();
					const made = await appliedDuringRelease([third.promise, last.promise]);
					const { runner, registry, inner, sent, sentAt, id } = made;
					await made.confirm(true);
					await made.send();
					if (ends === "applied") {
						third.resolve(APPLIED);
						expect(await sent[2]).toMatchObject({ status: "applied" });
					} else {
						third.reject(httpError(0, "TIMEOUT"));
						expect(await sent[2]).toMatchObject({ status: "unknown" });
						expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[0] });
						if (ends === "released") {
							expect(await runner.abandon(scope, project, id)).toMatchObject({
								status: "abandoned",
							});
							expect(await runner.release(scope, project, id)).toMatchObject({
								status: "released",
							});
						} else
							expect(await runner.reconcile(scope, project, id)).toMatchObject({
								status: "applied",
							});
					}
					expect(await inner.entries()).toEqual([]);
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[3]).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt[3] as number);
				});
			}

			test("a release confirmed after one that failed ends the retry window of the attempts before it, and an attempt that finds nothing stored keeps its own until a later one is settled", async () => {
				const [third, fourth] = timeouts();
				const [fifth, sixth] = timeouts();
				const [last] = timeouts();
				const answers = [third, fourth, fifth, sixth].map(({ promise }) => promise);
				answers.push(Promise.resolve(APPLIED), last.promise);
				const made = await appliedDuringRelease(answers);
				const { runner, inner, hook, sent, sentAt, id } = made;
				await made.confirm(true);
				await made.send();
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				await made.send();
				await made.send();
				// Its record stays until a peer removes it, who may bring it back, so this one forgets nothing, and
				// neither does the one that finds nothing stored after that.
				hook.before = fail;
				fifth.resolve(APPLIED);
				expect(await sent[4]).toMatchObject({ status: "applied", recordRetained: true });
				await made.gone();
				fourth.reject(httpError(0, "TIMEOUT"));
				expect(await sent[3]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				await made.send();
				sixth.reject(httpError(0, "TIMEOUT"));
				expect(await sent[5]).toMatchObject({ status: "unknown" });
				// Not that of the attempts before the release. The retry is then settled.
				await expectWindowFrom(made, id, sentAt[3] as number);
				await made.send();
				last.reject(httpError(0, "TIMEOUT"));
				expect(await sent[6]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[6] as number);
			});

			test("the retry window of an applied attempt outlives a release that emptied the store and failed, also when an earlier attempt times out only after that", async () => {
				const [zero, one] = timeouts();
				const [two, three] = timeouts();
				const answers = [zero.promise, one.promise, two.promise, three.promise];
				const made = await sentRepeatedly(3, answers, { acknowledgeDuplicateRisk: () => true });
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				one.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await abandonedByPeer(registry, id);
				two.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				hook.after = fail;
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "unavailable" });
				expect(await inner.entries()).toEqual([]);
				zero.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				await made.send();
				three.reject(httpError(0, "TIMEOUT"));
				expect(await sent[3]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: sentAt[0] });
				await expectWindowFrom(made, id, sentAt[0] as number);
			});

			/**
			 * Two attempts with one key. The release of the first one, which lost its fence, is still open. That of
			 * the second one was confirmed, before the second one was applied. The answers of later ones are `later`.
			 */
			async function releasedWhileAnotherIsOpen(later: Promise<WireMutationResult>[]) {
				const [first, second] = timeouts();
				const { abandon, preservation } = timedOutThenAbandoned(first);
				const made = await releasing([first.promise, second.promise, ...later], abandon);
				const { runner, registry, hook, sent, id } = made;
				await made.send();
				await abandonedByPeer(registry, id);
				preservation.gate.reject(new Error("store down"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				// Compared with the faulted first one, while the release of that one is still open. The store does not
				// confirm that nothing is left, so nothing is forgotten either.
				hook.before = fail;
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				return made;
			}

			test("an attempt that a confirmed release ended bounds nothing, although another release of its key is still open", async () => {
				const [third] = timeouts();
				const made = await releasedWhileAnotherIsOpen([third.promise]);
				const { runner, client, clock, sent, sentAt, id } = made;
				clock.now = (sentAt[0] as number) + DAY - 1_000;
				await made.send();
				expect(clock.now).toBe((sentAt[0] as number) + DAY);
				third.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).toMatchObject({ status: "unknown", sentAt: clock.now });
				expect(listed).not.toHaveProperty("retryBlocked");
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(4);
				await made.confirm(false);
			});

			test("an attempt that a confirmed release ended bounds no later one through another applied one either, once another release of its key failed", async () => {
				const [third, fourth] = timeouts();
				const made = await releasedWhileAnotherIsOpen([third.promise, fourth.promise]);
				const { sent, sentAt, id } = made;
				await made.confirm(true);
				await made.send();
				await made.send();
				third.resolve(APPLIED);
				expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
				fourth.reject(httpError(0, "TIMEOUT"));
				expect(await sent[3]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[2] as number);
			});

			test("a faulted attempt resolved while nothing is stored deletes what this runner saved for its key, and leaves what another one saved since", async () => {
				const { extra, saved } = savedInOrder();
				const [first, second] = timeouts();
				const third = deferred<WireMutationResult>();
				const answers = [first.promise, second.promise, third.promise];
				const made = await sentRepeatedly(2, answers, {
					...extra,
					resolveOutcome: () => "applied",
				});
				const { runner, client, clock, registry, inner, hook, sent, id } = made;
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				second.resolve({ ok: false, code: "FORBIDDEN" });
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				const other = createSharingMutationRunner({
					...extra,
					client,
					registry,
					now: () => clock.now,
				});
				const later = other.submit(scope, grant);
				await until(() => client.sent.length === 3);
				await made.gone();
				expect(saved).toEqual([1, 2, 3]);
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				expect(saved).toEqual([3]);
				third.reject(httpError(0, "TIMEOUT"));
				expect(await later).toMatchObject({ status: "unknown" });
			});

			/** `withOwnIds`, but passes the admission hook on: that then tells of the id of the wrapped registry. */
			const forwardingOwnIds = (registry: IntentRegistry, mapId = renamed): IntentRegistry => ({
				...withOwnIds(registry, mapId),
				begin: async (input) => {
					const begun = await registry.begin(input);
					const { record } = begun;
					return { ...begun, record: { ...record, intentId: mapId(record.intentId) } };
				},
			});

			/**
			 * `grant` admitted twice by a runner whose registry is `forwardingOwnIds`, which answers the first one
			 * only after the hook told of the second when `overlap`. A save waits for `saving`, when set.
			 */
			async function forwardedTwice(
				overlap: boolean,
				answers: Promise<WireMutationResult>[],
				newKey?: () => string,
				extra: Setup["extra"] = {},
			) {
				const { inner, store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					answers,
					...(newKey === undefined ? {} : { newKey }),
				});
				const { client, clock, registry } = made;
				const wait: { saving?: ReturnType<typeof holdNext>; next?: () => Promise<undefined> } = {};
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: forwardingOwnIds(registry),
					retryCommands: {
						save: async () => {
							const { next } = wait;
							delete wait.next;
							await next?.();
						},
						load: () => undefined,
						delete: () => undefined,
					},
					...extra,
				});
				const admission = holdNext(hook, "after");
				const first = runner.submit(scope, grant);
				await admission.reached;
				const [[storedId]] = (await inner.entries()) as [[string, string]];
				if (!overlap) {
					admission.gate.resolve(undefined);
					await until(() => client.sent.length === 1);
				}
				await inner.update(storedId, () => null);
				/** Submits the second one, whose store answer waits when the first one still does. */
				const submitSecond = async () => {
					const admitted = overlap ? holdNext(hook, "after") : undefined;
					const second = runner.submit(scope, grant);
					await admitted?.reached;
					if (overlap) {
						admission.gate.resolve(undefined);
						await until(() => client.sent.length === 1);
					}
					return { second, answer: () => admitted?.gate.resolve(undefined) };
				};
				return { ...made, runner, inner, hook, wait, first, storedId, submitSecond };
			}

			for (const overlap of [false, true]) {
				const answered = overlap
					? "before its registry has answered with an id of its own"
					: "after";
				test(`a sent attempt takes the place of a submission that is undone while its command is saved, with a registry that passes the hook on for another id, submitted ${answered}`, async () => {
					const [first] = timeouts();
					let epoch = 0;
					const made = await forwardedTwice(
						overlap,
						[first.promise],
						undefined,
						withActivityEpoch({} as SharingMutationRunnerOptions, () => epoch),
					);
					const { inner, client, runner, wait, storedId } = made;
					const { second, answer } = await made.submitSecond();
					const [saving, saved] = [deferred<undefined>(), deferred<undefined>()];
					wait.next = () => {
						saving.resolve(undefined);
						return saved.promise;
					};
					answer();
					await saving.promise;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await made.first).toMatchObject({ status: "unknown", concurrentAttempt: true });
					epoch += 1;
					saved.resolve(undefined);
					expect(await second).toMatchObject({ reason: "SCOPE_CHANGED" });
					expect(client.sent).toHaveLength(1);
					expect(await made.registry.get(storedId)).toMatchObject({
						status: "unknown",
						idempotencyKey: keyOf(client.sent[0]),
					});
					expect(await inner.entries()).toHaveLength(1);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				});

				test(`a success leaves the record of a later submission of the same instant and key, with a registry that passes the hook on for another id, submitted ${answered}`, async () => {
					const [first, second] = timeouts();
					const made = await forwardedTwice(
						overlap,
						[first.promise, second.promise],
						() => "one-key",
					);
					const { inner, client, runner, storedId } = made;
					const later = await made.submitSecond();
					later.answer();
					await until(() => client.sent.length === 2);
					const stored = await inner.read(storedId);
					expect(stored).not.toBeNull();
					first.resolve(APPLIED);
					expect(await made.first).toMatchObject({ status: "applied", recordRetained: true });
					expect(await inner.read(storedId)).toBe(stored);
					second.reject(httpError(0, "TIMEOUT"));
					const id = intentOf(await later.second);
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, status: "unknown", inFlight: false },
					]);
				});
			}

			test("a sent attempt handed to a submission takes its place when that is undone, although the registry answers it with another id than the hook told", async () => {
				const { inner, store, hook } = slowStore();
				const [first] = timeouts();
				let epoch = 0;
				const made = setup({ store, retryWindow: window, answers: [first.promise] });
				const { client, clock, registry } = made;
				let storedId = "";
				/** Knows the record by both ids, and answers with the one it was asked for. */
				const as = <T extends { readonly intentId: string }>(record: T, intentId: string): T => ({
					...record,
					intentId,
				});
				let answersRenamed = false;
				const runner = createSharingMutationRunner({
					...withActivityEpoch({} as SharingMutationRunnerOptions, () => epoch),
					client,
					now: () => clock.now,
					registry: {
						...registry,
						begin: async (input) => {
							const begun = await registry.begin(input);
							const { record } = begun;
							return answersRenamed
								? { ...begun, record: as(record, renamed(record.intentId)) }
								: begun;
						},
						transition: async (id, key, change) => {
							const result = await registry.transition(storedId, key, (current) => {
								const next = change(as(current, id));
								return next === undefined || next === null ? next : as(next, storedId);
							});
							const { record } = result;
							return { ...result, record: record === undefined ? undefined : as(record, id) };
						},
					},
				});
				const earlier = runner.submit(scope, grant);
				await until(() => client.sent.length === 1);
				[[storedId]] = (await inner.entries()) as [[string, string]];
				await inner.update(storedId, () => null);
				answersRenamed = true;
				const admission = holdNext(hook, "after");
				const later = runner.submit(scope, grant);
				await admission.reached;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "unknown", concurrentAttempt: true });
				epoch += 1;
				admission.gate.resolve(undefined);
				expect(await later).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(await registry.get(storedId)).toMatchObject({
					status: "unknown",
					idempotencyKey: keyOf(client.sent[0]),
				});
				expect(client.sent).toHaveLength(1);
			});

			test("a submission that started without Web Crypto is in flight while it is sent, with a registry that passes the hook on for another id", async () => {
				const [first] = timeouts();
				const made = setup({ retryWindow: window, answers: [first.promise] });
				const { client, clock } = made;
				const registry = forwardingOwnIds(made.registry);
				const [asked, create] = [deferred<undefined>(), deferred<undefined>()];
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					resolveOutcome: () => "not_applied",
					registry: {
						...registry,
						begin: async (input) => {
							asked.resolve(undefined);
							await create.promise;
							return registry.begin(input);
						},
					},
				});
				const { submitted } = await withoutGlobal("crypto", async () => {
					const started = runner.submit(scope, grant);
					await asked.promise;
					return { submitted: started };
				});
				create.resolve(undefined);
				await until(() => client.sent.length === 1);
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).toMatchObject({ status: "pending", inFlight: true });
				const id = listed?.intentId as string;
				for (const method of ["retry", "reconcile", "abandon"] as const)
					expect(await runner[method](scope, project, id)).toMatchObject(inFlight);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await submitted).toMatchObject({ status: "unknown", intentId: id });
				expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
				expect(client.sent).toHaveLength(1);
			});

			test("a submission that a peer changed before it was confirmed counts for the id that was answered, with a registry that passes the hook on for another id", async () => {
				const { inner, store, hook } = slowStore();
				const deleted: string[] = [];
				const [first] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [first.promise],
				});
				const { client, clock, registry } = made;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: forwardingOwnIds(registry),
					resolveOutcome: () => "not_applied",
					retryCommands: {
						save: () => undefined,
						load: () => undefined,
						delete: (id) => void deleted.push(id),
					},
				});
				const admission = holdNext(hook, "after");
				const earlier = runner.submit(scope, grant);
				await admission.reached;
				const [[storedId]] = (await inner.entries()) as [[string, string]];
				await inner.update(storedId, () => null);
				hook.readBack = true;
				hook.after = async () => {
					await registry.transition(storedId, "one-key", (current) => ({
						...current,
						status: "unknown",
						attempts: 2,
					}));
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				delete hook.readBack;
				const stored = await inner.read(storedId);
				expect(stored).not.toBeNull();
				admission.gate.resolve(undefined);
				await until(() => client.sent.length === 1);
				first.resolve(APPLIED);
				// The record is the later one's, although both were made at one instant.
				expect(await earlier).toMatchObject({ status: "applied", recordRetained: true });
				expect(await inner.read(storedId)).toBe(stored);
				expect(deleted).toEqual([]);
			});

			test("a submission that a peer changed before it was confirmed asks for no delete, with a registry that passes the hook on for another id", async () => {
				const { inner, store, hook } = slowStore();
				const deleted: string[] = [];
				const made = setup({ store, retryWindow: window });
				const { client, clock, registry } = made;
				const runner = createSharingMutationRunner({
					client,
					now: () => clock.now,
					registry: forwardingOwnIds(registry),
					resolveOutcome: () => "not_applied",
					retryCommands: {
						save: () => undefined,
						load: () => undefined,
						delete: (id) => void deleted.push(id),
					},
				});
				hook.readBack = true;
				hook.after = async (id) => {
					const written = await registry.get(id);
					if (written === undefined) throw new Error("no record");
					const changed = serializeIntentRecord({ ...written, status: "unknown", attempts: 2 });
					await inner.update(id, () => changed);
				};
				const blocked = await runner.submit(scope, grant);
				expect(blocked).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await runner.reconcile(scope, project, intentOf(blocked))).toMatchObject({
					status: "not_applied",
				});
				expect(await inner.entries()).toEqual([]);
				expect(deleted).toEqual([]);
				expect(client.sent).toEqual([]);
			});

			test("a sent attempt that times out before a later submission is answered takes its place once that is undone, with a registry that passes the hook on for another id", async () => {
				const [first] = timeouts();
				let epoch = 0;
				const made = await forwardedTwice(
					true,
					[first.promise],
					undefined,
					withActivityEpoch({} as SharingMutationRunnerOptions, () => epoch),
				);
				const { inner, client, runner, storedId } = made;
				const { second, answer } = await made.submitSecond();
				first.reject(httpError(0, "TIMEOUT"));
				expect(await made.first).toMatchObject({ status: "unknown", concurrentAttempt: true });
				epoch += 1;
				answer();
				expect(await second).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(await inner.entries()).toHaveLength(1);
				expect(await made.registry.get(storedId)).toMatchObject({
					status: "unknown",
					idempotencyKey: keyOf(client.sent[0]),
				});
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(1);
			});

			for (const ends of ["applied", "refused"] as const) {
				test(`an attempt ${ends} before a later submission of the same instant and key is answered leaves its record in flight, with a registry that passes the hook on for another id`, async () => {
					const [first, second] = timeouts();
					const made = await forwardedTwice(true, [first.promise, second.promise], () => "one-key");
					const { inner, client, runner, storedId } = made;
					const later = await made.submitSecond();
					const stored = await inner.read(storedId);
					expect(stored).not.toBeNull();
					first.resolve(ends === "applied" ? APPLIED : { ok: false, code: "FORBIDDEN" });
					expect(await made.first).toMatchObject(
						ends === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", concurrentAttempt: true },
					);
					const id = renamed(storedId);
					expect(await made.registry.get(storedId)).toMatchObject({ idempotencyKey: "one-key" });
					if (ends === "applied") expect(await inner.read(storedId)).toBe(stored);
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, inFlight: true },
					]);
					expect(await runner.retry(scope, project, id)).toMatchObject(inFlight);
					expect(client.sent).toHaveLength(1);
					later.answer();
					await until(() => client.sent.length === 2);
					second.reject(httpError(0, "TIMEOUT"));
					expect(await later.second).toMatchObject({ status: "unknown", intentId: id });
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, status: "unknown", inFlight: false },
					]);
				});
			}

			for (const known of [false, true]) {
				test(`an attempt whose registry answered only after an earlier one with its key was applied is restored when it times out, with a registry that passes the hook on and ${known ? "is known to answer" : "answers for the first time"} with ids of its own`, async () => {
					const [first, second] = timeouts();
					const made = await forwardedTwice(
						!known,
						[first.promise, second.promise],
						() => "one-key",
					);
					const { inner, hook, client, runner, storedId } = made;
					const admission = known ? holdNext(hook, "after") : undefined;
					const later = await made.submitSecond();
					await admission?.reached;
					first.resolve(APPLIED);
					expect(await made.first).toMatchObject({ status: "applied", recordRetained: true });
					admission?.gate.resolve(undefined);
					later.answer();
					await until(() => client.sent.length === 2);
					await inner.update(storedId, () => null);
					second.reject(httpError(0, "TIMEOUT"));
					const id = intentOf(await later.second);
					expect(await made.registry.get(storedId)).toMatchObject({ status: "unknown" });
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(3);
				});
			}

			/** The tenant that `underAnotherTenant` stores for. */
			const innerScope = { ...scope, tenant: "tenant_inner" };
			/**
			 * An application's registry that passes the admission hook on, but admits `grant` for a tenant of its
			 * own, so that the hook tells of another id than the runner calculates. It answers with the id that is
			 * stored, or, when it `maps`, with the one that the runner calculates.
			 */
			async function underAnotherTenant(
				registry: IntentRegistry,
				maps: boolean,
			): Promise<IntentRegistry> {
				/** The ids of `grant` in one scope. */
				const idsIn = async (from: typeof scope) => {
					const made = setup({ answers: [httpError(0, "TIMEOUT")] });
					await made.runner.submit(from, grant);
					const [record] = await made.registry.list(from, project);
					if (record === undefined) throw new Error("no record");
					return { intentId: record.intentId, resourceDigest: record.resourceDigest };
				};
				const [stored, calculated] = [await idsIn(innerScope), await idsIn(scope)];
				const inward = <T extends object>(record: T): T => ({ ...record, ...stored });
				const outward = <T extends object>(record: T): T =>
					maps ? { ...record, ...calculated } : record;
				return {
					...registry,
					begin: async (input) => {
						const begun = await registry.begin({ ...input, scope: innerScope });
						return { ...begun, record: outward(begun.record) };
					},
					get: async () => {
						const record = await registry.get(stored.intentId);
						return record === undefined ? undefined : outward(record);
					},
					transition: async (_id, key, change) => {
						const result = await registry.transition(stored.intentId, key, (current) => {
							const next = change(outward(current));
							return next === undefined || next === null ? next : inward(next);
						});
						const { record } = result;
						return { ...result, record: record === undefined ? undefined : outward(record) };
					},
					list: async (_from, resource) => (await registry.list(innerScope, resource)).map(outward),
					preserve: async (record, at) => {
						const kept = await registry.preserve(inward(record), at);
						return { ...kept, record: outward(kept.record) };
					},
				};
			}

			test("a retry after a reload that times out while a submission waits for its registry takes the place of that one once it is undone, when the hook told of another id", async () => {
				const { store, hook, inner: entries } = slowStore();
				const [retried] = timeouts();
				let epoch = 0;
				const made = setup({
					store,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT"), retried.promise],
				});
				const { client, clock } = made;
				const registry = await underAnotherTenant(made.registry, true);
				const options = { client, registry, now: () => clock.now };
				const id = intentOf(await createSharingMutationRunner(options).submit(scope, grant));
				const runner = createSharingMutationRunner(
					withActivityEpoch(options as SharingMutationRunnerOptions, () => epoch),
				);
				const retrying = runner.retry(scope, project, id, { command: grant });
				await until(() => client.sent.length === 2);
				const [[storedId]] = (await entries.entries()) as [[string, string]];
				expect(storedId).not.toBe(id);
				await entries.update(storedId, () => null);
				const admission = holdNext(hook, "after");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				retried.reject(httpError(0, "TIMEOUT"));
				expect(await retrying).toMatchObject({ status: "unknown", concurrentAttempt: true });
				epoch += 1;
				admission.gate.resolve(undefined);
				expect(await submitted).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(await registry.get(id)).toMatchObject({
					status: "unknown",
					idempotencyKey: keyOf(client.sent[0]),
				});
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(client.sent).toHaveLength(2);
			});

			test("every intent is in flight before a registry has told of a submission, once it has answered with the id that its hook told instead of the calculated one", async () => {
				const { store, hook } = slowStore();
				const made = setup({ store, retryWindow: window, answers: [httpError(0, "TIMEOUT")] });
				const { client, clock } = made;
				const registry = await underAnotherTenant(made.registry, false);
				const runner = createSharingMutationRunner({ client, registry, now: () => clock.now });
				const id = intentOf(await runner.submit(scope, grant));
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, inFlight: false },
				]);
				const admission = holdNext(hook, "before");
				const submitted = runner.submit(scope, grant);
				await admission.reached;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, inFlight: true },
				]);
				expect(await runner.retry(scope, project, id)).toMatchObject(inFlight);
				admission.gate.resolve(undefined);
				expect(await submitted).toMatchObject({ reason: "UNRESOLVED_INTENT", intentId: id });
				expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
				expect(client.sent).toHaveLength(1);
			});

			test("a claim is not sent once a submission that a peer changed before it was confirmed has replaced it, with a registry known to answer with ids of its own", async () => {
				const { inner: entries, store, hook } = slowStore();
				const deleted: string[] = [];
				const made = setup({ store, retryWindow: window, answers: [httpError(0, "TIMEOUT")] });
				const { client, clock, registry } = made;
				const keyed: NonNullable<Parameters<typeof withKeyedRetryCommands>[1]> = {
					hasSaveStore: () => false,
					hasLoadStore: () => false,
					// As when the application passes its store only after the submissions.
					hasDeleteStore: () => true,
					mark: () => 0,
					save: () => false,
					load: () => undefined,
					delete: (_id, key) => void deleted.push(key),
				};
				const runner = createSharingMutationRunner(
					withKeyedRetryCommands(
						{
							client,
							now: () => clock.now,
							registry: forwardingOwnIds(registry),
							resolveOutcome: () => "not_applied",
						},
						keyed,
					),
				);
				const id = intentOf(await runner.submit(scope, grant));
				const claim = holdNext(hook, "after");
				const retrying = runner.retry(scope, project, id);
				await claim.reached;
				const storedId = renamed(id);
				await entries.update(storedId, () => null);
				hook.readBack = true;
				hook.after = async () => {
					const written = await registry.get(storedId);
					if (written === undefined) throw new Error("no record");
					const changed = serializeIntentRecord({ ...written, status: "unknown", attempts: 2 });
					await entries.update(storedId, () => changed);
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ ...inFlight, intentId: id });
				delete hook.readBack;
				claim.gate.resolve(undefined);
				expect(await retrying).toEqual({ status: "blocked", reason: "NOT_FOUND" });
				expect(client.sent).toHaveLength(1);
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "not_applied",
				});
				expect(await entries.entries()).toEqual([]);
				expect(deleted).toEqual([]);
			});

			for (const [stricter, change] of [
				["a shorter retention", { retentionMs: 10_000 }],
				["an undeclared retention", { retentionMs: null }],
				["more attempts", { attempts: 4 }],
			] as const) {
				test(`an attempt whose fence was too loose for an applied one, and is gone when it looks again, keeps ${stricter} of that fence`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise]);
					const { registry, inner: entries, hook, sent, sentAt, id } = made;
					await registry.transition(id, "one-key", (current) => ({ ...current, ...change }));
					const preservation = holdNext(hook, "after");
					second.reject(httpError(0, "TIMEOUT"));
					await preservation.reached;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await entries.update(id, () => null);
					preservation.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						createdAt: sentAt[1],
						sentAt: sentAt[0],
						retentionMs: DAY,
						...change,
					});
				});
			}

			/**
			 * Two attempts with one key. The store has deleted the record of the second one, which was refused, but
			 * has not said so yet. A peer has stored `peers` since, and the first one was applied, found that, and
			 * has ended.
			 */
			async function refusedWhilePeerWasSeen(more: Promise<WireMutationResult>[] = []) {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise, ...more], {
					retryCommands,
				});
				const { registry, inner: entries, hook, sent, id } = made;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
				const refusal = holdNext(hook, "after");
				second.resolve({ ok: false, code: "FORBIDDEN" });
				await refusal.reached;
				await entries.update(id, () => peers);
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(calls).toEqual(["save", "save"]);
				return { ...made, calls, peers, refusal };
			}

			for (const found of ["a peer's record", "nothing", "no answer"] as const) {
				test(`a refusal confirmed only after a success found another key and ended asks the store again before it forgets the command, and finds ${found}`, async () => {
					const made = await refusedWhilePeerWasSeen();
					const { calls, inner: entries, hook, sent, id, peers, refusal } = made;
					if (found === "nothing") await entries.update(id, () => null);
					if (found === "no answer") hook.read = fail;
					refusal.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied", code: "FORBIDDEN" });
					expect(calls).toEqual(["save", "save", ...(found === "nothing" ? ["delete"] : [])]);
					expect(await entries.read(id)).toBe(found === "nothing" ? null : peers);
				});
			}

			for (const state of ["is running", "has timed out"] as const) {
				test(`a refusal that asked the store again keeps the command for a later submission of its key that ${state} by the time it is answered`, async () => {
					const [later] = timeouts();
					const made = await refusedWhilePeerWasSeen([later.promise]);
					const { runner, client, calls, refusal, hook, sent, id } = made;
					await made.gone();
					const [asked, answer] = [deferred<undefined>(), deferred<undefined>()];
					hook.found = () => {
						asked.resolve(undefined);
						return answer.promise;
					};
					refusal.gate.resolve(undefined);
					await asked.promise;
					await made.send();
					const timeOut = async () => {
						later.reject(httpError(0, "TIMEOUT"));
						expect(await sent[2]).toMatchObject({ status: "unknown" });
					};
					if (state === "has timed out") await timeOut();
					answer.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					if (state === "is running") await timeOut();
					expect(calls).toEqual(["save", "save", "save"]);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(4);
				});
			}

			for (const found of ["a peer's record", "nothing", "no answer"] as const) {
				test(`a success asks the store again for a refusal that took the place of the one it was asking about, and finds ${found}`, async () => {
					const made = await refusedBeforePeer("for the store");
					const { calls, inner: entries, hook, id, peers, applied, handoff, firstSettles } = made;
					handoff.resolve(undefined);
					await entries.update(id, () => null);
					const [asked, answer] = [deferred<undefined>(), deferred<undefined>()];
					hook.read = () => {
						asked.resolve(undefined);
						return answer.promise;
					};
					firstSettles?.gate.resolve(undefined);
					await asked.promise;
					await made.refuseAnother();
					if (found === "a peer's record") await entries.update(id, () => peers);
					// The read that waits has taken its hook, so this is for the next one.
					if (found === "no answer") hook.read = fail;
					answer.resolve(undefined);
					expect(await applied).toMatchObject({ status: "applied" });
					expect(calls).toEqual([
						...Array(4).fill("save"),
						...(found === "nothing" ? ["delete"] : []),
					]);
					expect(await entries.read(id)).toBe(found === "a peer's record" ? peers : null);
				});
			}

			for (const failed of ["before", "after"] as const) {
				test(`the retry window kept by a release that failed ${failed} a fault was observed ${failed === "before" ? "is forgotten" : "stays"} once that fault is resolved and nothing is stored`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const last = deferred<WireMutationResult>();
					const before = failed === "before";
					const answers = [...(before ? [first.promise] : []), second.promise, last.promise];
					const made = await sentRepeatedly(1, answers, {
						resolveOutcome,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, inner: entries, hook, sent, sentAt, id } = made;
					const failRelease = async () => {
						await abandonedByPeer(registry, id);
						hook.after = fail;
						expect(await runner.release(scope, project, id)).toMatchObject({
							status: "unavailable",
						});
						expect(await entries.entries()).toEqual([]);
					};
					if (before) {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						await failRelease();
						await made.send();
					}
					await made.gone();
					hook.before = fail;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent.at(-1)).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const reconciling = runner.reconcile(scope, project, id);
					await asked;
					// Recovers the fault while the resolver is asked about it.
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown" });
					if (!before) await failRelease();
					resolution.resolve("applied");
					const resolved = await reconciling;
					expect(resolved).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
					expect(resolved).not.toHaveProperty("recordRetained");
					expect(await entries.entries()).toEqual([]);
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent.at(-1)).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt.at(before ? -1 : 0) as number);
				});
			}

			for (const fails of [false, true]) {
				test(`an attempt made after a release that is still open, and settled by a later one which the store failed to settle, bounds others until one is settled, and the released one ${fails ? "does once that release fails" : "only until that release is confirmed"}`, async () => {
					const [first, second] = timeouts();
					const [third, fourth] = timeouts();
					const [last] = timeouts();
					const answers = [first, second, third, fourth].map(({ promise }) => promise);
					answers.push(Promise.resolve(APPLIED), last.promise);
					const made = await releasing(answers, abandonedHere(first));
					const { inner: entries, hook, sent, sentAt, id } = made;
					await made.send();
					await made.send();
					hook.before = fail;
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
					await made.gone();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await entries.entries()).toEqual([]);
					await made.send();
					fourth.reject(httpError(0, "TIMEOUT"));
					expect(await sent[3]).toMatchObject({ status: "unknown" });
					await made.expectBoundByFirst();
					await made.confirm(fails);
					// A peer may bring back the record of the third one, so the window of the second one stays too.
					await expectWindowFrom(made, id, sentAt[fails ? 0 : 1] as number);
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[4]).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt[4] as number);
				});
			}

			const refusal: WireMutationResult = { ok: false, code: "FORBIDDEN" };
			/** An application's copy of the kit's registry: it passes the hook on, but is not known to. */
			const copied = (registry: IntentRegistry): IntentRegistry => ({ ...registry });
			/** One that passes no hook on. */
			const untold = (registry: IntentRegistry): IntentRegistry => ({
				...registry,
				begin: (input) =>
					registry.begin(
						"projected" in input
							? { scope: input.scope, projected: input.projected }
							: { scope: input.scope, command: input.command },
					),
			});

			/** One that passes the hook on for the first two submissions only. */
			const untoldLater = (registry: IntentRegistry): IntentRegistry => {
				const silent = untold(registry);
				let begins = 0;
				return {
					...registry,
					begin: (input) => {
						begins += 1;
						return (begins <= 2 ? registry : silent).begin(input);
					},
				};
			};

			/**
			 * A runner whose registry is `wrap` of the kit's. Nothing is submitted yet. A save waits for
			 * `saves.gate`, and whatever waits while `epoch.now` changes is not sent.
			 */
			async function through(
				wrap: (registry: IntentRegistry) => IntentRegistry,
				answers: NonNullable<Setup["answers"]>,
				{ newKey, extra = {} }: Pick<Setup, "newKey" | "extra"> = {},
			) {
				const { inner, store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					answers,
					...(newKey === undefined ? {} : { newKey }),
				});
				const { client, clock, registry } = made;
				const calls: string[] = [];
				const saves: { gate?: Promise<undefined> } = {};
				const epoch = { now: 0 };
				const options: SharingMutationRunnerOptions = {
					client,
					registry: wrap(registry),
					now: () => clock.now,
					onInvitationIssued: () => undefined,
					retryCommands: {
						save: async () => {
							calls.push("save");
							await saves.gate;
						},
						load: () => undefined,
						delete: () => void calls.push("delete"),
					},
					...extra,
				};
				const runner = createSharingMutationRunner(withActivityEpoch(options, () => epoch.now));
				const sent = (count: number) => until(() => client.sent.length === count);
				/** The id and the text of the one record that is stored. */
				const stored = async () => {
					const entries = await inner.entries();
					expect(entries).toHaveLength(1);
					return entries[0] as readonly [string, string];
				};
				return { client, clock, registry, runner, inner, hook, calls, saves, epoch, sent, stored };
			}

			/** Another tab stores `record` again: the page holds no command for a retry of it. */
			async function expectNoCommand(
				{
					runner,
					inner,
					client,
				}: Pick<Awaited<ReturnType<typeof through>>, "runner" | "inner" | "client">,
				[storedId, record]: readonly [string, string],
				id = storedId,
			) {
				const before = client.sent.length;
				await inner.update(storedId, () => record);
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
				expect(client.sent).toHaveLength(before);
			}

			for (const replayed of [false, true]) {
				const answering = replayed ? "whose store runs its callback twice" : "that maps ids";

				/** Runners that have heard nothing yet of their registry, which is `underAnotherTenant`. */
				const unheard = async (answers: NonNullable<Setup["answers"]>) => {
					const { inner, store, hook } = slowStore();
					const twice: IntentStore = {
						...store,
						update: (id, change) =>
							store.update(id, (current) => {
								change(current);
								return change(current);
							}),
					};
					const made = setup({ store: replayed ? twice : store, retryWindow: window, answers });
					const { client, clock } = made;
					const registry = await underAnotherTenant(made.registry, true);
					const asked: string[] = [];
					const start = () =>
						createSharingMutationRunner({
							client,
							registry,
							now: () => clock.now,
							resolveOutcome: ({ idempotencyKey }) => {
								asked.push(idempotencyKey);
								return "not_applied";
							},
						});
					return { inner, hook, client, asked, start };
				};

				test(`a submission is in flight under the calculated id from when it is stored until it is answered, with a registry ${answering} and whose hook tells of another one`, async () => {
					const [first] = timeouts();
					const { client, inner, hook, asked, start } = await unheard([first.promise]);
					const runner = start();
					const admission = holdNext(hook, "after");
					const submitted = runner.submit(scope, grant);
					await admission.reached;
					const before = await inner.entries();
					const [listed] = await runner.unresolved(scope, project);
					expect(listed).toMatchObject({ inFlight: true, retryBlocked: "IN_FLIGHT" });
					const id = listed?.intentId as string;
					expect(before.map(([storedId]) => storedId)).not.toContain(id);
					expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject(
						inFlight,
					);
					expect(await runner.reconcile(scope, project, id)).toMatchObject(inFlight);
					expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
					expect(asked).toEqual([]);
					expect(client.sent).toEqual([]);
					expect(await inner.entries()).toEqual(before);
					admission.gate.resolve(undefined);
					await until(() => client.sent.length === 1);
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, inFlight: true },
					]);
					expect(await runner.reconcile(scope, project, id)).toMatchObject(inFlight);
					first.reject(httpError(0, "TIMEOUT"));
					expect(await submitted).toMatchObject({ status: "unknown", intentId: id });
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, inFlight: false },
					]);
				});

				for (const method of ["retry", "reconcile"] as const) {
					test(`a ${method} that claimed the intent before a submission leaves its record alone until it is answered, with a registry ${answering} and whose hook tells of another one`, async () => {
						const [second] = timeouts();
						const made = await unheard([httpError(0, "TIMEOUT"), second.promise]);
						const { client, inner, hook, asked, start } = made;
						const id = intentOf(await start().submit(scope, grant));
						const runner = start();
						const [reading, read] = [deferred<undefined>(), deferred<undefined>()];
						hook.read = () => {
							reading.resolve(undefined);
							return read.promise;
						};
						const started =
							method === "retry"
								? runner.retry(scope, project, id, { command: grant })
								: runner.reconcile(scope, project, id);
						await reading.promise;
						const [[storedId]] = (await inner.entries()) as [[string, string]];
						await inner.update(storedId, () => null);
						const admission = holdNext(hook, "after");
						const submitted = runner.submit(scope, grant);
						await admission.reached;
						const written = await inner.read(storedId);
						expect(written).not.toBeNull();
						read.resolve(undefined);
						expect(await started).toMatchObject(inFlight);
						expect(asked).toEqual([]);
						expect(client.sent).toHaveLength(1);
						expect(await inner.read(storedId)).toBe(written);
						admission.gate.resolve(undefined);
						await until(() => client.sent.length === 2);
						second.resolve(APPLIED);
						expect(await submitted).toMatchObject({ status: "applied" });
						expect(await inner.entries()).toEqual([]);
					});
				}

				for (const ends of ["throws", "admits nothing"] as const) {
					test(`a submission leaves nothing in flight once its registry ${ends}, with one ${answering} and whose hook tells of another one`, async () => {
						const { client, inner, hook, start } = await unheard([httpError(0, "TIMEOUT")]);
						if (ends === "admits nothing") await start().submit(scope, grant);
						const before = client.sent.length;
						const runner = start();
						const admission = holdNext(hook, "after");
						const submitted = runner.submit(scope, grant);
						await admission.reached;
						expect(await runner.unresolved(scope, project)).toMatchObject([{ inFlight: true }]);
						if (ends === "throws") admission.gate.reject(new Error("store down"));
						else admission.gate.resolve(undefined);
						expect(await submitted).toMatchObject(
							ends === "throws" ? { status: "unavailable" } : { reason: "UNRESOLVED_INTENT" },
						);
						const [listed] = await runner.unresolved(scope, project);
						expect(listed).toMatchObject({ inFlight: false });
						expect(client.sent).toHaveLength(before);
						const id = listed?.intentId as string;
						expect(await runner.reconcile(scope, project, id)).toMatchObject({
							status: "not_applied",
						});
						expect(await inner.entries()).toEqual([]);
					});
				}
			}

			for (const told of [true, false]) {
				const using = told
					? "with the kit's registry"
					: "with a registry that passes the hook on for another id";

				/**
				 * Two submissions have one key. The one that started last was stored first, and has ended: its answer
				 * is confirmed at `confirmed`. Then the one that started first was stored, and a peer turned its
				 * record into `peers` before the store answered.
				 */
				const overtaken = async (
					confirmed: "before it was stored" | "before it was answered" | "after it was answered",
					peers: { status: "unknown"; attempts: number; idempotencyKey?: string },
				) => {
					const [first] = timeouts();
					const made = await through(
						told ? (registry) => registry : forwardingOwnIds,
						[first.promise],
						{ newKey: () => "one-key" },
					);
					const { runner, inner, hook, registry } = made;
					const storing = holdNext(hook, "before");
					const early = runner.submit(scope, grant);
					await storing.reached;
					const late = runner.submit(scope, grant);
					await made.sent(1);
					const [storedId] = await made.stored();
					// While a registry may have created the record without telling, no refusal deletes it.
					if (!told) await inner.update(storedId, () => null);
					const ending = holdNext(hook, "after");
					first.resolve(told ? refusal : APPLIED);
					await ending.reached;
					expect(await inner.entries()).toEqual([]);
					const confirm = async () => {
						ending.gate.resolve(undefined);
						expect(await late).toMatchObject({ status: told ? "not_applied" : "applied" });
					};
					if (confirmed === "before it was stored") await confirm();
					const answer = holdNext(hook, "after");
					storing.gate.resolve(undefined);
					await answer.reached;
					const written = await registry.get(storedId);
					if (written === undefined) throw new Error("no record");
					await inner.update(storedId, () => serializeIntentRecord({ ...written, ...peers }));
					if (confirmed === "before it was answered") await confirm();
					hook.readBack = true;
					answer.gate.resolve(undefined);
					expect(await early).toMatchObject({ status: "blocked", intentStatus: "unknown" });
					delete hook.readBack;
					if (confirmed === "after it was answered") await confirm();
					return { ...made, id: told ? storedId : renamed(storedId) };
				};

				for (const confirmed of [
					"before it was stored",
					"before it was answered",
					"after it was answered",
				] as const) {
					test(`a submission that a peer claimed keeps its command when a later one with its key, stored first, is confirmed as ended ${confirmed}, ${using}`, async () => {
						const made = await overtaken(confirmed, { status: "unknown", attempts: 2 });
						const { runner, client, id } = made;
						expect(client.sent).toHaveLength(1);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(2);
					});
				}

				test(`a submission that a peer replaced holds no command for the key of that peer once the intent was superseded, ${using}`, async () => {
					const { runner, client, id } = await overtaken("before it was stored", {
						status: "unknown",
						attempts: 1,
						idempotencyKey: "peer-key",
					});
					expect(await runner.retry(scope, project, id)).toMatchObject({
						reason: "RETRY_COMMAND_UNAVAILABLE",
					});
					expect(client.sent).toHaveLength(1);
				});
			}

			for (const [registryKind, wrap, other] of [
				["another submission of its command", copied, grant],
				[
					"a submission of another command, whose registry uses its own ids,",
					forwardingOwnIds,
					invite,
				],
			] as const) {
				for (const ending of ["applied", "refused", "undone"] as const) {
					for (const then of ["fails", "is admitted"] as const) {
						test(`the command of an attempt that is ${ending} is deleted after a double click, also while ${registryKind} is not answered yet, which then ${then}`, async () => {
							const [first] = timeouts();
							const saved = deferred<undefined>();
							const undone = ending === "undone";
							const made = await through(wrap, undone ? [] : [first.promise]);
							const { runner, client, inner, hook, calls, saves, epoch } = made;
							if (undone) saves.gate = saved.promise;
							const attempt = runner.submit(scope, grant);
							await until(() => (undone ? calls : client.sent).length === 1);
							const record = await made.stored();
							expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
							const deletion = holdNext(hook, "after");
							if (undone) epoch.now += 1;
							saved.resolve(undefined);
							first.resolve(ending === "applied" ? APPLIED : refusal);
							await deletion.reached;
							expect(await inner.entries()).toEqual([]);
							const unanswered = holdNext(hook, "before");
							const later = runner.submit(scope, other);
							await unanswered.reached;
							deletion.gate.resolve(undefined);
							expect(await attempt).toMatchObject(
								undone
									? { reason: "SCOPE_CHANGED" }
									: { status: ending === "applied" ? "applied" : "not_applied" },
							);
							expect(calls).toEqual(["save", "delete"]);
							if (then === "fails") {
								unanswered.gate.reject(new Error("store down"));
								expect(await later).toMatchObject({ status: "unavailable" });
								expect(calls).toEqual(["save", "delete"]);
							} else {
								unanswered.gate.resolve(undefined);
								expect(await later).toMatchObject({ status: "applied" });
								expect(calls).toEqual(["save", "delete", "save", "delete"]);
							}
							const id = wrap === copied ? record[0] : renamed(record[0]);
							await expectNoCommand(made, record, id);
						});
					}
				}
			}

			test("a double click that is only answered once the attempt it saw was settled does not hold the command again", async () => {
				const [first] = timeouts();
				const made = await through(copied, [first.promise]);
				const { runner, inner, hook, calls } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const record = await made.stored();
				const seen = holdNext(hook, "after");
				const again = runner.submit(scope, grant);
				await seen.reached;
				await inner.update(record[0], () => null);
				first.resolve(APPLIED);
				const applied = await attempt;
				expect(applied).toMatchObject({ status: "applied" });
				expect(applied).not.toHaveProperty("recordRetained");
				expect(calls).toEqual(["save", "delete"]);
				seen.gate.resolve(undefined);
				expect(await again).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				await expectNoCommand(made, record);
			});

			/**
			 * `command` was sent with `one-key` by a runner whose registry is `wrap` of the kit's, clicked twice and
			 * applied. The store has deleted its record, which it confirms only at `deletion`. A third submission,
			 * `later`, waits for the store at `unanswered`.
			 */
			async function appliedNotConfirmed(
				wrap: (registry: IntentRegistry) => IntentRegistry,
				command: typeof grant | typeof invite,
				answers: Promise<WireMutationResult>[],
				extra: Setup["extra"] = {},
			) {
				const [first] = timeouts();
				const made = await through(wrap, [first.promise, ...answers], {
					newKey: () => "one-key",
					extra,
				});
				const { runner, clock, inner, hook } = made;
				const startedAt = clock.now;
				const attempt = runner.submit(scope, command);
				await made.sent(1);
				const record = await made.stored();
				expect(await runner.submit(scope, command)).toMatchObject(inFlight);
				const deletion = holdNext(hook, "after");
				first.resolve({
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					...(command === invite ? { invitation: { id: "inv_1", token: "tok_SECRET" } } : {}),
				});
				await deletion.reached;
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				const unanswered = holdNext(hook, "before");
				const later = runner.submit(scope, command);
				await unanswered.reached;
				const id = wrap === forwardingOwnIds ? renamed(record[0]) : record[0];
				return { ...made, startedAt, attempt, record, deletion, unanswered, later, id };
			}
			/** The same, and the store has confirmed the deletion while `later` waits. */
			async function appliedWhileUnanswered(...of: Parameters<typeof appliedNotConfirmed>) {
				const made = await appliedNotConfirmed(...of);
				made.deletion.gate.resolve(undefined);
				await until(() => made.calls.length === 2);
				expect(made.calls).toEqual(["save", "delete"]);
				return made;
			}

			/** The one record that is stored can be retried up to just before `start + DAY`, and is not. */
			async function expectBlockedFrom(
				{ runner, client, clock }: Pick<ReturnType<typeof setup>, "runner" | "client" | "clock">,
				id: string,
				start: number,
			) {
				const before = client.sent.length;
				clock.now = start + DAY;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, inFlight: false, retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
				expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				expect(client.sent).toHaveLength(before);
				clock.now -= 1;
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
			}

			const registries = [
				["a registry that passes the hook on", copied],
				["a registry that passes the hook on for another id", forwardingOwnIds],
				["a registry that passes no hook on", untold],
				["a registry that passes the hook on for earlier submissions only", untoldLater],
			] as const;

			for (const [registryKind, wrap] of registries) {
				for (const state of ["has ended", "hands its invitation over"] as const) {
					test(`an applied attempt bounds nothing once a submission that waited for the store while that was confirmed fails, when the attempt ${state} by then, with ${registryKind}`, async () => {
						const [handed, handoff] = [deferred<undefined>(), deferred<undefined>()];
						const [last] = timeouts();
						const made = await appliedWhileUnanswered(wrap, invite, [last.promise], {
							onInvitationIssued: async () => {
								handed.resolve(undefined);
								await handoff.promise;
								return undefined;
							},
						});
						const { runner, clock, inner, calls, attempt, unanswered, later, id } = made;
						await handed.promise;
						const end = async () => {
							handoff.resolve(undefined);
							expect(await attempt).toMatchObject({ status: "applied" });
						};
						if (state === "has ended") await end();
						unanswered.gate.reject(new Error("store down"));
						expect(await later).toMatchObject({ status: "unavailable" });
						if (state === "hands its invitation over") await end();
						expect(await inner.entries()).toEqual([]);
						await expectNoCommand(made, made.record, id);
						await inner.update(made.record[0], () => null);
						expect(calls).toEqual(["save", "delete"]);
						clock.now += 1_000;
						const start = clock.now;
						const fresh = runner.submit(scope, invite);
						await made.sent(2);
						last.reject(httpError(0, "TIMEOUT"));
						expect(await fresh).toMatchObject({ status: "unknown" });
						await expectWindowFrom(made, id, start);
					});
				}
			}

			for (const [registryKind, wrap] of registries) {
				test(`an applied attempt bounds nothing once a submission that waited for the store has failed and another one, which waited longer, has ended, with ${registryKind}`, async () => {
					// Of another intent, where that counts for this one too: it then ends without a failure.
					const ownIds = wrap === forwardingOwnIds;
					const [last] = timeouts();
					const made = await appliedWhileUnanswered(wrap, grant, [
						...(ownIds ? [Promise.resolve(APPLIED)] : []),
						last.promise,
					]);
					const { runner, client, clock, inner, hook, attempt, unanswered, later, id } = made;
					expect(await attempt).toMatchObject({ status: "applied" });
					const waiting = holdNext(hook, "before");
					const longer = runner.submit(scope, ownIds ? { ...grant, role: "editor" } : grant);
					await waiting.reached;
					unanswered.gate.reject(new Error("store down"));
					expect(await later).toMatchObject({ status: "unavailable" });
					if (ownIds) waiting.gate.resolve(undefined);
					else waiting.gate.reject(new Error("store down"));
					expect(await longer).toMatchObject({ status: ownIds ? "applied" : "unavailable" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const before = client.sent.length;
					const fresh = runner.submit(scope, grant);
					await made.sent(before + 1);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});

				for (const ends of ["fails", "finds that a peer claimed it"] as const) {
					test(`an applied attempt bounds a record that was stored with its key by a submission that ${ends} before the store confirms that attempt, until a later one is settled, with ${registryKind}`, async () => {
						const [last] = timeouts();
						const made = await appliedNotConfirmed(wrap, grant, [last.promise], {
							resolveOutcome: () => "applied",
						});
						const { runner, clock, inner, hook, deletion, unanswered, later, id } = made;
						if (ends === "fails") hook.after = fail;
						else changedBeforeReadBack(made);
						unanswered.gate.resolve(undefined);
						expect(await later).toMatchObject(
							ends === "fails" ? { status: "unavailable" } : inFlight,
						);
						delete hook.readBack;
						deletion.gate.resolve(undefined);
						expect(await made.attempt).toMatchObject({ status: "applied" });
						expect(await made.stored()).toBeDefined();
						await expectBlockedFrom(made, id, made.startedAt);
						expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "applied" });
						expect(await inner.entries()).toEqual([]);
						clock.now += 1_000;
						const start = clock.now;
						const fresh = runner.submit(scope, grant);
						await made.sent(2);
						last.reject(httpError(0, "TIMEOUT"));
						expect(await fresh).toMatchObject({ status: "unknown" });
						await expectWindowFrom(made, id, start);
					});
				}

				test(`an applied attempt bounds a submission that was admitted with its key after that was confirmed, and does not end it, with ${registryKind}`, async () => {
					const [second] = timeouts();
					const made = await appliedWhileUnanswered(wrap, grant, [second.promise]);
					const { calls, attempt, unanswered, later, id, startedAt } = made;
					expect(await attempt).toMatchObject({ status: "applied" });
					unanswered.gate.resolve(undefined);
					await made.sent(2);
					expect(calls).toEqual(["save", "delete", "save"]);
					second.reject(httpError(0, "TIMEOUT"));
					expect(await later).toMatchObject({ status: "unknown", intentId: id });
					await expectWindowFrom(made, id, startedAt);
				});

				test(`an applied attempt bounds a record that was stored with its key by a submission and claimed by a peer before that was answered, with ${registryKind}`, async () => {
					const made = await appliedWhileUnanswered(wrap, grant, []);
					const { runner, client, clock, inner, registry, hook } = made;
					const { attempt, unanswered, later, startedAt } = made;
					expect(await attempt).toMatchObject({ status: "applied" });
					changedBeforeReadBack({ inner, hook, registry });
					unanswered.gate.resolve(undefined);
					expect(await later).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					delete hook.readBack;
					expect(client.sent).toHaveLength(1);
					if (wrap !== untold && wrap !== untoldLater)
						return expectWindowFrom(made, made.id, startedAt);
					// Nothing told that the record is of this command, so the page holds none for it.
					clock.now = startedAt + DAY;
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: made.id, retryBlocked: "RETRY_WINDOW_EXPIRED" },
					]);
					clock.now -= 1;
					const [listed] = await runner.unresolved(scope, project);
					expect(listed).not.toHaveProperty("retryBlocked");
				});

				test(`an applied attempt bounds a record that was stored with its key by a submission that then failed, with ${registryKind}`, async () => {
					const made = await appliedWhileUnanswered(wrap, grant, []);
					const { runner, client, clock, hook, attempt, unanswered, later, startedAt } = made;
					expect(await attempt).toMatchObject({ status: "applied" });
					hook.after = fail;
					unanswered.gate.resolve(undefined);
					expect(await later).toMatchObject({ status: "unavailable" });
					expect(await made.stored()).toBeDefined();
					clock.now = startedAt + DAY;
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: made.id, inFlight: false, retryBlocked: "RETRY_WINDOW_EXPIRED" },
					]);
					expect(await runner.retry(scope, project, made.id)).toMatchObject({
						reason: "RETRY_WINDOW_EXPIRED",
					});
					expect(client.sent).toHaveLength(1);
					clock.now -= 1;
					const [listed] = await runner.unresolved(scope, project);
					expect(listed).not.toHaveProperty("retryBlocked");
				});
			}

			test("an applied retry bounds a record that was stored with its key by the first submission that a registry passes the hook on for another id for, and that then failed", async () => {
				const { inner, store, hook } = slowStore();
				const [retried] = timeouts();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT"), retried.promise],
				});
				const { client, clock } = made;
				const startedAt = clock.now;
				const registry = await underAnotherTenant(made.registry, true);
				const start = () => createSharingMutationRunner({ client, registry, now: () => clock.now });
				const id = intentOf(await start().submit(scope, grant));
				const runner = start();
				const retrying = runner.retry(scope, project, id, { command: grant });
				await until(() => client.sent.length === 2);
				const [[storedId]] = (await inner.entries()) as [[string, string]];
				expect(storedId).not.toBe(id);
				await inner.update(storedId, () => null);
				clock.now += 1_000;
				const unanswered = holdNext(hook, "before");
				const submitted = runner.submit(scope, grant);
				await unanswered.reached;
				retried.resolve(APPLIED);
				expect(await retrying).toMatchObject({ status: "applied" });
				hook.after = fail;
				unanswered.gate.resolve(undefined);
				expect(await submitted).toMatchObject({ status: "unavailable" });
				expect(await registry.get(id)).toMatchObject({ sentAt: startedAt + 1_000 });
				clock.now = startedAt + DAY;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, inFlight: false, retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
				expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject({
					reason: "RETRY_WINDOW_EXPIRED",
				});
				expect(client.sent).toHaveLength(2);
				clock.now -= 1;
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
			});

			for (const earlier of ["is applied", "was released and times out"] as const) {
				test(`an applied attempt bounds a record that was stored with its key by a submission that then failed, when an earlier attempt that still ran ${earlier} afterwards`, async () => {
					const [first, second] = timeouts();
					const made = await through(untold, [first.promise, second.promise], {
						newKey: () => "one-key",
						extra: { acknowledgeDuplicateRisk: () => true },
					});
					const { runner, registry, clock, inner, hook } = made;
					const startedAt = [clock.now];
					const early = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					if (earlier === "is applied") await inner.update(id, () => null);
					else {
						await abandonedByPeer(registry, id);
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					}
					clock.now += 1_000;
					startedAt.push(clock.now);
					const late = runner.submit(scope, grant);
					await made.sent(2);
					second.resolve(APPLIED);
					expect(await late).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					hook.after = fail;
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
					if (earlier === "is applied") {
						first.resolve(APPLIED);
						expect(await early).toMatchObject({ status: "applied", recordRetained: true });
					} else {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await early).toMatchObject({ status: "unknown" });
					}
					expect(await registry.get(id)).toMatchObject({ sentAt: clock.now });
					// A released attempt bounds no later one.
					await expectBlockedFrom(made, id, startedAt[earlier === "is applied" ? 0 : 1] as number);
				});
			}

			test("an attempt that is resolved as applied bounds a record that was stored with its key by a submission that failed before the store confirmed that", async () => {
				const made = await through(untold, [httpError(0, "TIMEOUT")], {
					newKey: () => "one-key",
					extra: { resolveOutcome: () => "applied" },
				});
				const { runner, registry, clock, inner, hook } = made;
				const startedAt = clock.now;
				const id = intentOf(await runner.submit(scope, grant));
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				deletion.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied" });
				expect(await registry.get(id)).toMatchObject({ sentAt: clock.now });
				await expectBlockedFrom(made, id, startedAt);
			});

			test("an applied attempt bounds the record that a peer stored with its key after a later one had left nothing stored", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { runner, registry, clock, inner, sent, sentAt, id } = made;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				const { now: at } = clock;
				const peers = { ...record, createdAt: at, sentAt: at, updatedAt: at };
				await inner.update(id, () => serializeIntentRecord(peers));
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				// Not written to the record, whose own answer compares it.
				expect(await registry.get(id)).toMatchObject({ status: "pending", sentAt: at });
				clock.now = (sentAt[0] as number) + DAY;
				expect(await runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
				clock.now -= 1;
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
			});

			for (const [registryKind, wrap] of [
				["passes no hook on", withOwnIds],
				["passes the hook on", forwardingOwnIds],
			] as const) {
				test(`an applied attempt bounds nothing once a double click of another intent with its key has ended, with a registry that uses its own ids and ${registryKind}`, async () => {
					const other = { ...grant, role: "editor" } as const;
					const [first, last] = timeouts();
					const made = await through(wrap, [httpError(0, "TIMEOUT"), first.promise, last.promise], {
						newKey: () => "one-key",
					});
					const { runner, client, clock, hook, calls } = made;
					const otherStart = clock.now;
					const otherId = intentOf(await runner.submit(scope, other));
					clock.now += 1_000;
					const startedAt = clock.now;
					const attempt = runner.submit(scope, grant);
					await made.sent(2);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					const unanswered = holdNext(hook, "before");
					const again = runner.submit(scope, other);
					await unanswered.reached;
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied" });
					expect(calls).toEqual(["save", "save", "delete"]);
					unanswered.gate.resolve(undefined);
					expect(await again).toMatchObject({ reason: "UNRESOLVED_INTENT", intentId: otherId });
					clock.now += 1_000;
					const fresh = runner.submit(scope, grant);
					await made.sent(3);
					last.reject(httpError(0, "TIMEOUT"));
					const id = intentOf(await fresh);
					expect(id).not.toBe(otherId);
					const blockedAt = async (at: number) => {
						clock.now = at;
						const listed = await runner.unresolved(scope, project);
						expect(listed).toHaveLength(2);
						return listed
							.filter(({ retryBlocked }) => retryBlocked === "RETRY_WINDOW_EXPIRED")
							.map(({ intentId }) => intentId);
					};
					expect(await blockedAt(otherStart + DAY - 1)).toEqual([]);
					expect(await blockedAt(otherStart + DAY)).toEqual([otherId]);
					expect(await blockedAt(startedAt + DAY)).toEqual([otherId]);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(4);
				});
			}

			for (const order of ["in order", "in reverse order"] as const) {
				/** The store has deleted the records of refused attempts. Returns what confirms all of them at once. */
				const refusedTogether = async (
					made: Awaited<ReturnType<typeof sentRepeatedly>>,
					answers: readonly { readonly resolve: (answer: WireMutationResult) => void }[],
				) => {
					const { inner, hook, sent } = made;
					const from = sent.length;
					const gates: ReturnType<typeof holdNext>["gate"][] = [];
					for (const answer of answers) {
						await made.send();
						const confirmation = holdNext(hook, "after");
						answer.resolve(refusal);
						await confirmation.reached;
						gates.push(confirmation.gate);
					}
					expect(await inner.entries()).toEqual([]);
					if (order === "in reverse order") gates.reverse();
					return async () => {
						for (const gate of gates) gate.resolve(undefined);
						for (const outcome of sent.slice(from, from + answers.length))
							expect(await outcome).toMatchObject({ status: "not_applied", code: "FORBIDDEN" });
					};
				};

				for (const third of ["there is none", "is running"] as const) {
					test(`two refusals with one key that the store confirms together, ${order}, forget the commands of both, and a third attempt keeps its own: ${third}`, async () => {
						const { extra, saved } = savedInOrder();
						const [first, second] = timeouts();
						const [applied, last] = timeouts();
						const answers = [applied.promise, first.promise, second.promise, last.promise];
						const made = await sentRepeatedly(1, answers, extra);
						const { runner, client, inner, sent, id } = made;
						const record = (await inner.read(id)) as string;
						applied.resolve(APPLIED);
						expect(await sent[0]).toMatchObject({ status: "applied" });
						const confirm = await refusedTogether(made, [first, second]);
						expect(saved).toEqual([2, 3]);
						if (third === "there is none") {
							await confirm();
							expect(await inner.entries()).toEqual([]);
							expect(saved).toEqual([]);
							await expectNoCommand(made, [id, record]);
							return;
						}
						await made.send();
						await confirm();
						expect(saved).toContain(4);
						// No refusal has settled the key, so this one is restored.
						await inner.update(id, () => null);
						last.reject(httpError(0, "TIMEOUT"));
						expect(await sent[3]).toMatchObject({ status: "unknown" });
						expect(saved).toContain(4);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent).toHaveLength(5);
						expect(saved).toEqual([]);
					});
				}

				for (const found of ["nothing", "a peer's record"] as const) {
					test(`two refusals with one key that the store confirms together, ${order}, after a success found another key ask the store again, and find ${found}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const [applied] = timeouts();
						const answers = [applied.promise, first.promise, second.promise];
						const made = await sentRepeatedly(1, answers, { retryCommands });
						const { registry, inner, sent, id } = made;
						const written = await registry.get(id);
						if (written === undefined) throw new Error("no record");
						const peers = serializeIntentRecord({ ...written, idempotencyKey: "peer-key" });
						const confirm = await refusedTogether(made, [first, second]);
						await inner.update(id, () => peers);
						applied.resolve(APPLIED);
						expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
						if (found === "nothing") await inner.update(id, () => null);
						await confirm();
						expect(calls).toEqual([
							...Array(3).fill("save"),
							...(found === "nothing" ? ["delete"] : []),
						]);
						expect(await inner.read(id)).toBe(found === "nothing" ? null : peers);
						if (found === "nothing")
							await expectNoCommand(made, [id, serializeIntentRecord(written)]);
					});
				}
			}

			for (const found of ["a peer's record", "nothing", "no answer"] as const) {
				test(`a refusal that asks the store again after a later one with its key was confirmed relies on what it finds then: ${found}`, async () => {
					const [later] = timeouts();
					const made = await refusedWhilePeerWasSeen([later.promise]);
					const { calls, inner: entries, refusal: confirmation, hook, sent, id, peers } = made;
					await made.send();
					later.resolve(refusal);
					expect(await sent[2]).toMatchObject({ status: "not_applied" });
					expect(await entries.entries()).toEqual([]);
					if (found === "a peer's record") await entries.update(id, () => peers);
					if (found === "no answer") hook.read = fail;
					confirmation.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual([
						...Array(3).fill("save"),
						...(found === "nothing" ? ["delete"] : []),
					]);
					expect(await entries.read(id)).toBe(found === "a peer's record" ? peers : null);
				});
			}

			for (const third of ["there is none", "is running", "is not answered yet"] as const) {
				test(`two refusals with one key that are confirmed in reverse order forget the commands of both, and a third attempt keeps its own: ${third}`, async () => {
					const { extra, saved } = savedInOrder();
					const [first, second] = timeouts();
					const [last] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, last.promise],
						extra,
					);
					const { runner, client, inner, hook, sent, id } = made;
					const record = (await inner.read(id)) as string;
					const confirmation = holdNext(hook, "after");
					first.resolve(refusal);
					await confirmation.reached;
					await made.send();
					second.resolve(refusal);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(await inner.entries()).toEqual([]);
					expect(saved).toEqual([1, 2]);
					const confirm = async () => {
						confirmation.gate.resolve(undefined);
						expect(await sent[0]).toMatchObject({ status: "not_applied" });
					};
					if (third === "there is none") {
						await confirm();
						expect(saved).toEqual([]);
						await expectNoCommand(made, [id, record]);
						return;
					}
					const admission = third === "is running" ? undefined : holdNext(hook, "after");
					const later = runner.submit(scope, grant);
					await (admission === undefined
						? until(() => client.sent.length === 3)
						: admission.reached);
					await confirm();
					admission?.gate.resolve(undefined);
					await until(() => client.sent.length === 3);
					expect(saved).toContain(3);
					// No refusal has settled the key, so this one is restored.
					await inner.update(id, () => null);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await later).toMatchObject({ status: "unknown" });
					expect(saved).toContain(3);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent).toHaveLength(4);
					expect(await inner.entries()).toEqual([]);
					expect(saved).toEqual([]);
				});
			}

			test("a refusal that asks the store again forgets the commands of both when a later one is confirmed meanwhile", async () => {
				const [later] = timeouts();
				const made = await refusedWhilePeerWasSeen([later.promise]);
				const { inner: entries, calls, refusal: confirmation, hook, sent, id } = made;
				const record = (await entries.read(id)) as string;
				await made.gone();
				const [asked, answer] = [deferred<undefined>(), deferred<undefined>()];
				hook.found = () => {
					asked.resolve(undefined);
					return answer.promise;
				};
				confirmation.gate.resolve(undefined);
				await asked.promise;
				await made.send();
				later.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				answer.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save", "delete"]);
				await expectNoCommand(made, [id, record]);
			});

			for (const earlier of ["applied", "restored"] as const) {
				for (const found of ["a peer's record", "nothing", "no answer"] as const) {
					test(`the last refusal with a key asks the store about a later one that was confirmed after another key was found, and finds ${found}, when an earlier attempt was ${earlier} meanwhile`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const [third, fourth] = timeouts();
						const answers = [first, second, third, fourth].map(({ promise }) => promise);
						const made = await sentRepeatedly(2, answers, { retryCommands });
						const { registry, inner: entries, hook, sent, id } = made;
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
						const confirmation = holdNext(hook, "after");
						second.resolve(refusal);
						await confirmation.reached;
						const [asked, answer] = [deferred<undefined>(), deferred<undefined>()];
						if (earlier === "applied") {
							// The second one asks the store about this, and waits for that.
							await entries.update(id, () => peers);
							first.resolve(APPLIED);
							expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
							await made.gone();
							hook.found = () => {
								asked.resolve(undefined);
								return answer.promise;
							};
							confirmation.gate.resolve(undefined);
							await asked.promise;
						} else {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
							expect(await registry.get(id)).toMatchObject({ status: "unknown" });
						}
						await made.send();
						await made.send();
						const later = holdNext(hook, "after");
						fourth.resolve(refusal);
						await later.reached;
						await entries.update(id, () => peers);
						third.resolve(APPLIED);
						expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
						later.gate.resolve(undefined);
						expect(await sent[3]).toMatchObject({ status: "not_applied" });
						expect(calls).toEqual(Array(4).fill("save"));
						if (found === "nothing") await entries.update(id, () => null);
						if (found === "no answer") hook.read = fail;
						answer.resolve(undefined);
						confirmation.gate.resolve(undefined);
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						expect(calls).toEqual([
							...Array(4).fill("save"),
							...(found === "nothing" ? ["delete"] : []),
						]);
						expect(await entries.read(id)).toBe(found === "nothing" ? null : peers);
					});
				}
			}

			test("the last refusal with a key forgets what a later one left that was confirmed after an earlier attempt was restored", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const [third] = timeouts();
				const answers = [first.promise, second.promise, third.promise];
				const made = await sentRepeatedly(2, answers, { retryCommands });
				const { inner: entries, hook, sent, id } = made;
				const confirmation = holdNext(hook, "after");
				second.resolve(refusal);
				await confirmation.reached;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const restored = (await entries.read(id)) as string;
				await made.send();
				third.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save"]);
				confirmation.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save", "delete"]);
				await expectNoCommand(made, [id, restored]);
			});

			for (const [stricter, change] of [
				["an undeclared retention", { retentionMs: null }],
				["more attempts", { attempts: 4 }],
			] as const) {
				test(`a registry that keeps too long a retry window is a storage fault, whose recovery keeps ${stricter} of what it answered`, async () => {
					let broken = true;
					const made = await through(
						(registry) => ({
							...registry,
							preserve: async (record, at) => {
								const kept = await registry.preserve(record, at);
								if (!broken) return kept;
								broken = false;
								return {
									...kept,
									record: { ...kept.record, sentAt: kept.record.sentAt + 1, ...change },
								};
							},
						}),
						[httpError(0, "TIMEOUT")],
					);
					const { runner, client, clock, registry } = made;
					const submitted = await runner.submit(scope, grant);
					expect(submitted).toMatchObject({ status: "storage_fault" });
					expect(await registry.get(intentOf(submitted))).not.toMatchObject(change);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(intentOf(submitted))).toMatchObject({
						status: "unknown",
						sentAt: clock.now,
						...change,
					});
					expect(client.sent).toHaveLength(1);
				});
			}

			test("the retry window kept by a failed release is forgotten once a later attempt is resolved and the unsent submission that stood for it is undone", async () => {
				const keys = ["one-key", "one-key", "other-key", "one-key"];
				const [first, second] = timeouts();
				const [last] = timeouts();
				const made = await through(
					(registry) => registry,
					[first.promise, second.promise, last.promise],
					{
						newKey: () => keys.shift() ?? "unused",
						extra: { resolveOutcome: () => "applied", acknowledgeDuplicateRisk: () => true },
					},
				);
				const { runner, clock, registry, inner: entries, hook, calls, saves, epoch } = made;
				const released = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				first.reject(httpError(0, "TIMEOUT"));
				expect(await released).toMatchObject({ status: "unknown" });
				await abandonedByPeer(registry, id);
				hook.after = fail;
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "unavailable" });
				expect(await entries.entries()).toEqual([]);
				clock.now += 1_000;
				const faulted = runner.submit(scope, grant);
				await made.sent(2);
				await entries.update(id, () => null);
				clock.now += 1_000;
				const saved = deferred<undefined>();
				saves.gate = saved.promise;
				const unsent = runner.submit(scope, grant);
				await until(() => calls.length === 3);
				second.reject(httpError(0, "TIMEOUT"));
				expect(await faulted).toMatchObject({ status: "unknown", concurrentAttempt: true });
				epoch.now += 1;
				hook.before = fail;
				saved.resolve(undefined);
				expect(await unsent).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "other-key" });
				// The recovery fails too, so the answer is about the fault, and undoes the unsent one.
				hook.before = fail;
				const resolved = await runner.reconcile(scope, project, id);
				expect(resolved).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				expect(resolved).not.toHaveProperty("recordRetained");
				expect(await entries.entries()).toEqual([]);
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(3);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
				await expectWindowFrom(made, id, start);
			});

			/** Holds the store's next read at `gate`: before it looks, or once it has seen what is stored. */
			function holdRead(hook: ReturnType<typeof slowStore>["hook"], at: "read" | "found") {
				const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
				hook[at] = () => {
					reached.resolve(undefined);
					return gate.promise;
				};
				return { reached: reached.promise, gate };
			}

			/**
			 * `grant` timed out, and its retry waits for the store to confirm the claim at `claim`, with a registry
			 * that passes no hook on.
			 */
			async function claimNotConfirmed(
				more: Promise<WireMutationResult>[] = [],
				extra: Setup["extra"] = {},
			) {
				const made = await through(untold, [httpError(0, "TIMEOUT"), ...more], { extra });
				const { runner, inner, hook } = made;
				const id = intentOf(await runner.submit(scope, grant));
				const claim = holdNext(hook, "after");
				const retried = runner.retry(scope, project, id);
				await claim.reached;
				const claimed = (await inner.read(id)) as string;
				/** A submission takes the place of the claim, and the runner is not told that it did. */
				const replace = async (how: "a peer changed it" | "the store failed") => {
					await inner.update(id, () => null);
					made.clock.now += 1_000;
					if (how === "a peer changed it") changedBeforeReadBack(made);
					else hook.after = fail;
					expect(await runner.submit(scope, grant)).toMatchObject(
						how === "a peer changed it" ? inFlight : { status: "unavailable" },
					);
					delete hook.readBack;
					const left = (await inner.read(id)) as string;
					expect(left).not.toBe(claimed);
					return left;
				};
				return { ...made, id, claim, retried, claimed, replace };
			}

			for (const how of ["a peer changed it", "the store failed"] as const) {
				test(`a retry whose claim is confirmed only after a submission replaced it is not sent, also when ${how} before its answer and the registry passes no hook on`, async () => {
					const { client, inner, id, claim, retried, replace } = await claimNotConfirmed();
					const left = await replace(how);
					claim.gate.resolve(undefined);
					expect(await retried).toEqual({ status: "blocked", reason: "NOT_FOUND" });
					expect(client.sent).toHaveLength(1);
					expect(await inner.read(id)).toBe(left);
				});
			}

			test("a retry whose claim is confirmed only after a double click found it is sent, with a registry that passes no hook on", async () => {
				const { runner, client, inner, claim, retried } = await claimNotConfirmed();
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				claim.gate.resolve(undefined);
				expect(await retried).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
				expect(keyOf(client.sent[1])).toBe(keyOf(client.sent[0]));
				expect(await inner.entries()).toEqual([]);
			});

			for (const [then, answer] of [
				["fails", { reason: "STORAGE_FAULT" }],
				["ends after the scope changed", { reason: "SCOPE_CHANGED", intentStatus: "unknown" }],
			] as const) {
				test(`a retry that looks whether a double click replaced its claim undoes that when the read ${then}`, async () => {
					const made = await claimNotConfirmed();
					const { runner, client, registry, hook, epoch, id, claim, retried } = made;
					expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
					const looking = holdRead(hook, "read");
					claim.gate.resolve(undefined);
					await looking.reached;
					if (then === "fails") looking.gate.reject(new Error("store down"));
					else {
						epoch.now += 1;
						looking.gate.resolve(undefined);
					}
					expect(await retried).toMatchObject({ status: "blocked", ...answer });
					expect(client.sent).toHaveLength(1);
					expect(await registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
				});
			}

			test("a retry that looks whether a double click replaced its claim looks again when a submission did meanwhile", async () => {
				const made = await claimNotConfirmed();
				const { runner, client, inner, hook, id, claim, retried, replace } = made;
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				const looking = holdRead(hook, "found");
				claim.gate.resolve(undefined);
				await looking.reached;
				const left = await replace("a peer changed it");
				looking.gate.resolve(undefined);
				expect(await retried).toEqual({ status: "blocked", reason: "NOT_FOUND" });
				expect(client.sent).toHaveLength(1);
				expect(await inner.read(id)).toBe(left);
			});

			for (const how of ["a peer changed it", "the store failed"] as const) {
				test(`an applied attempt leaves a submission of the same instant that it did not hear of, when ${how} before its answer and the registry passes no hook on`, async () => {
					const [first] = timeouts();
					const made = await through(untold, [first.promise], { newKey: () => "one-key" });
					const { runner, client, inner, hook } = made;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					await inner.update(id, () => null);
					if (how === "a peer changed it") changedBeforeReadBack(made);
					else hook.after = fail;
					expect(await runner.submit(scope, grant)).toMatchObject(
						how === "a peer changed it" ? inFlight : { status: "unavailable" },
					);
					const left = await inner.read(id);
					expect(left).not.toBeNull();
					first.resolve(APPLIED);
					expect(await attempt).toMatchObject({ status: "applied", recordRetained: true });
					expect(await inner.read(id)).toBe(left);
					expect(client.sent).toHaveLength(1);
				});
			}

			test("an attempt resolved as applied leaves a submission of the same instant whose registry failed without telling of it", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const made = await through(untold, [httpError(0, "TIMEOUT")], {
					newKey: () => "one-key",
					extra: { resolveOutcome },
				});
				const { runner, client, registry, inner, hook } = made;
				const id = intentOf(await runner.submit(scope, grant));
				await registry.transition(id, "one-key", (current) => ({ ...current, status: "pending" }));
				const observed = await inner.read(id);
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => null);
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				expect(await inner.read(id)).toBe(observed);
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				expect(await inner.read(id)).toBe(observed);
				expect(client.sent).toHaveLength(1);
			});

			test("a faulted attempt resolved as applied leaves a submission of the same instant that a peer changed before a registry that passes no hook on answered", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first] = timeouts();
				const made = await through(untold, [first.promise], {
					newKey: () => "one-key",
					extra: { resolveOutcome },
				});
				const { runner, client, registry, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "storage_fault" });
				// The recovery fails too, so the resolver is asked about the fault.
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// The next recovery succeeds, and a peer removes the record before the submission is stored.
				hook.after = () => {
					hook.before = async () => {
						await inner.update(id, () => null);
						hook.readBack = true;
						hook.after = async () => {
							const written = await registry.get(id);
							if (written === undefined) throw new Error("no record");
							const changed = serializeIntentRecord({ ...written, status: "unknown" });
							await inner.update(id, () => changed);
						};
					};
				};
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				delete hook.readBack;
				const left = await inner.read(id);
				expect(left).not.toBeNull();
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				expect(await inner.read(id)).toBe(left);
				expect(client.sent).toHaveLength(1);
			});

			test("an attempt resolved as applied leaves a submission of the same instant that failed after its registry told of another id than the calculated one, but of no key", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { inner, store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT")],
				});
				const { client, clock } = made;
				const registry: IntentRegistry = {
					...withOwnIds(made.registry),
					begin: async (input) => {
						const [symbol] = Object.getOwnPropertySymbols(input);
						if (symbol === undefined) throw new Error("no hook");
						const told = (input as unknown as Record<symbol, AdmissionHook>)[symbol];
						const begun = await made.registry.begin(
							withAdmissionHook(input, (id, creating) => told?.(renamed(id), creating)),
						);
						const { record } = begun;
						return { ...begun, record: { ...record, intentId: renamed(record.intentId) } };
					},
				};
				const start = () =>
					createSharingMutationRunner({ client, registry, now: () => clock.now, resolveOutcome });
				const id = intentOf(await start().submit(scope, grant));
				await registry.transition(id, "one-key", (current) => ({ ...current, status: "pending" }));
				const observed = await inner.read(renamed(id));
				expect(observed).not.toBeNull();
				// It has not heard yet that the registry answers with ids of its own.
				const runner = start();
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(renamed(id), () => null);
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				expect(await inner.read(renamed(id))).toBe(observed);
				expect(client.sent).toHaveLength(1);
			});

			for (const [registryKind, wrap] of registries) {
				test(`an applied attempt bounds nothing once a submission failed before the store confirmed that attempt, with ${registryKind}`, async () => {
					const [last] = timeouts();
					const made = await appliedNotConfirmed(wrap, grant, [last.promise]);
					const { runner, clock, inner, attempt, deletion, unanswered, later, id } = made;
					unanswered.gate.reject(new Error("store down"));
					expect(await later).toMatchObject({ status: "unavailable" });
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const fresh = runner.submit(scope, grant);
					await made.sent(2);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});

				test(`an attempt resolved as applied bounds nothing once a submission failed before the store confirmed that, with ${registryKind}`, async () => {
					const [last] = timeouts();
					const made = await through(wrap, [httpError(0, "TIMEOUT"), last.promise], {
						newKey: () => "one-key",
						extra: { resolveOutcome: () => "applied" },
					});
					const { runner, clock, inner, hook } = made;
					const id = intentOf(await runner.submit(scope, grant));
					const deletion = holdNext(hook, "after");
					const resolving = runner.reconcile(scope, project, id);
					await deletion.reached;
					hook.before = fail;
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
					deletion.gate.resolve(undefined);
					expect(await resolving).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const fresh = runner.submit(scope, grant);
					await made.sent(2);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});
			}

			test("an applied attempt still bounds a later one when the store cannot be read after a submission failed", async () => {
				const [last] = timeouts();
				const made = await appliedWhileUnanswered(untold, grant, [last.promise]);
				const { runner, clock, hook, attempt, unanswered, later, id, startedAt } = made;
				expect(await attempt).toMatchObject({ status: "applied" });
				hook.read = fail;
				unanswered.gate.reject(new Error("store down"));
				expect(await later).toMatchObject({ status: "unavailable" });
				expect(hook.read).toBeUndefined();
				clock.now += 1_000;
				const fresh = runner.submit(scope, grant);
				await made.sent(2);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, startedAt);
			});

			test("a retry window kept while the store is read after a submission failed is not forgotten by that read", async () => {
				const made = await appliedWhileUnanswered(untold, grant, [], {
					resolveOutcome: () => "applied",
				});
				const { runner, registry, clock, inner, hook, record, startedAt } = made;
				const { attempt, unanswered, later, id } = made;
				expect(await attempt).toMatchObject({ status: "applied" });
				const looking = holdRead(hook, "found");
				unanswered.gate.reject(new Error("store down"));
				await looking.reached;
				// A peer stores an earlier write with the key, whose settlement cannot be written.
				const earlier = startedAt - 1_000;
				await inner.update(id, () => record[1]);
				await registry.transition(id, "one-key", (current) => ({
					...current,
					status: "unknown",
					createdAt: earlier,
					sentAt: earlier,
				}));
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					recordRetained: true,
				});
				looking.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "unavailable" });
				// Another tab submits the key again.
				const { now: at } = clock;
				const peers = { createdAt: at, sentAt: at, updatedAt: at };
				await registry.transition(id, "one-key", (current) => ({ ...current, ...peers }));
				await expectBlockedFrom(made, id, earlier);
			});

			test("two applied attempts with one key that settle in reverse order bound nothing once both have ended", async () => {
				const { extra } = savedInOrder();
				const retired: string[] = [];
				const [commands] = Object.getOwnPropertySymbols(extra).map(
					(symbol) => (extra as unknown as Record<symbol, KeyedRetryCommandStore>)[symbol],
				);
				if (commands === undefined) throw new Error("no command store");
				commands.retireAdmission = (_id, key) => void retired.push(key);
				const [first, second] = timeouts();
				const [last] = timeouts();
				const answers = [first.promise, second.promise, last.promise];
				const made = await sentRepeatedly(2, answers, extra);
				const { inner, sent, sentAt, id } = made;
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				expect(retired).toEqual([]);
				first.resolve(APPLIED);
				const settled = await sent[0];
				expect(settled).toMatchObject({ status: "applied" });
				expect(settled).not.toHaveProperty("recordRetained");
				expect(retired).toEqual(["one-key"]);
				await made.send();
				last.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[2] as number);
			});

			for (const ends of ["finds that record", "cannot be stored"] as const) {
				test(`an applied attempt bounds the record that a peer stored with its key since, when a released one that still ran is applied and ${ends}`, async () => {
					const [first, second] = timeouts();
					const answers = [first.promise, second.promise];
					const made = await sentRepeatedly(1, answers, { acknowledgeDuplicateRisk: () => true });
					const { runner, registry, client, clock, inner, hook, sent, sentAt, id } = made;
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					await abandonedByPeer(registry, id);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const { now: at } = clock;
					const peers = { ...record, createdAt: at, sentAt: at, updatedAt: at };
					await inner.update(id, () => serializeIntentRecord(peers));
					if (ends === "cannot be stored") hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(await registry.get(id)).toMatchObject({ sentAt: at });
					expect(client.sent).toHaveLength(2);
					await expectBlockedFrom(made, id, sentAt[1] as number);
				});
			}

			for (const during of [
				"a resolution finds that record",
				"a resolution cannot be stored",
				"a release cannot be stored",
				"it times out and finds that record",
				"it times out and the store fails",
			] as const) {
				test(`an applied attempt bounds the record that a peer stored with its key since, when ${during} before an earlier one that still ran has ended`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [observed] = timeouts();
					const answers = [observed, first, second].map(({ promise }) => promise);
					const made = await sentRepeatedly(1, answers, {
						resolveOutcome,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					observed.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					await made.send();
					const record = await registry.get(id);
					if (record === undefined) throw new Error("no record");
					const released = !during.startsWith("it times out");
					if (released) {
						await abandonedByPeer(registry, id);
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					}
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const { now: at } = clock;
					const peers = { ...record, createdAt: at, sentAt: at, updatedAt: at };
					await inner.update(id, () => serializeIntentRecord(peers));
					if (during === "a release cannot be stored") {
						await abandonedByPeer(registry, id);
						hook.before = fail;
						expect(await runner.release(scope, project, id)).toMatchObject({
							status: "unavailable",
						});
						await inner.update(id, () => serializeIntentRecord(peers));
					}
					if (during === "a resolution cannot be stored") hook.before = fail;
					if (during.startsWith("a resolution")) {
						resolution.resolve("not_applied");
						expect(await resolving).toMatchObject({ status: "unknown" });
					}
					if (during === "it times out and the store fails") hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					if (!during.startsWith("a resolution")) {
						resolution.resolve("unknown");
						await resolving;
					}
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
					// A released attempt bounds no other one.
					await expectBlockedFrom(made, id, sentAt[released ? 2 : 1] as number);
				});
			}

			for (const found of ["a peer's record", "no answer"] as const) {
				test(`a refusal keeps the command when a later one with its key was confirmed before the store was read, and that finds ${found}`, async () => {
					const [later] = timeouts();
					const made = await refusedWhilePeerWasSeen([later.promise]);
					const { calls, inner: entries, refusal: confirmation, hook, sent, id, peers } = made;
					await made.gone();
					const looking = holdRead(hook, "read");
					confirmation.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					later.resolve(refusal);
					expect(await sent[2]).toMatchObject({ status: "not_applied" });
					expect(await entries.entries()).toEqual([]);
					if (found === "a peer's record") {
						await entries.update(id, () => peers);
						looking.gate.resolve(undefined);
					} else looking.gate.reject(new Error("store down"));
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual(["save", "save", "save"]);
				});

				test(`a refusal keeps the command when a later one with its key was confirmed before the store was read, and that finds ${found}, also when another attempt was restored meanwhile`, async () => {
					const [later, restored] = timeouts();
					const made = await refusedWhilePeerWasSeen([restored.promise, later.promise]);
					const { calls, inner: entries, refusal: confirmation, hook, sent, id, peers } = made;
					await made.gone();
					const looking = holdRead(hook, "read");
					confirmation.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					restored.reject(httpError(0, "TIMEOUT"));
					expect(await sent[2]).toMatchObject({ status: "unknown" });
					await made.send();
					later.resolve(refusal);
					expect(await sent[3]).toMatchObject({ status: "not_applied" });
					expect(await entries.entries()).toEqual([]);
					if (found === "a peer's record") {
						await entries.update(id, () => peers);
						looking.gate.resolve(undefined);
					} else looking.gate.reject(new Error("store down"));
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual(Array(4).fill("save"));
				});

				for (const last of ["is the last request", "ends before a released one"] as const) {
					test(`a success keeps the command when a refusal took the place of the one it was asking about before the store was read, and that finds ${found}, when it ${last}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [[released, applied], [other, refused], [failing, replacing]] = [
							timeouts(),
							timeouts(),
							timeouts(),
						] as const;
						const answers = [released, applied, other, refused, failing, replacing];
						const alone = last === "is the last request";
						const made = await sentRepeatedly(
							1,
							answers.map(({ promise }) => promise),
							{ retryCommands, acknowledgeDuplicateRisk: () => true },
						);
						const { runner, registry, inner: entries, hook, sent, id } = made;
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
						await abandonedByPeer(registry, id);
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
						const endReleased = async () => {
							released.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
						};
						if (alone) await endReleased();
						for (let more = 0; more < 3; more += 1) await made.send();
						// Another success finds a peer's record, and does not know when that was stored.
						const otherSettles = holdNext(hook, "before");
						other.resolve(ALREADY);
						await otherSettles.reached;
						refused.resolve(refusal);
						expect(await sent[3]).toMatchObject({ status: "not_applied" });
						await entries.update(id, () => peers);
						otherSettles.gate.resolve(undefined);
						expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
						await made.gone();
						// So this one asks the store whether nothing is stored.
						const looking = holdRead(hook, "read");
						applied.resolve(APPLIED);
						await looking.reached;
						// Meanwhile a success that cannot be stored drops that refusal, and another one is confirmed.
						await made.send();
						hook.before = fail;
						failing.resolve(ALREADY);
						expect(await sent[4]).toMatchObject({ status: "applied", recordRetained: true });
						await made.send();
						replacing.resolve(refusal);
						expect(await sent[5]).toMatchObject({ status: "not_applied" });
						expect(await entries.entries()).toEqual([]);
						const before = [...calls];
						if (found === "a peer's record") {
							await entries.update(id, () => peers);
							looking.gate.resolve(undefined);
						} else looking.gate.reject(new Error("store down"));
						expect(await sent[1]).toMatchObject({ status: "applied" });
						if (!alone) await endReleased();
						expect(calls).toEqual(before);
					});
				}
			}

			test("a refusal confirmed only after a success found a peer's record with its key keeps the command and the retry window of that success", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], { retryCommands });
				const { registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				const confirmation = holdNext(hook, "after");
				second.resolve(refusal);
				await confirmation.reached;
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				const { now: at } = clock;
				const peers = { ...record, createdAt: at, sentAt: at, updatedAt: at };
				await inner.update(id, () => serializeIntentRecord(peers));
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				confirmation.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save"]);
				expect(await registry.get(id)).toMatchObject({ sentAt: at });
				clock.now = (sentAt[0] as number) + DAY;
				expect(await made.runner.unresolved(scope, project)).toMatchObject([
					{ intentId: id, retryBlocked: "RETRY_WINDOW_EXPIRED" },
				]);
				clock.now -= 1;
				const [listed] = await made.runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
			});

			test("two applied attempts bound nothing once both have ended, when a submission failed before the later one found nothing stored and another one was still open", async () => {
				const [first, second] = timeouts();
				const [last] = timeouts();
				const answers = [first.promise, second.promise, last.promise];
				const made = await through(untold, answers, { newKey: () => "one-key" });
				const { runner, registry, clock, inner, hook } = made;
				const earlier = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				clock.now += 1_000;
				const later = runner.submit(scope, grant);
				await made.sent(2);
				const record = await registry.get(id);
				if (record === undefined) throw new Error("no record");
				await inner.update(id, () => null);
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const open = holdNext(hook, "before");
				const waiting = runner.submit(scope, grant);
				await open.reached;
				second.resolve(APPLIED);
				expect(await later).toMatchObject({ status: "applied" });
				const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
				await inner.update(id, () => peers);
				open.gate.resolve(undefined);
				expect(await waiting).toMatchObject(inFlight);
				first.resolve(ALREADY);
				expect(await earlier).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () => null);
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(3);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, start);
			});

			test("an applied invitation bounds no submission made while it is handed over, once another one failed before the store confirmed it", async () => {
				const [handed, handoff] = [deferred<undefined>(), deferred<undefined>()];
				const [last] = timeouts();
				const made = await appliedNotConfirmed(untold, invite, [last.promise], {
					onInvitationIssued: async () => {
						handed.resolve(undefined);
						await handoff.promise;
						return undefined;
					},
				});
				const { runner, clock, attempt, deletion, unanswered, later, id } = made;
				unanswered.gate.reject(new Error("store down"));
				expect(await later).toMatchObject({ status: "unavailable" });
				deletion.gate.resolve(undefined);
				await handed.promise;
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, invite);
				await made.sent(2);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				handoff.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				await expectWindowFrom(made, id, start);
			});

			for (const answer of ["success", "refusal"] as const) {
				test(`a sent attempt that relied on a peer's record is unresolved again once a ${answer} with the key of that record finds it gone, also when the store cannot be read again`, async () => {
					const refused = answer === "refusal";
					const answers = [...timeouts(), ...timeouts()] as const;
					const keys = ["sent-key"];
					const made = await through(
						(registry) => registry,
						answers.map(({ promise }) => promise),
						{ newKey: () => keys.shift() ?? "one-key" },
					);
					const { runner, registry, inner, hook, calls, epoch, saves } = made;
					const sent: Promise<SharingMutationOutcome>[] = [];
					let id = "";
					for (let count = 1; count <= (refused ? 3 : 4); count += 1) {
						if (count > 1) await inner.update(id, () => null);
						sent.push(runner.submit(scope, grant));
						await made.sent(count);
						[id] = await made.stored();
					}
					// Whoever forgets the refusal asks the store first: a success finds a peer's record around it.
					const confirmation = refused ? holdNext(hook, "after") : undefined;
					if (confirmation === undefined) {
						const record = await registry.get(id);
						if (record === undefined) throw new Error("no record");
						const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
						const finding = holdNext(hook, "before");
						answers[1].resolve(APPLIED);
						await finding.reached;
						answers[3].resolve(refusal);
						expect(await sent[3]).toMatchObject({ status: "not_applied" });
						await inner.update(id, () => peers);
						finding.gate.resolve(undefined);
						expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
						await inner.update(id, () => null);
					} else {
						answers[2].resolve(refusal);
						await confirmation.reached;
					}
					// A submission stands for the attempt that times out, and is undone after a peer changed it.
					const saved = deferred<undefined>();
					saves.gate = saved.promise;
					const before = calls.length;
					const unsent = runner.submit(scope, grant);
					await until(() => calls.length === before + 1);
					answers[0].reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					await registry.transition(id, "one-key", (current) => ({ ...current, attempts: 2 }));
					epoch.now += 1;
					saved.resolve(undefined);
					expect(await unsent).toMatchObject({ reason: "SCOPE_CHANGED" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key", attempts: 2 });
					if (refused) {
						answers[1].resolve(APPLIED);
						expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					}
					await inner.update(id, () => null);
					hook.read = fail;
					if (confirmation === undefined) answers[2].resolve(APPLIED);
					else confirmation.gate.resolve(undefined);
					expect(await sent[2]).toMatchObject({ status: refused ? "not_applied" : "applied" });
					expect(hook.read).toBeUndefined();
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, storageFault: true },
					]);
				});
			}

			/** What a peer stores now for the intent of `record`, by default with the same key. */
			const peersNow = (record: IntentRecord, { now: at }: { now: number }, key = "one-key") =>
				serializeIntentRecord({
					...record,
					idempotencyKey: key,
					createdAt: at,
					sentAt: at,
					updatedAt: at,
				});
			async function recordOf({ get }: Pick<IntentRegistry, "get">, id: string) {
				const record = await get(id);
				if (record === undefined) throw new Error("no record");
				return record;
			}

			for (const running of [false, true]) {
				for (const found of [
					"that record",
					"nothing",
					"another key",
					"no answer",
					"nothing, while another success finds that record again",
				] as const) {
					test(`a success confirmed only after another one found a record that a peer stored with their key asks the store again, and finds ${found}${running ? ", while a third one waits for the store too" : ""}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [[third, first], [second, last], [again]] = [timeouts(), timeouts(), timeouts()];
						const answers = [...(running ? [third] : []), first, again, second, last];
						const made = await sentRepeatedly(
							answers.length - 1,
							answers.map(({ promise }) => promise),
							{ retryCommands },
						);
						const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
						const sentAs = (index: number) => sent[running ? index + 1 : index];
						const saves = answers.slice(1).map(() => "save");
						const record = await recordOf(registry, id);
						const deletion = holdNext(hook, "after");
						second.resolve(APPLIED);
						await deletion.reached;
						expect(await inner.entries()).toEqual([]);
						const thirdFinds = running ? holdNext(hook, "after") : undefined;
						third.resolve(APPLIED);
						await thirdFinds?.reached;
						clock.now += 1_000;
						await inner.update(id, () => peersNow(record, clock));
						first.resolve(ALREADY);
						expect(await sentAs(0)).toMatchObject({ status: "applied", recordRetained: true });
						const meanwhile = found.startsWith("nothing, while");
						if (!meanwhile) {
							again.resolve(ALREADY);
							expect(await sentAs(1)).toMatchObject({ status: "applied", recordRetained: true });
						}
						const gone = found === "nothing";
						if (gone) await inner.update(id, () => null);
						if (found === "another key") {
							const other = peersNow(record, clock, "peer-key");
							await inner.update(id, () => other);
						}
						if (found === "no answer") hook.read = fail;
						if (meanwhile) {
							const peers = await inner.read(id);
							await inner.update(id, () => null);
							const looking = holdRead(hook, "found");
							deletion.gate.resolve(undefined);
							await looking.reached;
							await inner.update(id, () => peers);
							again.resolve(ALREADY);
							expect(await sentAs(1)).toMatchObject({ status: "applied", recordRetained: true });
							looking.gate.resolve(undefined);
						} else deletion.gate.resolve(undefined);
						const settled = await sentAs(2);
						expect(settled).toMatchObject({ status: "applied" });
						expect(settled !== undefined && "recordRetained" in settled).toBe(!gone);
						if (thirdFinds !== undefined) {
							if (found === "no answer") hook.read = fail;
							thirdFinds.gate.resolve(undefined);
							const ended = await sent[0];
							expect(ended !== undefined && "recordRetained" in ended).toBe(!gone);
						}
						expect(calls.slice(0, saves.length)).toEqual(saves);
						expect(calls.includes("delete")).toBe(gone);
						if (gone) {
							clock.now += 1_000;
							await made.send();
							last.reject(httpError(0, "TIMEOUT"));
							expect(await sent.at(-1)).toMatchObject({ status: "unknown" });
							await expectWindowFrom(made, id, sentAt.at(-1) as number);
							return;
						}
						if (found === "another key") {
							expect(await registry.get(id)).toMatchObject({ idempotencyKey: "peer-key" });
							// The peer brings the first one back.
							await inner.update(id, () => peersNow(record, clock));
						}
						await expectBlockedFrom(made, id, sentAt[0] as number);
						last.resolve(ALREADY);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					});
				}
			}

			for (const resolved of ["applied", "not_applied"] as const) {
				for (const found of ["that record", "nothing", "another key", "no answer"] as const) {
					test(`an attempt resolved as ${resolved}, which the store confirms only after a release found a record that a peer stored with its key, asks the store again, and finds ${found}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [asked, acknowledged] = [deferred<undefined>(), deferred<boolean>()];
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							retryCommands,
							resolveOutcome: () => resolved,
							acknowledgeDuplicateRisk: () => {
								asked.resolve(undefined);
								return acknowledged.promise;
							},
						});
						const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
						const record = await recordOf(registry, id);
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						await abandonedByPeer(registry, id);
						const released = runner.release(scope, project, id);
						await asked.promise;
						const deletion = holdNext(hook, "after");
						const resolving = runner.reconcile(scope, project, id);
						await deletion.reached;
						expect(await inner.entries()).toEqual([]);
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						await inner.update(id, () => peers);
						acknowledged.resolve(true);
						expect(await released).toMatchObject({ reason: "ACKNOWLEDGEMENT_REQUIRED" });
						const other = peersNow(record, clock, "peer-key");
						if (found === "nothing") await inner.update(id, () => null);
						if (found === "another key") await inner.update(id, () => other);
						if (found === "no answer") hook.read = fail;
						deletion.gate.resolve(undefined);
						const outcome = await resolving;
						const gone = found === "nothing";
						if (gone) {
							expect(outcome).toMatchObject({ status: resolved });
							expect(outcome).not.toHaveProperty("recordRetained");
						} else if (resolved === "applied")
							expect(outcome).toMatchObject({ status: "applied", recordRetained: true });
						else expect(outcome).toMatchObject({ status: "unknown", code: "UNRESOLVED" });
						expect(calls).toEqual(["save", ...(gone ? ["delete"] : [])]);
						expect(await inner.read(id)).toBe(
							gone ? null : found === "another key" ? other : peers,
						);
						if (gone) return;
						await inner.update(id, () => peers);
						if (resolved === "applied") await expectBlockedFrom(made, id, sentAt[0] as number);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					});
				}
			}

			for (const check of ["finds a peer's record", "fails"] as const) {
				test(`a success that finds another key keeps the saved command when another refusal took the place of the one it asks the store about, and that ${check}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const [third] = timeouts();
					const answers = [first.promise, second.promise, third.promise];
					const made = await sentRepeatedly(2, answers, { retryCommands });
					const { registry, inner: entries, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
					const settlement = holdNext(hook, "before");
					first.resolve(APPLIED);
					await settlement.reached;
					second.resolve(refusal);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					await entries.update(id, () => peers);
					const looking = holdRead(hook, "read");
					settlement.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					third.resolve(refusal);
					expect(await sent[2]).toMatchObject({ status: "not_applied" });
					expect(await entries.entries()).toEqual([]);
					await entries.update(id, () => peers);
					if (check === "fails") looking.gate.reject(new Error("store down"));
					else looking.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save", "save", "save"]);
					expect(await entries.read(id)).toBe(peers);
				});
			}

			for (const confirmed of ["before", "after"] as const) {
				for (const found of ["a peer's record", "nothing"] as const) {
					test(`a success whose store reads back what a peer stored after a refusal deleted the record it had found asks again, when that is confirmed ${confirmed} the success, and finds ${found}`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first, second] = timeouts();
						const answers = [first.promise, second.promise];
						const made = await sentRepeatedly(2, answers, { retryCommands });
						const { registry, inner: entries, hook, sent, id } = made;
						const record = await recordOf(registry, id);
						const peers = serializeIntentRecord({ ...record, idempotencyKey: "peer-key" });
						const settlement = holdNext(hook, "after");
						first.resolve(APPLIED);
						await settlement.reached;
						const deletion = holdNext(hook, "after");
						second.resolve(refusal);
						await deletion.reached;
						expect(await entries.entries()).toEqual([]);
						const refuse = async () => {
							deletion.gate.resolve(undefined);
							expect(await sent[1]).toMatchObject({ status: "not_applied" });
						};
						if (confirmed === "before") await refuse();
						await entries.update(id, () => peers);
						hook.readBack = true;
						const gone = found === "nothing";
						if (gone && confirmed === "before") {
							const looking = holdRead(hook, "read");
							settlement.gate.resolve(undefined);
							await looking.reached;
							await entries.update(id, () => null);
							looking.gate.resolve(undefined);
						} else settlement.gate.resolve(undefined);
						const settled = await sent[0];
						expect(settled).toMatchObject({ status: "applied" });
						expect(settled !== undefined && "recordRetained" in settled).toBe(
							!gone || confirmed === "after",
						);
						delete hook.readBack;
						if (confirmed === "after") {
							if (gone) await entries.update(id, () => null);
							await refuse();
						}
						expect(calls).toEqual(["save", "save", ...(gone ? ["delete"] : [])]);
						expect(await entries.read(id)).toBe(gone ? null : peers);
					});
				}
			}

			for (const during of [
				"a release finds that record and declines",
				"it is refused and finds that record",
				"it is refused and the store fails",
			] as const) {
				test(`an applied attempt bounds the record that a peer stored with its key since, when ${during} before a released one that still ran has ended`, async () => {
					const [first, second] = timeouts();
					const release: { meanwhile?: () => Promise<unknown> } = {};
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						acknowledgeDuplicateRisk: async () => {
							await release.meanwhile?.();
							return true;
						},
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					await abandonedByPeer(registry, id);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					await made.send();
					const record = await recordOf(registry, id);
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					if (during === "a release finds that record and declines") {
						await abandonedByPeer(registry, id);
						release.meanwhile = () => inner.update(id, () => peers);
						expect(await runner.release(scope, project, id)).toMatchObject({
							reason: "ACKNOWLEDGEMENT_REQUIRED",
						});
						first.reject(httpError(0, "TIMEOUT"));
					} else {
						if (during === "it is refused and the store fails") hook.before = fail;
						first.resolve(refusal);
					}
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, sentAt[1] as number);
				});
			}

			for (const found of [
				"a peer's record",
				"nothing, while another key is admitted",
				"no answer",
			] as const) {
				for (const earlier of [false, true]) {
					const bounds = earlier || found === "no answer";
					test(`the last request with a key ${bounds ? "keeps the retry window" : "bounds nothing"} when it asks the store about a refusal, and finds ${found}${earlier ? ", after an earlier one timed out" : ""}`, async () => {
						const [handed, handoff] = [deferred<undefined>(), deferred<undefined>()];
						const { calls, retryCommands } = loggedCommands();
						const [[handing, late], [other, refused]] = [timeouts(), timeouts()];
						const answers = [handing, ...(earlier ? [late] : []), other, refused].map(
							({ promise }) => promise,
						);
						const { length: count } = answers;
						let key = "one-key";
						const made = await through(copied, answers, {
							newKey: () => key,
							extra: {
								retryCommands,
								onInvitationIssued: async () => {
									handed.resolve(undefined);
									await handoff.promise;
									return undefined;
								},
							},
						});
						const { runner, registry, clock, inner: entries, hook } = made;
						const { now: start } = clock;
						const sent: Promise<SharingMutationOutcome>[] = [];
						const send = async () => {
							clock.now += 1_000;
							sent.push(runner.submit(scope, invite));
							await made.sent(sent.length);
						};
						await send();
						const [id] = await made.stored();
						const record = await recordOf(registry, id);
						handing.resolve({
							ok: true,
							code: "APPLIED",
							sharingRevision: "3",
							invitation: { id: "inv_1", token: "tok_SECRET" },
						});
						await handed.promise;
						expect(await entries.entries()).toEqual([]);
						await send();
						for (let more = 2; more < count; more += 1) {
							await entries.update(id, () => null);
							await send();
						}
						// The refusal of the last one has to be checked: a success found another key since.
						const deletion = holdNext(hook, "after");
						refused.resolve(refusal);
						await deletion.reached;
						const peers = peersNow(record, clock, "peer-key");
						await entries.update(id, () => peers);
						other.resolve(ALREADY);
						expect(await sent.at(-2)).toMatchObject({ status: "applied", recordRetained: true });
						deletion.gate.resolve(undefined);
						expect(await sent.at(-1)).toMatchObject({ status: "not_applied" });
						// This one finds nothing stored, which counts once the first one has ended.
						await entries.update(id, () => null);
						if (earlier) {
							late.reject(httpError(0, "TIMEOUT"));
							expect(await sent[1]).toMatchObject({ status: "unknown" });
						}
						expect(await entries.entries()).toEqual([]);
						await entries.update(id, () => peers);
						if (found === "no answer") hook.read = fail;
						const before = [...calls];
						if (found === "nothing, while another key is admitted") {
							await entries.update(id, () => null);
							hook.found = async () => {
								key = "other-key";
								await send();
							};
						}
						handoff.resolve(undefined);
						expect(await sent[0]).toMatchObject({ status: "applied" });
						expect(hook.read).toBeUndefined();
						expect(hook.found).toBeUndefined();
						if (sent.length > count) expect(await sent.at(-1)).toMatchObject({ status: "applied" });
						else expect(calls).toEqual(before);
						clock.now += 1_000;
						await entries.update(id, () => peersNow(record, clock));
						// That of the second one: the first was alone with the key when it was applied. The refused one deleted
						// its own record, so once a peer's key has taken its place, nothing with this one is left to bound.
						// With one that timed out before, the peer's key took the place of the record of a later one, which a
						// peer may bring back.
						await expectBlockedFrom(made, id, bounds ? start + 2_000 : clock.now);
					});
				}
			}

			/** A submission takes the place of `id`, in the same instant, and the runner is not told that it did. */
			async function replacedUntold(
				made: Awaited<ReturnType<typeof through>>,
				id: string,
				how: "its registry failed" | "a peer changed it",
				change?: Partial<IntentRecord>,
			) {
				const { runner, registry, inner, hook } = made;
				await inner.update(id, () => null);
				if (how === "its registry failed") {
					hook.after = fail;
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
					if (change !== undefined)
						await registry.transition(id, "one-key", (current) => ({ ...current, ...change }));
				} else {
					hook.readBack = true;
					hook.after = async () => {
						const written = await recordOf(registry, id);
						const changed = { status: "unknown" as const, attempts: 2, ...change };
						await inner.update(id, () => serializeIntentRecord({ ...written, ...changed }));
					};
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					delete hook.readBack;
				}
				const left = await inner.read(id);
				expect(left).not.toBeNull();
				return left;
			}
			const sameInstant = { newKey: () => "one-key" };

			test("a refusal leaves a submission of the same instant that its registry stored before it failed", async () => {
				const [first] = timeouts();
				const made = await through(untold, [first.promise], sameInstant);
				const { runner, client, inner } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id, written] = await made.stored();
				expect(await replacedUntold(made, id, "its registry failed")).toBe(written);
				first.resolve(refusal);
				expect(await attempt).toMatchObject({ status: "unknown", concurrentAttempt: true });
				expect(await inner.entries()).toHaveLength(1);
				expect(client.sent).toHaveLength(1);
			});

			for (const how of ["its registry failed", "a peer changed it"] as const) {
				test(`a release leaves a submission of the same instant that a peer abandoned during the acknowledgment, when ${how} before its answer`, async () => {
					const [asked, acknowledged] = [deferred<undefined>(), deferred<boolean>()];
					const made = await through(untold, [httpError(0, "TIMEOUT")], {
						...sameInstant,
						extra: {
							acknowledgeDuplicateRisk: () => {
								asked.resolve(undefined);
								return acknowledged.promise;
							},
						},
					});
					const { runner, registry, inner, clock } = made;
					const id = intentOf(await runner.submit(scope, grant));
					await abandonedByPeer(registry, id);
					const released = runner.release(scope, project, id);
					await asked.promise;
					const peers = { status: "abandoned", attempts: 1, updatedAt: clock.now + 1 } as const;
					const left = await replacedUntold(made, id, how, peers);
					acknowledged.resolve(true);
					expect(await released).toMatchObject({
						status: "blocked",
						reason: "ACKNOWLEDGEMENT_REQUIRED",
					});
					expect(await inner.read(id)).toBe(left);
				});

				for (const method of ["retry", "abandon"] as const) {
					test(`${method === "retry" ? "a retry" : "an abandonment"} that waits for the store leaves a submission of the same instant that replaced the record it read, when ${how} before its answer`, async () => {
						const made = await through(untold, [httpError(0, "TIMEOUT")], sameInstant);
						const { runner, client, inner, hook } = made;
						const id = intentOf(await runner.submit(scope, grant));
						const waiting = holdNext(hook, "before");
						const answer = runner[method](scope, project, id);
						await waiting.reached;
						const left = await replacedUntold(made, id, how);
						waiting.gate.resolve(undefined);
						expect(await answer).toEqual({ status: "blocked", reason: "NOT_FOUND" });
						expect(client.sent).toHaveLength(1);
						expect(await inner.read(id)).toBe(left);
					});
				}
			}

			test("a submission that is undone leaves another one of the same instant that its registry stored before it failed", async () => {
				const made = await through(untold, [], sameInstant);
				const { runner, client, inner, calls, saves, epoch } = made;
				const saved = deferred<undefined>();
				saves.gate = saved.promise;
				const unsent = runner.submit(scope, grant);
				await until(() => calls.length === 1);
				const [id, written] = await made.stored();
				expect(await replacedUntold(made, id, "its registry failed")).toBe(written);
				epoch.now += 1;
				saved.resolve(undefined);
				expect(await unsent).toMatchObject({ reason: "SCOPE_CHANGED", intentStatus: "pending" });
				expect(await inner.read(id)).toBe(written);
				expect(client.sent).toHaveLength(0);
			});

			test("an attempt that was restored too late leaves the same bytes of a submission that its registry stored before it failed", async () => {
				const [first] = timeouts();
				const made = await through(untold, [first.promise], {
					...sameInstant,
					extra: { acknowledgeDuplicateRisk: () => true },
				});
				const { runner, registry, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				const restoration = holdNext(hook, "after");
				first.reject(httpError(0, "TIMEOUT"));
				await restoration.reached;
				const restored = await inner.read(id);
				await abandonedByPeer(registry, id);
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				const unknown = { status: "unknown" } as const;
				expect(await replacedUntold(made, id, "its registry failed", unknown)).toBe(restored);
				restoration.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "unknown" });
				expect(await inner.read(id)).toBe(restored);
			});

			/**
			 * A registry that stores the second submission, of `invite`, for the intent of `grant`, and whose hook
			 * tells of that one, but of no key.
			 */
			const mergingSecond = (registry: IntentRegistry): IntentRegistry => {
				let begins = 0;
				return {
					...registry,
					begin: (input) => {
						begins += 1;
						if (begins !== 2) return registry.begin(input);
						const [symbol] = Object.getOwnPropertySymbols(input);
						if (symbol === undefined) throw new Error("no hook");
						const told = (input as unknown as Record<symbol, AdmissionHook>)[symbol];
						return registry.begin(
							withAdmissionHook({ scope: input.scope, command: grant }, (id, creating) =>
								told?.(id, creating),
							),
						);
					},
				};
			};

			for (const answered of ["applied", "resolved as applied"] as const) {
				for (const stored of ["still there", "replaced by a peer's"] as const) {
					test(`an attempt ${answered} leaves and bounds the record of a submission whose registry told of its intent, but of no key, and then fails, when that is ${stored}`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const [first] = timeouts();
						const made = await through(mergingSecond, [first.promise], {
							...sameInstant,
							extra: { resolveOutcome },
						});
						const { runner, registry, clock, inner, hook } = made;
						const { now: start } = clock;
						const attempt = runner.submit(scope, grant);
						await made.sent(1);
						const [id] = await made.stored();
						const record = await recordOf(registry, id);
						const resolving = answered === "resolved as applied";
						let reconciling: Promise<SharingMutationOutcome> | undefined;
						if (resolving) {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await attempt).toMatchObject({ status: "unknown" });
							await registry.transition(id, "one-key", (current) => ({
								...current,
								status: "pending",
							}));
							reconciling = runner.reconcile(scope, project, id);
							await asked;
						}
						await inner.update(id, () => null);
						const paused = holdNext(hook, "after");
						const later = runner.submit(scope, invite);
						await paused.reached;
						const there = stored === "still there";
						const settling = there ? undefined : holdNext(hook, "after");
						if (there) expect((await recordOf(registry, id)).sentAt).toBe(start);
						else await inner.update(id, () => null);
						const left = await inner.read(id);
						if (resolving) resolution.resolve("applied");
						else first.resolve(APPLIED);
						if (settling !== undefined) {
							await settling.reached;
							settling.gate.resolve(undefined);
						}
						const outcome = await (reconciling ?? attempt);
						// The record that was read before the resolver was asked is gone either way.
						if (resolving)
							expect(outcome).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
						else {
							expect(outcome).toMatchObject({ status: "applied" });
							expect("recordRetained" in outcome).toBe(there);
						}
						expect(await inner.read(id)).toBe(left);
						clock.now += 1_000;
						await inner.update(id, () => peersNow(record, clock));
						paused.gate.reject(new Error("store down"));
						expect(await later).toMatchObject({ status: "unavailable" });
						await expectBlockedFrom(made, id, start);
					});
				}
			}

			for (const second of [
				"fails before it stores anything",
				"is admitted with another key and applied",
				"stores a record before it fails",
			] as const) {
				test(`an applied attempt ${second.startsWith("stores") ? "bounds that record" : "bounds nothing"} once one submission failed before the store confirmed the attempt, and another one, still open by then, ${second}`, async () => {
					const [first, last] = timeouts();
					const admitted = second.startsWith("is admitted");
					const answers = [first.promise, ...(admitted ? [ALREADY] : []), last.promise];
					const keys = ["one-key", "one-key", admitted ? "other-key" : "one-key"];
					const made = await through(untold, answers, { newKey: () => keys.shift() ?? "one-key" });
					const { runner, client, clock, inner, hook } = made;
					const { now: applied } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					clock.now += 1_000;
					const failing = holdNext(hook, "before");
					const failed = runner.submit(scope, grant);
					await failing.reached;
					const open = holdNext(hook, "before");
					const later = runner.submit(scope, grant);
					await open.reached;
					failing.gate.reject(new Error("store down"));
					expect(await failed).toMatchObject({ status: "unavailable" });
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied" });
					if (second.startsWith("stores")) hook.after = fail;
					if (second.startsWith("fails")) open.gate.reject(new Error("store down"));
					else open.gate.resolve(undefined);
					expect(await later).toMatchObject({ status: admitted ? "applied" : "unavailable" });
					if (second.startsWith("stores")) {
						await expectBlockedFrom(made, id, applied);
						return;
					}
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const before = client.sent.length;
					const fresh = runner.submit(scope, grant);
					await made.sent(before + 1);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});
			}

			test("an applied attempt bounds nothing once a submission of another intent is admitted, although one failed before, with a registry that uses its own ids", async () => {
				const [first, other] = timeouts();
				const [last] = timeouts();
				const answers = [first.promise, other.promise, last.promise];
				const made = await through(withOwnIds, answers, sameInstant);
				const { runner, clock, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [storedId] = await made.stored();
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				clock.now += 1_000;
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const open = holdNext(hook, "before");
				const invited = runner.submit(scope, invite);
				await open.reached;
				deletion.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				open.gate.resolve(undefined);
				await made.sent(2);
				// The other one is not answered yet.
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(3);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				const kept = (await inner.read(storedId)) as string;
				expect(JSON.parse(kept)).toMatchObject({ status: "unknown", sentAt: start });
				other.resolve(ALREADY);
				expect(await invited).toMatchObject({ status: "applied" });
			});

			test("an applied attempt bounds nothing when another submission fails while the store is asked about the one that failed before", async () => {
				const [first, last] = timeouts();
				const made = await through(untold, [first.promise, last.promise], sameInstant);
				const { runner, clock, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				looking.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(2);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, start);
			});

			for (const when of ["before", "after"] as const) {
				test(`an applied attempt bounds nothing once a released one that still ran has ended, when a submission failed ${when} the store confirmed the applied one`, async () => {
					const [first, second] = timeouts();
					const [last] = timeouts();
					const answers = [first.promise, second.promise, last.promise];
					const made = await through(untold, answers, {
						...sameInstant,
						extra: { acknowledgeDuplicateRisk: () => true },
					});
					const { runner, registry, clock, inner, hook } = made;
					const released = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					await abandonedByPeer(registry, id);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					clock.now += 1_000;
					const applied = runner.submit(scope, grant);
					await made.sent(2);
					const deletion = holdNext(hook, "after");
					second.resolve(APPLIED);
					await deletion.reached;
					const failOne = async () => {
						hook.before = fail;
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
					};
					if (when === "before") await failOne();
					deletion.gate.resolve(undefined);
					expect(await applied).toMatchObject({ status: "applied" });
					if (when === "after") await failOne();
					first.reject(httpError(0, "TIMEOUT"));
					expect(await released).toMatchObject({ status: "unknown" });
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const fresh = runner.submit(scope, grant);
					await made.sent(3);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});
			}

			test("a faulted attempt resolved as applied bounds nothing once nothing is stored, when a submission failed while the resolver was asked", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, last] = timeouts();
				const made = await through(untold, [first.promise, last.promise], {
					...sameInstant,
					extra: { resolveOutcome },
				});
				const { runner, clock, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "storage_fault" });
				// The recovery fails too, so the resolver is asked about the fault.
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// The next recovery succeeds, and a peer removes the record before the submission fails.
				hook.after = () => {
					hook.before = async () => {
						await inner.update(id, () => null);
						fail();
					};
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				resolution.resolve("applied");
				const resolved = await resolving;
				expect(resolved).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				expect(resolved).not.toHaveProperty("recordRetained");
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(2);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, start);
			});

			test("two applied attempts bound nothing once both have ended, when the earlier one found the record of the later one before that was deleted, but hears of it only afterwards", async () => {
				const [first, second] = timeouts();
				const [last] = timeouts();
				const answers = [first.promise, second.promise, last.promise];
				const made = await sentRepeatedly(2, answers);
				const { inner, hook, sent, sentAt, id } = made;
				const finding = holdNext(hook, "after");
				first.resolve(APPLIED);
				await finding.reached;
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				finding.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				await made.send();
				last.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[2] as number);
			});

			test("a success that asks the store about a refusal and finds a peer's record with the key leaves that and the command", async () => {
				const made = await refusedBeforePeer("for the store");
				const { calls, inner: entries, hook, id, peers, applied, handoff, firstSettles } = made;
				handoff.resolve(undefined);
				await entries.update(id, () => null);
				const settlement = holdNext(hook, "after");
				firstSettles?.gate.resolve(undefined);
				await settlement.reached;
				const same = peers.replace("peer-key", "one-key");
				await entries.update(id, () => same);
				settlement.gate.resolve(undefined);
				expect(await applied).toMatchObject({ status: "applied", recordRetained: true });
				expect(calls).toEqual(["save", "save", "save"]);
				expect(await entries.read(id)).toBe(same);
			});

			/** `acknowledgeDuplicateRisk` that runs `meanwhile` first, once it is set. */
			function acknowledging() {
				const release: { meanwhile?: () => Promise<unknown> } = {};
				const acknowledgeDuplicateRisk = async () => {
					await release.meanwhile?.();
					return true;
				};
				return { release, acknowledgeDuplicateRisk };
			}

			for (const found of ["that record", "nothing"] as const) {
				test(`a refusal confirmed only after a release found a record that a peer stored with its key asks the store again, and finds ${found}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const { release, acknowledgeDuplicateRisk } = acknowledging();
					const [first] = timeouts();
					const extra = { retryCommands, acknowledgeDuplicateRisk };
					const made = await sentRepeatedly(1, [first.promise, ALREADY], extra);
					const { runner, client, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(refusal);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					await abandonedByPeer(registry, id);
					release.meanwhile = () => inner.update(id, () => peers);
					expect(await runner.release(scope, project, id)).toMatchObject({
						reason: "ACKNOWLEDGEMENT_REQUIRED",
					});
					const gone = found === "nothing";
					if (gone) await inner.update(id, () => null);
					deletion.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual(["save", ...(gone ? ["delete"] : [])]);
					expect(await inner.read(id)).toBe(gone ? null : peers);
					if (gone) return;
					// With the command that the page still holds.
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
				});
			}

			test("a release confirmed only after a success found a record that a peer stored with its key keeps the saved command", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, ALREADY], {
					retryCommands,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, client, registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				expect(calls).toEqual(["save"]);
				expect(await inner.read(id)).toBe(peers);
				// With the command that the page still holds.
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
			});

			test("an applied attempt bounds a record that a release found while the store was asked about a submission that failed", async () => {
				const { release, acknowledgeDuplicateRisk } = acknowledging();
				const [first] = timeouts();
				const made = await through(untold, [first.promise], {
					...sameInstant,
					extra: { acknowledgeDuplicateRisk },
				});
				const { runner, registry, clock, inner, hook } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				await abandonedByPeer(registry, id);
				release.meanwhile = () => inner.update(id, () => peers);
				expect(await runner.release(scope, project, id)).toMatchObject({
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				looking.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				await expectBlockedFrom(made, id, start);
			});

			for (const ending of ["applied", "resolved"] as const) {
				test(`a sent attempt whose fence was a peer's record is faulted again once that is ${ending}, when the store is asked again and finds another key`, async () => {
					const { release, acknowledgeDuplicateRisk } = acknowledging();
					const made = await shadowedByPeer("pending", { acknowledgeDuplicateRisk });
					const { runner, registry, client, hook, inner, id } = made;
					const record = await recordOf(registry, id);
					const peers = await inner.read(id);
					const deletion = holdNext(hook, "after");
					const ended =
						ending === "applied"
							? runner.retry(scope, project, id)
							: runner.reconcile(scope, project, id);
					await deletion.reached;
					const settlement = holdNext(hook, "after");
					if (ending === "applied") {
						// That was the claim. The next one is the settlement.
						deletion.gate.resolve(undefined);
						await settlement.reached;
					} else hook.after = undefined;
					expect(await inner.read(id)).toBeNull();
					await inner.update(id, () => serializeIntentRecord({ ...record, status: "abandoned" }));
					release.meanwhile = () => inner.update(id, () => peers);
					expect(await runner.release(scope, project, id)).toMatchObject({
						reason: "ACKNOWLEDGEMENT_REQUIRED",
					});
					await inner.update(id, () =>
						serializeIntentRecord({ ...record, idempotencyKey: "peer-key" }),
					);
					(ending === "applied" ? settlement : deletion).gate.resolve(undefined);
					expect(await ended).toMatchObject(
						ending === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "UNRESOLVED" },
					);
					await inner.update(id, () => null);
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, storageFault: true },
					]);
					const before = client.sent.length;
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(client.sent).toHaveLength(before);
					expect(await made.keyStored()).toBe(made.sentKey);
				});
			}

			test("an applied attempt bounds a record that a submission stored before it failed, while the store was asked again after a release", async () => {
				const { release, acknowledgeDuplicateRisk } = acknowledging();
				const [first] = timeouts();
				const made = await through(untold, [first.promise], {
					...sameInstant,
					extra: { acknowledgeDuplicateRisk },
				});
				const { runner, registry, clock, inner, hook } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				await abandonedByPeer(registry, id);
				release.meanwhile = () => inner.update(id, () => peers);
				expect(await runner.release(scope, project, id)).toMatchObject({
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				await inner.update(id, () => null);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				expect(await inner.entries()).toHaveLength(1);
				looking.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				await expectBlockedFrom(made, id, start);
			});

			/** Every read of the store fails from now on, until `hook.read` is cleared. */
			function failReads(hook: ReturnType<typeof slowStore>["hook"]) {
				hook.read = () => {
					failReads(hook);
					fail();
				};
			}
			const asGiven = (registry: IntentRegistry): IntentRegistry => registry;

			test("an applied attempt that asks the store about a refusal and gets no answer keeps the retry window for a record that a peer stored meanwhile", async () => {
				const [timed, applied] = timeouts();
				const [refused, more] = timeouts();
				const answers = [timed, applied, refused, more].map(({ promise }) => promise);
				const { calls, retryCommands } = loggedCommands();
				// All in one instant, so that each bounds the others from the same moment.
				const made = await sentRepeatedly(3, answers, { retryCommands }, 0);
				const { registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const settlement = holdNext(hook, "before");
				applied.resolve(APPLIED);
				await settlement.reached;
				refused.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				// Settled by the applied one, it finds nothing: whoever ends last may forget the window.
				timed.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				const looking = holdRead(hook, "read");
				settlement.gate.resolve(undefined);
				await looking.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				looking.gate.reject(new Error("store down"));
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				expect(calls).toEqual(["save", "save", "save"]);
				expect(await inner.read(id)).toBe(peers);
				await expectBlockedFrom(made, id, sentAt[1] as number);
			});

			test("a success that gets no answer about an earlier refusal keeps the command and the retry window", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const [refused, more] = timeouts();
				const answers = [first, second, refused, more].map(({ promise }) => promise);
				const made = await sentRepeatedly(3, answers, { retryCommands });
				const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				refused.resolve(refusal);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				deletion.gate.resolve(undefined);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => null);
				const settlement = holdNext(hook, "after");
				second.resolve(ALREADY);
				await settlement.reached;
				clock.now += 1_000;
				await inner.update(id, () => peersNow(record, clock));
				failReads(hook);
				settlement.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				hook.read = undefined;
				expect(calls).toEqual(["save", "save", "save"]);
				await expectBlockedFrom(made, id, sentAt[0] as number);
				more.resolve(ALREADY);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(Array(4).fill("one-key"));
			});

			test("a refusal that gets no answer when it asks the store again keeps the command in the page", async () => {
				const [later] = timeouts();
				const made = await refusedWhilePeerWasSeen([later.promise]);
				const { runner, client, registry, clock, calls, refusal, hook, inner, sent, id } = made;
				const record = await recordOf(registry, id);
				clock.now += 1_000;
				await inner.update(id, () => peersNow(record, clock));
				hook.read = fail;
				refusal.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(hook.read).toBeUndefined();
				expect(calls).toEqual(["save", "save"]);
				later.resolve(ALREADY);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent.map(keyOf)).toEqual(Array(3).fill("one-key"));
			});

			test("an attempt resolved late bounds a record that nobody could read when the store was asked about a submission that failed", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await through(untold, [first.promise, second.promise], {
					...sameInstant,
					extra: { resolveOutcome },
				});
				const { runner, registry, clock, inner, hook } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				await inner.update(id, () => null);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// The next recovery succeeds, and a peer removes that record before the submission is admitted.
				hook.after = () => {
					hook.before = () => inner.update(id, () => null).then(() => undefined);
				};
				const later = runner.submit(scope, grant);
				await made.sent(2);
				const deletion = holdNext(hook, "after");
				second.resolve(APPLIED);
				await deletion.reached;
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				// It finds nothing, and hears of that only once the read below has failed.
				const settlement = holdNext(hook, "after");
				resolution.resolve("applied");
				await settlement.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				hook.read = fail;
				deletion.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "applied" });
				expect(hook.read).toBeUndefined();
				settlement.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				expect(await inner.read(id)).toBe(peers);
				await expectBlockedFrom(made, id, start);
			});

			test("a refusal confirmed only after a success asked about an earlier one and found another key asks the store again", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const [refused, last] = timeouts();
				const answers = [first, second, refused, last].map(({ promise }) => promise);
				const made = await sentRepeatedly(3, answers, { retryCommands });
				const { registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				const peers = peersNow(record, clock, "peer-key");
				const deletion = holdNext(hook, "after");
				refused.resolve(refusal);
				await deletion.reached;
				await inner.update(id, () => peers);
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				deletion.gate.resolve(undefined);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				await made.send();
				const lastDeletion = holdNext(hook, "after");
				last.resolve(refusal);
				await lastDeletion.reached;
				expect(await inner.entries()).toEqual([]);
				const looking = holdRead(hook, "read");
				second.resolve(ALREADY);
				await looking.reached;
				await inner.update(id, () => peers);
				looking.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				lastDeletion.gate.resolve(undefined);
				expect(await sent[3]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save", "save", "save"]);
				expect(await inner.read(id)).toBe(peers);
			});

			/**
			 * Three more attempts with the key while a store call of an earlier one waits. The second of them was
			 * applied and found the record of the third, which was refused since. The first still runs, but is settled.
			 */
			async function refusedMeanwhile(
				{
					sent,
					send,
					inner,
				}: Pick<Awaited<ReturnType<typeof sentRepeatedly>>, "sent" | "send" | "inner">,
				applied: { readonly resolve: (answer: WireMutationResult) => void },
				refused: { readonly resolve: (answer: WireMutationResult) => void },
			) {
				const from = sent.length;
				for (let more = 0; more < 3; more += 1) await send();
				applied.resolve(APPLIED);
				expect(await sent[from + 1]).toMatchObject({ status: "applied", recordRetained: true });
				refused.resolve(refusal);
				expect(await sent[from + 2]).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				return { stillRunning: sent[from] };
			}

			test("the last request with a key that finds another key drops the refusal that a later one left meanwhile", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [ended, first] = timeouts();
				const [checked, running] = timeouts();
				const [applied, refused] = timeouts();
				const all = [ended, first, checked, running, applied, refused];
				const answers = all.map(({ promise }) => promise);
				const made = await sentRepeatedly(3, answers, { retryCommands });
				const { registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				const peers = peersNow(record, clock, "peer-key");
				// A success finds another key before the store confirms this refusal, which has to be checked then.
				const deletion = holdNext(hook, "after");
				checked.resolve(refusal);
				await deletion.reached;
				await inner.update(id, () => peers);
				first.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				deletion.gate.resolve(undefined);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => null);
				const looking = holdRead(hook, "read");
				ended.reject(httpError(0, "TIMEOUT"));
				await looking.reached;
				const { stillRunning } = await refusedMeanwhile(made, applied, refused);
				await inner.update(id, () => peers);
				looking.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				running.reject(httpError(0, "TIMEOUT"));
				expect(await stillRunning).toMatchObject({ status: "unknown" });
				expect(calls).toEqual(all.map(() => "save"));
				expect(await inner.read(id)).toBe(peers);
			});

			for (const resolution of ["applied", "not_applied"] as const) {
				test(`an attempt resolved late as "${resolution}" that finds another key drops the refusal that a later one left meanwhile`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [[first, running], [applied, refused]] = [timeouts(), timeouts()];
					const answers = [first, running, applied, refused].map(({ promise }) => promise);
					const made = await sentRepeatedly(1, answers, {
						retryCommands,
						resolveOutcome: () => resolution,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const deletion = holdNext(hook, "after");
					const resolving = runner.reconcile(scope, project, id);
					await deletion.reached;
					const { stillRunning } = await refusedMeanwhile(made, applied, refused);
					const peers = peersNow(record, clock, "peer-key");
					await inner.update(id, () => peers);
					deletion.gate.resolve(undefined);
					expect(await resolving).toMatchObject(
						resolution === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "UNRESOLVED" },
					);
					running.reject(httpError(0, "TIMEOUT"));
					expect(await stillRunning).toMatchObject({ status: "unknown" });
					expect(calls).toEqual(["save", "save", "save", "save"]);
					expect(await inner.read(id)).toBe(peers);
				});
			}

			const beginners = [
				["the kit's registry", asGiven],
				["a registry that calls no hook", untold],
			] as const;
			for (const [name, wrap] of beginners) {
				test(`a success confirmed only after a double click found a record that a peer stored with its key leaves that and the command, with ${name}`, async () => {
					const [first, second] = timeouts();
					const made = await through(wrap, [first.promise, second.promise], sameInstant);
					const { runner, client, registry, clock, inner, hook, calls } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, start);
					second.resolve(ALREADY);
					expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
					expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key"]);
				});

				test(`a double click that found a record before that was deleted, and hears of it only afterwards, keeps nothing, with ${name}`, async () => {
					const [first, last] = timeouts();
					const made = await through(wrap, [first.promise, last.promise], sameInstant);
					const { runner, clock, inner, hook, calls } = made;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const finding = holdNext(hook, "after");
					const again = runner.submit(scope, grant);
					await finding.reached;
					// Without a hook, that call may have replaced the record, so only a peer deletes it.
					if (wrap === untold) await inner.update(id, () => null);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					finding.gate.resolve(undefined);
					expect(await again).toMatchObject(inFlight);
					let asked = false;
					hook.read = () => {
						asked = true;
					};
					deletion.gate.resolve(undefined);
					const applied = await attempt;
					expect(applied).toMatchObject({ status: "applied" });
					expect(applied).not.toHaveProperty("recordRetained");
					// Nor does anything tell then when that record was found, so the store is asked again.
					expect(asked).toBe(wrap === untold);
					hook.read = undefined;
					expect(calls).toEqual(["save", "delete"]);
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const start = clock.now;
					const fresh = runner.submit(scope, grant);
					await made.sent(2);
					last.reject(httpError(0, "TIMEOUT"));
					expect(await fresh).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, start);
				});
			}

			for (const operation of [
				"the claim of a retry",
				"the undo of a claim",
				"an abandonment",
				"a release that failed and bounds what is stored",
			] as const) {
				for (const outcome of [
					"finds a record that a peer stored with its key",
					"fails",
				] as const) {
					test(`a success confirmed only after ${operation} ${outcome} keeps the command and the retry window`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [[first, second], [third]] = [timeouts(), timeouts()];
						const answers = [first, second, third].map(({ promise }) => promise);
						const made = await sentRepeatedly(1, answers, {
							retryCommands,
							acknowledgeDuplicateRisk: () => true,
						});
						const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const record = await recordOf(registry, id);
						// It asks the store while nothing is being sent, and the store looks only later.
						let asking: ReturnType<typeof holdNext>;
						let ended: Promise<SharingMutationOutcome>;
						if (operation === "the undo of a claim") {
							const claim = holdNext(hook, "after");
							ended = runner.retry(scope, project, id);
							await claim.reached;
							clock.now += DAY;
							asking = holdNext(hook, "before");
							claim.gate.resolve(undefined);
						} else if (operation === "a release that failed and bounds what is stored") {
							await abandonedByPeer(registry, id);
							const deletion = holdNext(hook, "after");
							ended = runner.release(scope, project, id);
							await deletion.reached;
							asking = holdNext(hook, "before");
							deletion.gate.reject(new Error("store down"));
						} else {
							asking = holdNext(hook, "before");
							const method = operation === "an abandonment" ? "abandon" : "retry";
							ended = runner[method](scope, project, id);
						}
						await asking.reached;
						await made.send();
						const deletion = holdNext(hook, "after");
						second.resolve(APPLIED);
						await deletion.reached;
						expect(await inner.entries()).toEqual([]);
						clock.now += 1_000;
						await inner.update(id, () => peersNow(record, clock));
						if (outcome === "fails") asking.gate.reject(new Error("store down"));
						else asking.gate.resolve(undefined);
						expect(["blocked", "unavailable"]).toContain((await ended).status);
						deletion.gate.resolve(undefined);
						expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
						expect(calls).toEqual(["save", "save"]);
						expect(await recordOf(registry, id)).toMatchObject({ idempotencyKey: "one-key" });
						// That release did not end the first one, which still bounds the record.
						const bounding =
							operation === "a release that failed and bounds what is stored" ? 0 : 1;
						await expectBlockedFrom(made, id, sentAt[bounding] as number);
						third.resolve(ALREADY);
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
						expect(client.sent.map(keyOf)).toEqual(Array(3).fill("one-key"));
					});
				}
			}

			test("a faulted attempt resolved as applied bounds nothing once nothing is stored, when a double click was answered while the resolver was asked", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, last] = timeouts();
				const made = await through(untold, [first.promise, last.promise], {
					...sameInstant,
					extra: { resolveOutcome },
				});
				const { runner, clock, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// It recovers the fault, and finds what that has stored.
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				await inner.update(id, () => null);
				resolution.resolve("applied");
				const resolved = await resolving;
				expect(resolved).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				expect(resolved).not.toHaveProperty("recordRetained");
				clock.now += 1_000;
				const start = clock.now;
				const fresh = runner.submit(scope, grant);
				await made.sent(2);
				last.reject(httpError(0, "TIMEOUT"));
				expect(await fresh).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, start);
			});

			test("a faulted attempt that a recovery restores while the store is asked again about it is not reported as gone", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { release, acknowledgeDuplicateRisk } = acknowledging();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					resolveOutcome,
					acknowledgeDuplicateRisk,
				});
				const { runner, registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				const settlement = holdNext(hook, "after");
				resolution.resolve("applied");
				await settlement.reached;
				// A peer's record with the key comes, is found, and goes.
				const peers = peersNow(record, clock);
				await inner.update(id, () => serializeIntentRecord({ ...record, status: "abandoned" }));
				release.meanwhile = () => inner.update(id, () => peers);
				expect(await runner.release(scope, project, id)).toMatchObject({
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				await inner.update(id, () => null);
				const looking = holdRead(hook, "found");
				settlement.gate.resolve(undefined);
				await looking.reached;
				// This recovers the fault first, and changes nothing else.
				expect(await runner.abandon(scope, project, id)).toMatchObject(inFlight);
				looking.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: "one-key",
					status: "unknown",
				});
			});

			test("a refusal confirmed only after the store was asked about a submission that failed, and held another key, asks the store again", async () => {
				const [first, refused] = timeouts();
				const made = await through(untold, [first.promise, refused.promise], sameInstant);
				const { runner, registry, clock, inner, hook, calls } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				const applied = holdNext(hook, "after");
				first.resolve(APPLIED);
				await applied.reached;
				const failing = holdNext(hook, "before");
				const failed = runner.submit(scope, grant);
				await failing.reached;
				applied.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				const looking = holdRead(hook, "read");
				failing.gate.reject(new Error("store down"));
				await looking.reached;
				const later = runner.submit(scope, grant);
				await made.sent(2);
				const deletion = holdNext(hook, "after");
				refused.resolve(refusal);
				await deletion.reached;
				expect(await inner.entries()).toEqual([]);
				const peers = peersNow(record, clock, "peer-key");
				await inner.update(id, () => peers);
				looking.gate.resolve(undefined);
				expect(await failed).toMatchObject({ status: "unavailable" });
				deletion.gate.resolve(undefined);
				expect(await later).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "delete", "save"]);
				expect(await inner.read(id)).toBe(peers);
			});

			test("a success asks the store once more when a record found during its read is gone again", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, last] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, last.promise], { retryCommands });
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				/** A peer stores a record with the key, a double click finds it, and the peer removes it. */
				const comeAndGo = async () => {
					await inner.update(id, () => peersNow(record, clock));
					expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
					await inner.update(id, () => null);
				};
				await comeAndGo();
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				await comeAndGo();
				let again = false;
				hook.read = () => {
					again = true;
				};
				looking.gate.resolve(undefined);
				const applied = await sent[0];
				expect(applied).toMatchObject({ status: "applied" });
				expect(applied).not.toHaveProperty("recordRetained");
				expect(again).toBe(true);
				expect(calls).toEqual(["save", "delete"]);
				await made.send();
				last.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				await expectWindowFrom(made, id, sentAt[1] as number);
			});

			test("a faulted attempt resolved late keeps the command that its replacement saved, when a release found a record that a peer stored with its key", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const { release, acknowledgeDuplicateRisk } = acknowledging();
				const state = { active: true, saving: false };
				const [saving, save] = [deferred<undefined>(), deferred<undefined>()];
				const deleted: string[] = [];
				const has = () => state.saving;
				const keyed = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
					hasSaveStore: has,
					hasLoadStore: () => false,
					hasDeleteStore: has,
					mark: () => 0,
					save: async () => {
						saving.resolve(undefined);
						await save.promise;
						return true;
					},
					load: () => undefined,
					delete: (_id, key) => void deleted.push(key),
				});
				const made = await sentThenGone({
					...keyed,
					isActive: () => state.active,
					resolveOutcome,
					acknowledgeDuplicateRisk,
				});
				const { runner, client, inner, hook, id, sentKey } = made;
				// Only the replacement is saved, and its undo fails.
				state.saving = true;
				const replaced = runner.submit(scope, grant);
				await saving.promise;
				const replacement = await recordOf(made.registry, id);
				state.active = false;
				hook.before = fail;
				save.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				state.active = true;
				await made.timeOut(false);
				await inner.update(id, () => null);
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				const settlement = holdNext(hook, "after");
				resolution.resolve("applied");
				await settlement.reached;
				const now = replacement.sentAt + 1_000;
				const peers = peersNow({ ...replacement, status: "unknown" }, { now }, sentKey);
				await inner.update(id, () =>
					serializeIntentRecord({ ...replacement, idempotencyKey: sentKey, status: "abandoned" }),
				);
				release.meanwhile = () => inner.update(id, () => peers);
				expect(await runner.release(scope, project, id)).toMatchObject({
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				settlement.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				expect(deleted).toEqual([]);
				expect(await inner.read(id)).toBe(peers);
				expect(client.sent).toHaveLength(1);
			});

			/** The record that is stored is retried with the command that the page still holds, under `key`. */
			async function expectRetried(
				{ runner, client }: Pick<ReturnType<typeof setup>, "runner" | "client">,
				id: string,
				key: string,
			) {
				const before = client.sent.length;
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(before + 1);
				expect(keyOf(client.sent[before])).toBe(key);
			}
			const uniqueKey = () => crypto.randomUUID();

			/** What reads the record, or lists it, while its request is running, and does nothing more. */
			const readers = [
				["an abandonment", "abandon", "found", inFlight],
				["a release", "release", "found", { reason: "ACKNOWLEDGEMENT_REQUIRED" }],
				["a resolution", "reconcile", "found", inFlight],
				["a listing", "unresolved", "listed", [{ inFlight: true }]],
			] as const;
			for (const [name, method, at, answered] of readers) {
				const reading = async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, last] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, last.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
						resolveOutcome: () => "unknown",
					});
					const read = async (): Promise<unknown> =>
						method === "unresolved"
							? await made.runner.unresolved(scope, project)
							: await made.runner[method](scope, project, made.id);
					return { ...made, calls, first, last, read };
				};

				test(`a success confirmed only after ${name} read a record that a peer stored with its key keeps that and the command`, async () => {
					const made = await reading();
					const { registry, clock, inner, hook, calls, first, last, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await made.read()).toMatchObject(answered);
					deletion.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, sentAt[0] as number);
					last.resolve(ALREADY);
					await expectRetried(made, id, "one-key");
				});

				test(`a success forgets the command without asking again when ${name} started to read its record before that was deleted`, async () => {
					const made = await reading();
					const { inner, hook, calls, first, last, sent, sentAt, id } = made;
					const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
					hook[at] = () => {
						reached.resolve(undefined);
						return gate.promise;
					};
					const read = made.read();
					await reached.promise;
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					gate.resolve(undefined);
					expect(await read).toMatchObject(answered);
					let asked = false;
					hook.read = () => {
						asked = true;
					};
					deletion.gate.resolve(undefined);
					const applied = await sent[0];
					expect(applied).toMatchObject({ status: "applied" });
					expect(applied).not.toHaveProperty("recordRetained");
					expect(asked).toBe(false);
					hook.read = undefined;
					expect(calls).toEqual(["save", "delete"]);
					expect(await inner.entries()).toEqual([]);
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt[1] as number);
				});
			}

			test("a resolution confirmed only after a submission that failed read the record that a sent attempt relies on leaves it and its command", async () => {
				const made = await shadowedByPeer();
				const { runner, inner, hook, calls, id } = made;
				const peers = (await inner.read(id)) as string;
				const before = [...calls];
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				expect(await inner.read(id)).toBeNull();
				await inner.update(id, () => peers);
				hook.before = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				deletion.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "unknown", code: "UNRESOLVED" });
				expect(calls).toEqual(before);
				expect(await inner.read(id)).toBe(peers);
				await expectRetried(made, id, made.replacedBy);
			});

			test("a release confirmed only after a retry read its claim again, which a peer had stored again, keeps the command", async () => {
				const [running] = timeouts();
				const made = await claimNotConfirmed([running.promise], {
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, inner, hook, calls, id, claim, retried, claimed } = made;
				// The registry does not tell whether this replaced the claim, so the retry reads it again.
				expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
				await inner.update(id, () => claimed.replace('"pending"', '"abandoned"'));
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => claimed);
				claim.gate.resolve(undefined);
				await made.sent(2);
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				expect(calls).toEqual(["save"]);
				running.reject(httpError(0, "TIMEOUT"));
				expect(await retried).toMatchObject({ status: "unknown" });
				expect(calls).toEqual(["save"]);
				await expectRetried(made, id, keyOf(made.client.sent[0]));
			});

			for (const [name, wrap] of [
				["the kit's registry", asGiven],
				["a registry that passes the hook on", copied],
				["a registry that passes the hook on for another id", forwardingOwnIds],
			] as const) {
				test(`a success confirmed only after a double click, which had found its record before, is answered with one that a peer stored since keeps that and the command, with ${name}`, async () => {
					const [first] = timeouts();
					const made = await through(wrap, [first.promise], sameInstant);
					const { runner, registry, clock, inner, hook, calls } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [storedId] = await made.stored();
					const id = wrap === forwardingOwnIds ? renamed(storedId) : storedId;
					const record = await recordOf(registry, storedId);
					const finding = holdNext(hook, "after");
					const again = runner.submit(scope, grant);
					await finding.reached;
					// Without a known hook, that call may have replaced the record, so only a peer deletes it.
					if (wrap !== asGiven) await inner.update(storedId, () => null);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(storedId, () => peers);
					hook.readBack = true;
					finding.gate.resolve(undefined);
					expect(await again).toMatchObject(inFlight);
					delete hook.readBack;
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save"]);
					expect(await inner.read(storedId)).toBe(peers);
					await expectBlockedFrom(made, id, start);
					await expectRetried(made, id, "one-key");
				});
			}

			/** Restores the faults of `made`, and reads nothing that would tell of it. */
			async function recoverOnly({
				runner,
				hook,
				id,
			}: Pick<Awaited<ReturnType<typeof sentRepeatedly>>, "runner" | "hook" | "id">) {
				hook.read = fail;
				expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "unavailable" });
				expect(hook.read).toBeUndefined();
			}
			for (const stays of [false, true]) {
				for (const resolution of ["applied", "not_applied"] as const) {
					test(`an attempt that a recovery restores while the store settles it as "${resolution}" keeps its record and its command, when that record was ${stays ? "still" : "not"} stored`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const { asked, resolution: answer, resolveOutcome } = heldResolver();
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							retryCommands,
							resolveOutcome,
						});
						const { runner, inner, hook, sent, sentAt, id } = made;
						if (!stays) await made.gone();
						hook.before = fail;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "storage_fault" });
						hook.before = fail;
						const resolving = runner.reconcile(scope, project, id);
						await asked;
						const settlement = holdNext(hook, "after");
						answer.resolve(resolution);
						await settlement.reached;
						expect(await inner.entries()).toEqual([]);
						await recoverOnly(made);
						expect(await made.registry.get(id)).toMatchObject({ status: "unknown" });
						settlement.gate.resolve(undefined);
						expect(await resolving).toMatchObject(
							resolution === "applied"
								? { status: "applied", recordRetained: true }
								: stays
									? { status: "unknown", code: "UNRESOLVED" }
									: // The answer ends the fault. See DESIGN.md, "Storage faults".
										{ status: "not_applied" },
						);
						expect(calls).toEqual(["save"]);
						expect(await inner.entries()).toHaveLength(1);
						await expectBlockedFrom(made, id, sentAt[0] as number);
						await expectRetried(made, id, "one-key");
					});
				}
			}

			test("an attempt resolved as applied keeps the record of a later one with its key that ended while its unsent replacement was undone", async () => {
				const keys = ["one-key", "unsent-key", "one-key"];
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, later] = timeouts();
				const made = await through(asGiven, [first.promise, later.promise], {
					newKey: () => keys.shift() as string,
					extra: { resolveOutcome },
				});
				const { runner, registry, clock, inner, hook, epoch, calls } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await inner.update(id, () => null);
				clock.now += 1_000;
				const admission = holdNext(hook, "after");
				const replaced = runner.submit(scope, grant);
				await admission.reached;
				epoch.now += 1;
				hook.before = fail;
				admission.gate.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "unsent-key" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// The store is asked about the attempt first, and to undo the replacement then.
				const undoing = deferred<ReturnType<typeof holdNext>>();
				hook.after = () => undoing.resolve(holdNext(hook, "after"));
				resolution.resolve("applied");
				const undo = await undoing.promise;
				await undo.reached;
				expect(await inner.entries()).toEqual([]);
				const again = runner.submit(scope, grant);
				await made.sent(2);
				later.reject(httpError(0, "TIMEOUT"));
				expect(await again).toMatchObject({ status: "unknown" });
				// Other tabs know the window from the record alone.
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
				undo.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				expect(calls).toEqual(["save", "save"]);
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: "one-key",
					status: "unknown",
				});
				await expectBlockedFrom(made, id, start);
				await expectRetried(made, id, "one-key");
			});

			test("an answer that is out of date by the time the store tells of another key drops the refusal which that disproves", async () => {
				const { calls, retryCommands } = loggedCommands();
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [[first, running], [lost, refused]] = [timeouts(), timeouts()];
				const answers = [first, running, lost, refused].map(({ promise }) => promise);
				// All in one instant, so that a release of any of them ends the faults of all.
				const made = await sentRepeatedly(
					1,
					answers,
					{ retryCommands, resolveOutcome, acknowledgeDuplicateRisk: () => true },
					0,
				);
				const { runner, registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				const settlement = holdNext(hook, "after");
				resolution.resolve("applied");
				await settlement.reached;
				// The next submission restores the first one, and a peer removes that record before it is admitted.
				hook.after = () => {
					hook.before = () => inner.update(id, () => null).then(() => undefined);
				};
				for (let more = 0; more < 3; more += 1) await made.send();
				const original = (await inner.read(id)) as string;
				const peers = peersNow(record, clock, "peer-key");
				await inner.update(id, () => peers);
				const looking = holdRead(hook, "found");
				settlement.gate.resolve(undefined);
				await looking.reached;
				// A later one with the key loses its fence, so the answer is about none that is known now.
				hook.before = fail;
				lost.reject(httpError(0, "TIMEOUT"));
				expect(await sent[2]).toMatchObject({ status: "storage_fault" });
				// A release ends that fault, but is confirmed only after the last one was refused.
				await inner.update(id, () => serializeIntentRecord({ ...record, status: "abandoned" }));
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				await inner.update(id, () => original);
				await runner.unresolved(scope, project);
				refused.resolve(refusal);
				expect(await sent[3]).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => peers);
				looking.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				deletion.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				running.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				expect(calls).toEqual(Array(4).fill("save"));
				expect(await inner.read(id)).toBe(peers);
			});

			for (const outcome of ["finds a record that a peer stored with its key", "fails"] as const) {
				test(`a success confirmed only after the removal of what a released attempt restored late ${outcome} keeps the command and the retry window`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					await made.gone();
					const restoring = holdNext(hook, "after");
					first.reject(httpError(0, "TIMEOUT"));
					await restoring.reached;
					await abandonedByPeer(registry, id);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					await made.send();
					const deletion = holdNext(hook, "after");
					second.resolve(APPLIED);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					if (outcome === "fails") hook.before = fail;
					restoring.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					expect(hook.before).toBeUndefined();
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save", "delete", "save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, sentAt[1] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("an undo confirmed only after a peer stored its record again keeps the command that a settled attempt left to delete", async () => {
				const made = await pairedUndo("applied", false);
				const { runner, inner, hook, calls, id, replacedBy } = made;
				const peers = ((await inner.read(id)) as string).replace('"pending"', '"unknown"');
				// The recovery fails, the attempt is settled, and the undo fails once more.
				hook.before = () => {
					hook.before = () => {
						hook.before = fail;
					};
					return fail();
				};
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					recordRetained: true,
				});
				const undo = holdNext(hook, "after");
				const retried = runner.retry(scope, project, id);
				await undo.reached;
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => peers);
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				undo.gate.resolve(undefined);
				expect(await retried).toMatchObject({ status: "applied" });
				expect(keyOf(made.client.sent[1])).toBe(replacedBy);
				expect(calls).toEqual(["save"]);
			});

			for (const ending of ["applied", "resolved as applied", "resolved as not_applied"] as const) {
				test(`an attempt ${ending} only after a listing found another key that the page holds the command for keeps that command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise],
						{
							retryCommands,
							resolveOutcome: () =>
								ending === "resolved as not_applied" ? "not_applied" : "applied",
						},
						1_000,
						uniqueKey,
					);
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const peers = peersNow(await recordOf(registry, id), clock, "peer-key");
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const own = (await inner.read(id)) as string;
					await inner.update(id, () => peers);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					await inner.update(id, () => own);
					const deletion = holdNext(hook, "after");
					if (ending === "applied") first.resolve(APPLIED);
					const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					deletion.gate.resolve(undefined);
					expect(await ended).toMatchObject({
						status: ending === "resolved as not_applied" ? "not_applied" : "applied",
					});
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectRetried(made, id, "peer-key");
				});
			}

			test("a release drops the command when a peer has abandoned the record again before the store reads it back", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					retryCommands,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, inner, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const unresolved = (await inner.read(id)) as string;
				await abandonedByPeer(registry, id);
				const abandoned = (await inner.read(id)) as string;
				hook.after = () => inner.update(id, () => abandoned).then(() => undefined);
				hook.readBack = true;
				expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				delete hook.readBack;
				expect(await inner.read(id)).toBe(abandoned);
				// The saved copy stays while a record does, but nothing can retry an abandoned one.
				expect(calls).toEqual(["save"]);
				await expectNoCommand(made, [id, unresolved]);
			});

			for (const operation of [
				"a success that asks the store again",
				"a success",
				"a refusal",
				"a timeout",
				"a release",
				"an abandonment",
				"the claim of a retry",
				"the undo of a claim",
			] as const) {
				test(`a success confirmed only after ${operation} of an earlier attempt found its key, which a peer stored again, keeps that record and the command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const { release, acknowledgeDuplicateRisk } = acknowledging();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands, acknowledgeDuplicateRisk },
						1_000,
						uniqueKey,
					);
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					/** Lets the earlier one ask the store, once the later one waits for it to confirm its delete. */
					let ask: () => void;
					let ended: Promise<SharingMutationOutcome> | undefined = sent[0];
					if (operation === "a success that asks the store again") {
						const earlier = holdNext(hook, "after");
						first.resolve(APPLIED);
						await earlier.reached;
						await inner.update(id, () => peersNow(record, clock, record.idempotencyKey));
						await runner.unresolved(scope, project);
						ask = () => earlier.gate.resolve(undefined);
					} else if (operation === "a success") ask = () => first.resolve(APPLIED);
					else if (operation === "a refusal") ask = () => first.resolve(refusal);
					else if (operation === "a timeout") ask = () => first.reject(httpError(0, "TIMEOUT"));
					else if (operation === "a release") {
						const [acknowledged, reached] = [deferred<undefined>(), deferred<undefined>()];
						release.meanwhile = () => {
							reached.resolve(undefined);
							return acknowledged.promise;
						};
						await registry.transition(id, record.idempotencyKey, (current) => ({
							...current,
							status: "abandoned",
						}));
						ended = runner.release(scope, project, id);
						await reached.promise;
						ask = () => acknowledged.resolve(undefined);
					} else {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						if (operation === "the undo of a claim") {
							const claim = holdNext(hook, "after");
							ended = runner.retry(scope, project, id);
							await claim.reached;
							clock.now += DAY;
							const undo = holdNext(hook, "before");
							claim.gate.resolve(undefined);
							await undo.reached;
							ask = () => undo.gate.resolve(undefined);
						} else {
							const asking = holdNext(hook, "before");
							const method = operation === "an abandonment" ? "abandon" : "retry";
							ended = runner[method](scope, project, id);
							await asking.reached;
							ask = () => asking.gate.resolve(undefined);
						}
					}
					await made.send();
					const later = await recordOf(registry, id);
					expect(later.idempotencyKey).not.toBe(record.idempotencyKey);
					const deletion = holdNext(hook, "after");
					second.resolve(APPLIED);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const peers = peersNow(later, clock, later.idempotencyKey);
					await inner.update(id, () => peers);
					ask();
					await ended;
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save", "save"]);
					expect(await inner.read(id)).toBe(peers);
					// The released one still runs, and nothing can be retried until it has ended.
					if (operation === "a release") first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({
						status: operation.startsWith("a success") ? "applied" : "unknown",
					});
					await expectBlockedFrom(made, id, sentAt[1] as number);
					await expectRetried(made, id, later.idempotencyKey);
				});
			}

			for (const operation of [
				"a release",
				"an abandonment",
				"the claim of a retry",
				"the undo of a claim",
			] as const) {
				test(`a refusal confirmed only after ${operation} found another key asks the store again before it forgets the command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, refused] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, refused.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					let claim: ReturnType<typeof holdNext> | undefined;
					let ended: Promise<SharingMutationOutcome> | undefined;
					if (operation === "a release") await abandonedByPeer(registry, id);
					if (operation === "the undo of a claim") {
						claim = holdNext(hook, "after");
						ended = runner.retry(scope, project, id);
						await claim.reached;
						clock.now += DAY;
					}
					const asking = holdNext(hook, "before");
					if (claim !== undefined) claim.gate.resolve(undefined);
					else if (operation === "a release") ended = runner.release(scope, project, id);
					else if (operation === "an abandonment") ended = runner.abandon(scope, project, id);
					else ended = runner.retry(scope, project, id);
					await asking.reached;
					await made.send();
					const deletion = holdNext(hook, "after");
					refused.resolve(refusal);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					const peers = peersNow(record, clock, "peer-key");
					await inner.update(id, () => peers);
					asking.gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: "blocked" });
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(calls).toEqual(["save", "save"]);
					expect(await inner.read(id)).toBe(peers);
				});
			}

			for (const replaced of [false, true]) {
				test(`a success that got no answer about an earlier refusal, and finds nothing when it asks once more, ${replaced ? "keeps the saved command for a submission admitted meanwhile" : "deletes the saved command"}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [[first, refused], [second, last]] = [timeouts(), timeouts()];
					const answers = [first, refused, second, last].map(({ promise }) => promise);
					const keys = { next: "one-key" };
					const made = await sentRepeatedly(2, answers, { retryCommands }, 1_000, () => keys.next);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					refused.resolve(refusal);
					await deletion.reached;
					// It still runs when that is confirmed, and is the one that forgets what the refusal left.
					await made.send();
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					await inner.update(id, () => null);
					const looking = deferred<ReturnType<typeof holdRead>>();
					hook.read = () => {
						looking.resolve(holdRead(hook, "found"));
						fail();
					};
					second.resolve(ALREADY);
					const { reached, gate } = await looking.promise;
					await reached;
					if (replaced) {
						keys.next = "later-key";
						await made.send();
						expect(client.sent.map(keyOf).at(-1)).toBe("later-key");
					}
					gate.resolve(undefined);
					const applied = await sent[2];
					expect(applied).toMatchObject({ status: "applied" });
					expect(applied).not.toHaveProperty("recordRetained");
					expect(calls).toEqual(["save", "save", "save", replaced ? "save" : "delete"]);
					if (!replaced) {
						expect(await inner.entries()).toEqual([]);
						await made.send();
					}
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[3]).toMatchObject({ status: "unknown" });
					await expectWindowFrom(made, id, sentAt[3] as number);
					expect(client.sent.map(keyOf).at(-1)).toBe(keys.next);
					expect(await runner.unresolved(scope, project)).toEqual([]);
				});
			}

			/** Holds the next digest at `gate`. The other ones are calculated as usual. */
			function holdDigest() {
				const { subtle } = crypto;
				const digest = subtle.digest.bind(subtle);
				const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
				let held = false;
				const spy = spyOn(subtle, "digest").mockImplementation((async (
					...input: Parameters<typeof digest>
				) => {
					if (!held) {
						held = true;
						reached.resolve(undefined);
						await gate.promise;
					}
					return digest(...input);
				}) as typeof digest);
				return { reached: reached.promise, gate, restore: () => spy.mockRestore() };
			}

			for (const [whose, resource, answer] of [
				["its resource", project, { reason: "ACKNOWLEDGEMENT_REQUIRED" }],
				["another resource", { type: "project", id: "project_2" }, { reason: "NOT_FOUND" }],
			] as const) {
				test(`a success confirmed while a release asked for ${whose} still calculates the digest for the record that it read, which a peer stored, keeps that and the command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], { retryCommands });
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					const digest = holdDigest();
					try {
						const released = runner.release(scope, resource, id);
						await digest.reached;
						deletion.gate.resolve(undefined);
						expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
						digest.gate.resolve(undefined);
						expect(await released).toMatchObject(answer);
					} finally {
						digest.restore();
					}
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a success confirmed while a listing that had found a record which a peer stored with its key lists once more keeps that and the command", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, other] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, other.promise], { retryCommands });
				const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				// Another intent loses its fence, so that the listing depends on what a recovery does.
				const unrelated = runner.submit(scope, { ...grant, role: "editor" });
				await until(() => client.sent.length === 2);
				hook.before = fail;
				other.reject(httpError(0, "TIMEOUT"));
				const lost = await unrelated;
				expect(lost).toMatchObject({ status: "storage_fault" });
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				clock.now += 1_000;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				const holdListing = () => {
					const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
					hook.listed = () => {
						reached.resolve(undefined);
						return gate.promise;
					};
					return { reached: reached.promise, gate };
				};
				const listing = holdListing();
				const listed = runner.unresolved(scope, project);
				await listing.reached;
				expect(await runner.abandon(scope, project, "no intent")).toMatchObject({
					reason: "NOT_FOUND",
				});
				const again = holdListing();
				listing.gate.resolve(undefined);
				await again.reached;
				deletion.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				again.gate.resolve(undefined);
				expect(await listed).toHaveLength(2);
				expect(calls).toEqual(["save", "save"]);
				expect(await inner.read(id)).toBe(peers);
				await inner.update(intentOf(lost), () => null);
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, "one-key");
			});

			for (const outcome of ["fails", "finds its key"] as const) {
				test(`a success confirmed only after the preservation of a released attempt ${outcome} keeps the record that a peer stored, the command and the retry window`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const preserving = holdNext(hook, outcome === "fails" ? "before" : "after");
					first.reject(httpError(0, "TIMEOUT"));
					await preserving.reached;
					await abandonedByPeer(registry, id);
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
					await made.send();
					const deletion = holdNext(hook, "after");
					second.resolve(APPLIED);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					if (outcome === "fails") preserving.gate.reject(new Error("store down"));
					else preserving.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save", "delete", "save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectBlockedFrom(made, id, sentAt[1] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			/** A command store that other tabs share, with what it was asked. */
			function sharedCommands() {
				const saved = new Map<string, ProjectedCommand>();
				const calls: string[] = [];
				/** The intents whose command was loaded, which a page that holds it does not do. */
				const loads: string[] = [];
				const retryCommands: SharingMutationRunnerOptions["retryCommands"] = {
					save: (id, command) => {
						calls.push("save");
						saved.set(id, command);
					},
					load: (id) => {
						loads.push(id);
						return structuredClone(saved.get(id));
					},
					delete: (id) => {
						calls.push("delete");
						saved.delete(id);
					},
				};
				return { calls, loads, retryCommands };
			}

			for (const ending of ["applied", "not_applied"] as const) {
				for (const [name, then] of [
					["is still stored", "stays"],
					["is stored again while the store is asked", "returns"],
					["cannot be read", "unreadable"],
					["is gone again", "gone"],
					["is gone, and a submission here was admitted meanwhile", "replaced"],
				] as const) {
					const kept = then !== "gone";
					test(`an attempt that ended as "${ending}", confirmed only after a listing found another tab's record, ${kept ? "keeps" : "deletes"} the saved command when that record ${name}`, async () => {
						const { calls, retryCommands } = sharedCommands();
						const [first, last] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, last.promise],
							{ retryCommands },
							1_000,
							uniqueKey,
						);
						const { runner, client, registry, clock, inner, hook, sent, id } = made;
						const peers = peersNow(await recordOf(registry, id), clock, "peer-key");
						const deletion = holdNext(hook, "after");
						first.resolve(ending === "applied" ? APPLIED : refusal);
						await deletion.reached;
						const comes = async () => {
							await inner.update(id, () => peers);
							expect(await runner.unresolved(scope, project)).toHaveLength(1);
						};
						await comes();
						if (then !== "stays" && then !== "unreadable") await inner.update(id, () => null);
						const looking = holdRead(hook, then === "unreadable" ? "read" : "found");
						deletion.gate.resolve(undefined);
						await looking.reached;
						if (then === "returns") await comes();
						if (then === "replaced") await made.send();
						if (then === "unreadable") looking.gate.reject(new Error("store down"));
						else looking.gate.resolve(undefined);
						const ended = await sent[0];
						expect(ended).toMatchObject({ status: ending });
						expect(ended).not.toHaveProperty("recordRetained");
						expect(calls).toEqual(
							then === "gone"
								? ["save", "delete"]
								: then === "replaced"
									? ["save", "save"]
									: ["save"],
						);
						if (then === "replaced") {
							last.reject(httpError(0, "TIMEOUT"));
							expect(await sent[1]).toMatchObject({ status: "unknown" });
							await expectRetried(made, id, keyOf(client.sent[1]));
							return;
						}
						if (!kept) {
							await expectNoCommand(made, [id, peers]);
							return;
						}
						// This page never held the command for that key, and loads it from the store.
						last.resolve(ALREADY);
						await expectRetried(made, id, "peer-key");
						expect(calls).toEqual(["save", "delete"]);
					});
				}
			}

			test("an attempt that ended without any other record deletes the saved command without asking the store again", async () => {
				const { calls, retryCommands } = sharedCommands();
				const [first] = timeouts();
				const { hook, sent } = await sentRepeatedly(1, [first.promise], { retryCommands });
				let asked = false;
				hook.read = () => {
					asked = true;
				};
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				expect(asked).toBe(false);
				expect(calls).toEqual(["save", "delete"]);
			});

			/**
			 * An attempt with "one-key" timed out, and its resolver is being asked while the unsent replacement of the
			 * attempt could not be undone. That was `saved` or not, and is what the page holds the command for.
			 */
			async function replacedWhileAsked(saved: boolean) {
				const keys = ["one-key", "unsent-key", "later-key"];
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first] = timeouts();
				const made = await through(asGiven, [first.promise], {
					newKey: () => keys.shift() as string,
					extra: { resolveOutcome, acknowledgeDuplicateRisk: () => true },
				});
				const { runner, registry, clock, inner, hook, epoch, calls } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				await inner.update(id, () => null);
				clock.now += 1_000;
				const [saving, admission] = [deferred<undefined>(), holdNext(hook, "after")];
				made.saves.gate = saving.promise;
				const replaced = runner.submit(scope, grant);
				await admission.reached;
				if (saved) {
					admission.gate.resolve(undefined);
					await until(() => calls.length === 2);
				}
				epoch.now += 1;
				hook.before = fail;
				admission.gate.resolve(undefined);
				saving.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "unsent-key" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				return { ...made, id, start, record, resolution, resolving };
			}

			/** The same, resolved as `answer` while the store confirms the undo of that replacement at `undo`. */
			async function undoneWhileResolved(answer: OutcomeResolution, saved: boolean) {
				const made = await replacedWhileAsked(saved);
				const { inner, hook, calls, resolution } = made;
				// The store is asked about the attempt first, and to undo the replacement then.
				const undoing = deferred<ReturnType<typeof holdNext>>();
				hook.after = () => undoing.resolve(holdNext(hook, "after"));
				resolution.resolve(answer);
				const undo = await undoing.promise;
				await undo.reached;
				expect(await inner.entries()).toEqual([]);
				const before = [...calls];
				expect(before).toEqual(saved ? ["save", "save"] : ["save"]);
				return { ...made, undo, before };
			}

			for (const saved of [false, true]) {
				for (const answer of ["applied", "not_applied"] as const) {
					for (const stays of [true, false]) {
						test(`an attempt resolved as "${answer}" while its replacement, ${saved ? "saved" : "never saved"}, is undone ${stays ? "keeps the command for" : "forgets the command after"} a record that a peer stored with its key ${stays ? "and that is still there" : "and removed again"}`, async () => {
							const made = await undoneWhileResolved(answer, saved);
							const { runner, clock, inner, calls, id, record, undo, before } = made;
							clock.now += 1_000;
							const peers = peersNow(record, clock);
							// Both keys are found, so what is known of the replacement is out of date as well.
							for (const text of [peersNow(record, clock, "unsent-key"), peers]) {
								await inner.update(id, () => text);
								expect(await runner.unresolved(scope, project)).toHaveLength(1);
							}
							if (!stays) await inner.update(id, () => null);
							undo.gate.resolve(undefined);
							const resolved = await made.resolving;
							expect(resolved).toMatchObject({ status: answer });
							if (answer === "applied" && stays)
								expect(resolved).toMatchObject({ recordRetained: true });
							else expect(resolved).not.toHaveProperty("recordRetained");
							expect(calls).toEqual(stays ? before : [...before, "delete"]);
							if (!stays) return expectNoCommand(made, [id, peers]);
							expect(await inner.read(id)).toBe(peers);
							if (answer === "applied") await expectBlockedFrom(made, id, made.start);
							await expectRetried(made, id, "one-key");
						});
					}
				}
			}

			for (const saved of [true, false]) {
				test(`an attempt resolved as applied has its record reported, and keeps its command, when a peer stores that only while ${saved ? "the command of its undone replacement" : "its own command, which its undone replacement never saved,"} is deleted`, async () => {
					const made = await undoneWhileResolved("applied", saved);
					const { runner, clock, inner, id, record, undo } = made;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					const looking = holdRead(made.hook, "found");
					// Another key was found meanwhile, so the store is asked before the saved command is deleted.
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => null);
					undo.gate.resolve(undefined);
					await looking.reached;
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					looking.gate.resolve(undefined);
					expect(await made.resolving).toMatchObject({ status: "applied", recordRetained: true });
					expect(made.calls).toEqual(made.before);
					expect(await inner.read(id)).toBe(peers);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a success confirmed only after an earlier attempt with another key was restored keeps the command for that", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise],
					{ retryCommands },
					1_000,
					uniqueKey,
				);
				const { client, registry, inner, hook, sent, sentAt, id } = made;
				// The page is about to restore the first one when the second one is answered.
				await made.send();
				const restoring = holdNext(hook, "before");
				first.reject(httpError(0, "TIMEOUT"));
				await restoring.reached;
				const deletion = holdNext(hook, "after");
				second.resolve(APPLIED);
				await deletion.reached;
				expect(await inner.entries()).toEqual([]);
				restoring.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const restored = keyOf(client.sent[0]);
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: restored });
				deletion.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(calls).toEqual(["save", "save"]);
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, restored);
			});

			for (const method of ["abandon", "release"] as const) {
				test(`${method === "abandon" ? "an abandonment" : "a release that found nothing"}, confirmed only after a listing found another key that the page holds the command for, keeps that command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise],
						{ retryCommands, acknowledgeDuplicateRisk: () => true },
						1_000,
						uniqueKey,
					);
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const own = await recordOf(registry, id);
					const peers = peersNow(own, clock, "peer-key");
					await inner.update(id, () => peers);
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					const status = method === "abandon" ? "unknown" : "abandoned";
					await inner.update(id, () => serializeIntentRecord({ ...own, status }));
					const answering = holdNext(hook, "after");
					if (method === "release")
						hook.before = () => inner.update(id, () => null).then(() => undefined);
					const ended = runner[method](scope, project, id);
					await answering.reached;
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					answering.gate.resolve(undefined);
					expect(await ended).toMatchObject(
						method === "abandon" ? { status: "abandoned" } : { reason: "ACKNOWLEDGEMENT_REQUIRED" },
					);
					expect(calls).toEqual(["save"]);
					await expectRetried(made, id, "peer-key");
				});
			}

			for (const [found, keeps] of [
				["nothing", "nothing"],
				["that record, abandoned again", "the saved command"],
				["another key", "the saved command"],
				["that record", "the command"],
				["no answer", "the command"],
			] as const) {
				test(`a release confirmed only after a listing found a record that a peer stored with its key asks the store again, finds ${found} and keeps ${keeps}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					if (found === "nothing") await inner.update(id, () => null);
					else if (found === "another key")
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
					else if (found === "that record, abandoned again") await abandonedByPeer(registry, id);
					else if (found === "no answer") hook.read = fail;
					deletion.gate.resolve(undefined);
					expect(await released).toEqual({ status: "released", kind: "grantRole", intentId: id });
					expect(hook.read).toBeUndefined();
					expect(calls).toEqual(keeps === "nothing" ? ["save", "delete"] : ["save"]);
					if (keeps === "the command") await expectRetried(made, id, "one-key");
					else await expectNoCommand(made, [id, peers]);
				});
			}

			test("a refusal confirmed only after the preservation of an earlier attempt found another key keeps the saved command", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, refused] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, refused.promise], { retryCommands });
				const { registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				refused.resolve(refusal);
				await deletion.reached;
				const peers = peersNow(record, clock, "peer-key");
				await inner.update(id, () => peers);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown", concurrentAttempt: true });
				deletion.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				expect(calls).toEqual(["save", "save"]);
				expect(await inner.read(id)).toBe(peers);
			});

			test("an undo confirmed only after its record was found again, and is gone, deletes the command that a settled attempt left to delete", async () => {
				const made = await pairedUndo("applied", false);
				const { runner, inner, hook, calls, id } = made;
				const unsent = (await inner.read(id)) as string;
				// The recovery fails, the attempt is settled, and the undo fails once more.
				hook.before = () => {
					hook.before = () => {
						hook.before = fail;
					};
					return fail();
				};
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					recordRetained: true,
				});
				const undo = holdNext(hook, "after");
				const recovering = runner.abandon(scope, project, "no intent");
				await undo.reached;
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => unsent);
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				let asked = 0;
				hook.read = () => {
					asked += 1;
				};
				undo.gate.resolve(undefined);
				expect(await recovering).toMatchObject({ reason: "NOT_FOUND" });
				expect(asked).toBe(1);
				expect(calls).toEqual(["save", "delete"]);
			});

			for (const waited of [false, true]) {
				test(`an undo that asks the store again ${waited ? "keeps the saved command for an earlier attempt that waits for an overlapping undo by then" : "deletes the saved command when nothing is stored"}`, async () => {
					const keys = ["earlier-key", "unsent-key"];
					const [earlier] = timeouts();
					const [calls, saving]: [string[], { gate?: Promise<undefined> }] = [[], {}];
					const made = await through(asGiven, [earlier.promise], {
						newKey: () => keys.shift() as string,
						extra: {
							retryCommands: {
								save: async () => {
									calls.push("save");
									await saving.gate;
								},
								load: () => grant,
								delete: () => void calls.push("delete"),
							},
						},
					});
					const { runner, registry, clock, inner, hook, epoch } = made;
					const running = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					await inner.update(id, () => null);
					clock.now += 1_000;
					const save = deferred<undefined>();
					saving.gate = save.promise;
					const replaced = runner.submit(scope, grant);
					await until(() => calls.length === 2);
					epoch.now += 1;
					hook.before = fail;
					save.resolve(undefined);
					expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "unsent-key" });
					// The earlier one finds the replacement, and hears of it only later.
					const preserving = holdNext(hook, "after");
					if (waited) {
						earlier.reject(httpError(0, "TIMEOUT"));
						await preserving.reached;
					} else hook.after = undefined;
					const recover = () => runner.abandon(scope, project, "no intent");
					const undo = holdNext(hook, "after");
					const recovering = recover();
					await undo.reached;
					expect(await inner.entries()).toEqual([]);
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					await runner.unresolved(scope, project);
					await inner.update(id, () => null);
					const overlapping = holdNext(hook, "before");
					const overlapped = recover();
					await overlapping.reached;
					const looking = holdRead(hook, "found");
					undo.gate.resolve(undefined);
					await looking.reached;
					preserving.gate.resolve(undefined);
					// Long enough for the earlier one to hear of the replacement, and to wait for the other undo.
					await new Promise((resolve) => setTimeout(resolve, 0));
					looking.gate.resolve(undefined);
					expect(await recovering).toMatchObject({ reason: "NOT_FOUND" });
					expect(calls).toEqual(waited ? ["save", "save"] : ["save", "save", "delete"]);
					overlapping.gate.resolve(undefined);
					await overlapped;
					if (!waited) return;
					expect(await running).toMatchObject({ status: "unknown" });
					expect(calls).toEqual(["save", "save"]);
					// The undo ended after the preservation started, so only the application's store has the command.
					await expectRetried(made, id, "earlier-key");
				});
			}

			/** The text of `record` as a peer stores it, unresolved. */
			const unresolvedText = (record: IntentRecord) =>
				serializeIntentRecord({ ...record, status: "unknown" });

			for (const ending of ["applied", "resolved as applied", "resolved as not_applied"] as const) {
				test(`an attempt ${ending} only after a listing found another key, which is gone when the store is asked again and finds its own key, keeps the command and the retry window`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise], {
						retryCommands,
						resolveOutcome: () => (ending === "resolved as applied" ? "applied" : "not_applied"),
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const later = await recordOf(registry, id);
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					if (ending !== "applied") {
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
					}
					const deletion = holdNext(hook, "after");
					if (ending === "applied") second.resolve(ALREADY);
					const ended = ending === "applied" ? sent[1] : runner.reconcile(scope, project, id);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					await inner.update(id, () => peersNow(later, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					// Nobody but the attempt itself hears of this one.
					await inner.update(id, () => unresolvedText(later));
					deletion.gate.resolve(undefined);
					expect(await ended).toMatchObject(
						ending === "resolved as not_applied"
							? { status: "unknown", code: "UNRESOLVED" }
							: { status: "applied", recordRetained: true },
					);
					expect(calls).toEqual(["save", "save"]);
					expect(await inner.read(id)).toBe(unresolvedText(later));
					// The record allows a retry from the later one on, and the first one was applied before that.
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a success asks the store once more when its own key is found while an answer with another key is on its way", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], { retryCommands });
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				clock.now += 1_000;
				await inner.update(id, () => peersNow(record, clock));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				looking.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				expect(calls).toEqual(["save"]);
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, "one-key");
			});

			test("a success deletes the saved command in the same step in which it hears that nothing is stored, or not at all once a listing has found another record", async () => {
				const outcomes = new Set<string>();
				// The listing is answered ever later: before, between and after the steps of the success.
				for (let steps = 0; steps < 24; steps += 1) {
					const [first] = timeouts();
					let noted = false;
					const log: string[] = [];
					const made = await sentRepeatedly(
						1,
						[first.promise],
						{
							retryCommands: {
								save: () => undefined,
								load: () => grant,
								delete: () => void log.push(noted ? "deleted too late" : "deleted"),
							},
						},
						1_000,
						uniqueKey,
					);
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const peers = peersNow(await recordOf(registry, id), clock, "peer-key");
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => null);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await inner.update(id, () => peers);
					const list = registry.list.bind(registry);
					// Tells when the runner goes through what was listed, which is when it notes that.
					const spy = spyOn(registry, "list").mockImplementation(async (...input) => {
						const listed = [...(await list(...input))];
						return Object.assign(listed, {
							[Symbol.iterator]: () => {
								noted = true;
								return Array.prototype[Symbol.iterator].call(listed);
							},
						});
					});
					const [listing, answered] = [deferred<undefined>(), deferred<undefined>()];
					hook.listed = () => {
						listing.resolve(undefined);
						return answered.promise;
					};
					const listed = runner.unresolved(scope, project);
					await listing.promise;
					looking.gate.resolve(undefined);
					for (let step = 0; step < steps; step += 1) await Promise.resolve();
					answered.resolve(undefined);
					expect(await listed).toHaveLength(1);
					expect(await sent[0]).toMatchObject({ status: "applied" });
					spy.mockRestore();
					expect(log).not.toContain("deleted too late");
					outcomes.add(log.join());
				}
				expect([...outcomes].sort()).toEqual(["", "deleted"]);
			});

			for (const resolution of ["applied", "not_applied"] as const) {
				test(`an attempt that a recovery restores while the store fails to settle it as "${resolution}" keeps its record, its command and the retry window`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const { asked, resolution: answer, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise], {
						retryCommands,
						resolveOutcome,
					});
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					const later = await recordOf(registry, id);
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await made.gone();
					hook.before = fail;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					const settlement = holdNext(hook, "after");
					answer.resolve(resolution);
					await settlement.reached;
					await recoverOnly(made);
					expect(await registry.get(id)).toMatchObject({ status: "unknown" });
					settlement.gate.reject(new Error("store down"));
					expect(await resolving).toMatchObject({
						status: resolution,
						...(resolution === "applied" ? { recordRetained: true } : {}),
					});
					expect(calls).toEqual(["save", "save"]);
					// Only the page still knows that the first one was applied.
					await inner.update(id, () => unresolvedText(later));
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});

				test(`an attempt that the store fails to settle as "${resolution}" keeps the saved command for another key that a listing found meanwhile`, async () => {
					const { calls, loads, retryCommands } = sharedCommands();
					const { asked, resolution: answer, resolveOutcome } = heldResolver();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], { retryCommands, resolveOutcome });
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					await made.gone();
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					const settlement = holdNext(hook, "after");
					answer.resolve(resolution);
					await settlement.reached;
					const peers = peersNow(record, clock, "peer-key");
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					settlement.gate.reject(new Error("store down"));
					expect(await resolving).toMatchObject({ status: resolution });
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					// This page forgot the command, and loads it from the store.
					expect(loads).toEqual([]);
					await expectRetried(made, id, "peer-key");
					expect(loads).toEqual([id]);
					expect(calls).toEqual(["save", "delete"]);
				});
			}

			for (const stale of ["another key", "that record, abandoned again"] as const) {
				test(`a release that hears of ${stale} only after a listing found a record that can be retried asks the store once more and keeps the command`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					if (stale === "another key")
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
					else await abandonedByPeer(registry, id);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					let again = 0;
					hook.read = () => {
						again += 1;
					};
					looking.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: "released" });
					expect(again).toBe(1);
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const slow of [false, true]) {
				for (const found of ["nothing", "that record, abandoned again", "another key"] as const) {
					test(`a release confirmed only after a submission saw a record that a peer stored with its key forgets the command when it then finds ${found}${slow ? ", also when that submission is answered last" : ""}`, async () => {
						const calls: string[] = [];
						const keyed = withKeyedRetryCommands({} as SharingMutationRunnerOptions, {
							hasSaveStore: () => true,
							hasLoadStore: () => false,
							hasDeleteStore: () => true,
							mark: () => 0,
							save: () => {
								calls.push("save");
								return true;
							},
							load: () => undefined,
							delete: () => void calls.push("delete"),
							retireAdmission: () => void calls.push("retire"),
						});
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							...keyed,
							acknowledgeDuplicateRisk: () => true,
						});
						const { runner, registry, clock, inner, hook, sent, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const record = await recordOf(registry, id);
						await abandonedByPeer(registry, id);
						const deletion = holdNext(hook, "after");
						const released = runner.release(scope, project, id);
						await deletion.reached;
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						await inner.update(id, () => peers);
						const finding = slow ? holdNext(hook, "after") : undefined;
						const submitted = runner.submit(scope, grant);
						await finding?.reached;
						if (slow) expect(await runner.unresolved(scope, project)).toHaveLength(1);
						else expect(await submitted).toMatchObject({ reason: "UNRESOLVED_INTENT" });
						if (found === "nothing") await inner.update(id, () => null);
						else if (found === "another key")
							await inner.update(id, () => peersNow(record, clock, "peer-key"));
						else await abandonedByPeer(registry, id);
						deletion.gate.resolve(undefined);
						expect(await released).toMatchObject({ status: "released" });
						finding?.gate.resolve(undefined);
						expect(await submitted).toMatchObject({ reason: "UNRESOLVED_INTENT" });
						expect(calls).toEqual(found === "nothing" ? ["save", "delete", "retire"] : ["save"]);
						await expectNoCommand(made, [id, peers]);
					});
				}
			}

			test("a release that asks the store about another key forgets the command also for a submission that saw a record with its own key meanwhile, once that is gone", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], {
					retryCommands,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, clock, inner, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const record = await recordOf(registry, id);
				await abandonedByPeer(registry, id);
				const deletion = holdNext(hook, "after");
				const released = runner.release(scope, project, id);
				await deletion.reached;
				clock.now += 1_000;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				const peers = peersNow(record, clock);
				await inner.update(id, () => peers);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				await inner.update(id, () => null);
				looking.gate.resolve(undefined);
				expect(await released).toMatchObject({ status: "released" });
				expect(calls).toEqual(["save", "delete"]);
				await expectNoCommand(made, [id, peers]);
			});

			for (const told of ["when it asks again", "as its answer"] as const) {
				test(`a sent attempt whose fence was a peer's record is faulted again once that is released, when the store reports another key ${told}`, async () => {
					const made = await shadowedByPeer("abandoned");
					const { runner, registry, client, hook, inner, id } = made;
					const record = await recordOf(registry, id);
					const other = serializeIntentRecord({
						...record,
						idempotencyKey: "peer-key",
						status: "unknown",
					});
					let released: Promise<SharingMutationOutcome>;
					if (told === "as its answer") {
						hook.after = () => inner.update(id, () => other).then(() => undefined);
						hook.readBack = true;
						released = runner.release(scope, project, id);
					} else {
						const deletion = holdNext(hook, "after");
						released = runner.release(scope, project, id);
						await deletion.reached;
						expect(await inner.read(id)).toBeNull();
						await inner.update(id, () => unresolvedText(record));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => other);
						deletion.gate.resolve(undefined);
					}
					expect(await released).toMatchObject({ status: "released" });
					delete hook.readBack;
					await inner.update(id, () => null);
					expect(await runner.unresolved(scope, project)).toMatchObject([
						{ intentId: id, storageFault: true },
					]);
					const before = client.sent.length;
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(client.sent).toHaveLength(before);
					expect(await made.keyStored()).toBe(made.sentKey);
				});
			}

			for (const noted of [false, true]) {
				test(`a success keeps the saved command for an earlier attempt that relies on a peer's record with another key${noted ? ", also when a listing found yet another one" : ""}`, async () => {
					const { calls, retryCommands } = sharedCommands();
					const keys = ["earlier-key", "applied-key", "unsent-key"];
					const [first, second] = timeouts();
					const made = await through(asGiven, [first.promise, second.promise], {
						newKey: () => keys.shift() as string,
						extra: { retryCommands },
					});
					const { runner, registry, clock, inner, hook, epoch } = made;
					const earlier = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					await inner.update(id, () => null);
					const applied = runner.submit(scope, grant);
					await made.sent(2);
					await inner.update(id, () => null);
					const admission = holdNext(hook, "after");
					const replaced = runner.submit(scope, grant);
					await admission.reached;
					// It finds the replacement, which a peer changes before that is undone.
					first.reject(httpError(0, "TIMEOUT"));
					expect(await earlier).toMatchObject({ status: "unknown" });
					await registry.transition(id, "unsent-key", (current) => ({ ...current, attempts: 2 }));
					epoch.now += 1;
					admission.gate.resolve(undefined);
					expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "unsent-key" });
					await inner.update(id, () => null);
					const settlement = holdNext(hook, "after");
					second.resolve(APPLIED);
					await settlement.reached;
					if (noted) {
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => null);
					}
					settlement.gate.resolve(undefined);
					expect(await applied).toMatchObject({ status: "applied" });
					expect(calls).toEqual(["save", "save"]);
					// The next submission restores the earlier one instead of sending the command again.
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(calls).toEqual(["save", "save"]);
					await expectRetried(made, id, "earlier-key");
				});
			}

			for (const found of ["nothing", "another key"] as const) {
				test(`a release that finds ${found} keeps the command and the retry window of a submission that repeated its key while the store was asked again`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					await inner.update(id, () => peersNow(record, clock));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () =>
						found === "nothing" ? null : peersNow(record, clock, "peer-key"),
					);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					looking.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: "released" });
					expect(calls).toEqual(["save", "save"]);
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					await expectBlockedFrom(made, id, sentAt[1] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("an undo confirmed only after a listing found another key keeps the retry window for a record with its own key that the store then holds", async () => {
				const calls: string[] = [];
				const state: { active: boolean; saving?: () => void } = { active: true };
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise], {
					retryCommands: {
						save: () => {
							calls.push("save");
							state.saving?.();
						},
						load: () => undefined,
						delete: () => void calls.push("delete"),
					},
					isActive: () => state.active,
				});
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const later = await recordOf(registry, id);
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				await made.gone();
				// Repeats the key as well, is saved, and is then undone because the runner stopped.
				const undo = deferred<ReturnType<typeof holdNext>>();
				state.saving = () => {
					state.active = false;
					undo.resolve(holdNext(hook, "after"));
				};
				const replaced = runner.submit(scope, grant);
				const undoing = await undo.promise;
				await undoing.reached;
				state.active = true;
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => peersNow(later, clock, "peer-key"));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => unresolvedText(later));
				undoing.gate.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				expect(calls).toEqual(["save", "save", "save"]);
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, "one-key");
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				test(`an attempt ${ending} only after a listing found another key keeps its retry window when the store then gives no answer and holds a record with its own key`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						resolveOutcome: () => "applied",
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const deletion = holdNext(hook, "after");
					if (ending === "applied") first.resolve(APPLIED);
					const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
					await deletion.reached;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					// Nobody here hears of this one, which allows a retry for longer.
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock));
					hook.read = fail;
					deletion.gate.resolve(undefined);
					const outcome = await ended;
					expect(outcome).toMatchObject({ status: "applied" });
					expect(outcome).not.toHaveProperty("recordRetained");
					expect(hook.read).toBeUndefined();
					expect(calls).toEqual(["save"]);
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const ending of ["applied", "resolved as applied", "resolved as not_applied"] as const) {
				for (const repeated of [false, true]) {
					test(`an attempt ${ending} whose own key is listed while the store is asked about another one keeps that record when ${repeated ? "the store is asked once more and gives" : "that question gets"} no answer`, async () => {
						const { calls, retryCommands } = loggedCommands();
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							retryCommands,
							resolveOutcome: () => (ending === "resolved as applied" ? "applied" : "not_applied"),
						});
						const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
						const record = await recordOf(registry, id);
						if (ending !== "applied") {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
						}
						const deletion = holdNext(hook, "after");
						if (ending === "applied") first.resolve(APPLIED);
						const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
						await deletion.reached;
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						const looking = holdRead(hook, "found");
						deletion.gate.resolve(undefined);
						await looking.reached;
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						await inner.update(id, () => peers);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						if (repeated) {
							hook.read = fail;
							looking.gate.resolve(undefined);
						} else looking.gate.reject(new Error("store down"));
						expect(await ended).toMatchObject(
							ending === "resolved as not_applied"
								? { status: "unknown", code: "UNRESOLVED" }
								: { status: "applied", recordRetained: true },
						);
						expect(hook.read).toBeUndefined();
						expect(calls).toEqual(["save"]);
						expect(await inner.read(id)).toBe(peers);
						if (ending !== "resolved as not_applied")
							await expectBlockedFrom(made, id, sentAt[0] as number);
						await expectRetried(made, id, "one-key");
					});
				}
			}

			for (const resolution of ["applied", "not_applied"] as const) {
				test(`an attempt that a recovery restores before the resolver answers "${resolution}" keeps its record, its command and the retry window when the store then fails`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const { asked, resolution: answer, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise], {
						retryCommands,
						resolveOutcome,
					});
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					const later = await recordOf(registry, id);
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await made.gone();
					hook.before = fail;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					await recoverOnly(made);
					expect(await registry.get(id)).toMatchObject({ status: "unknown" });
					hook.before = fail;
					answer.resolve(resolution);
					expect(await resolving).toMatchObject({
						status: resolution,
						...(resolution === "applied" ? { recordRetained: true } : {}),
					});
					expect(hook.before).toBeUndefined();
					expect(calls).toEqual(["save", "save"]);
					// Only the page still knows that the first one was applied.
					await inner.update(id, () => unresolvedText(later));
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});

				test(`an attempt that the store fails to settle as "${resolution}" keeps the saved command for another key that a listing found before the resolver answered`, async () => {
					const { calls, loads, retryCommands } = sharedCommands();
					const { asked, resolution: answer, resolveOutcome } = heldResolver();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], { retryCommands, resolveOutcome });
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					await made.gone();
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					const peers = peersNow(record, clock, "peer-key");
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					hook.before = fail;
					answer.resolve(resolution);
					expect(await resolving).toMatchObject({ status: resolution });
					expect(hook.before).toBeUndefined();
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(peers);
					expect(loads).toEqual([]);
					await expectRetried(made, id, "peer-key");
					// The page forgot the command, so it came from the store.
					expect(loads).toEqual([id]);
					expect(calls).toEqual(["save", "delete"]);
				});
			}

			for (const answer of ["applied", "not_applied"] as const) {
				for (const [name, saved, another] of [
					["its saved replacement is forgotten", true, false],
					["its saved replacement is forgotten, also next to another key", true, true],
					["the replacement, never saved, was forgotten", false, false],
				] as const) {
					test(`an attempt resolved as "${answer}" holds its command in the page again for a record found while ${name}, when the store gives no answer after that`, async () => {
						const made = await undoneWhileResolved(answer, saved);
						const { runner, registry, clock, inner, hook, id, record, undo } = made;
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						const others = peersNow(record, clock, "peer-key");
						const looking = holdRead(hook, "found");
						await inner.update(id, () => others);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => null);
						undo.gate.resolve(undefined);
						await looking.reached;
						if (another) {
							await inner.update(id, () => others);
							expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
						}
						await inner.update(id, () => peers);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						if (saved) {
							// The store is asked about the replacement once more, and then about the attempt.
							hook.read = () => {
								hook.read = fail;
							};
							looking.gate.resolve(undefined);
						} else looking.gate.reject(new Error("store down"));
						const resolved = await made.resolving;
						expect(hook.read).toBeUndefined();
						// The attempt was known only to the page, so that answer is what ends its fault.
						expect(resolved).toMatchObject({ status: answer });
						if (answer === "applied") expect(resolved).toMatchObject({ recordRetained: true });
						expect(made.calls).toEqual(made.before);
						expect(await inner.read(id)).toBe(peers);
						if (!another) return expectRetried(made, id, "one-key");
						// Only the key of the attempt is released, so the page still holds the command for the other one.
						await abandonedByPeer(registry, id);
						hook.after = () => inner.update(id, () => others).then(() => undefined);
						hook.readBack = true;
						expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
						delete hook.readBack;
						await expectRetried(made, id, "peer-key");
					});
				}

				for (const unanswered of [false, true]) {
					test(`an attempt resolved as "${answer}" after its unsent replacement was removed holds its command again for a record that a listing found meanwhile${unanswered ? ", also when the store gives no answer about it" : ""}`, async () => {
						const made = await replacedWhileAsked(true);
						const { runner, clock, inner, hook, id, record } = made;
						await inner.update(id, () => null);
						const settlement = holdNext(hook, "after");
						made.resolution.resolve(answer);
						await settlement.reached;
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						await inner.update(id, () => peers);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						if (unanswered) hook.read = fail;
						settlement.gate.resolve(undefined);
						const resolved = await made.resolving;
						expect(resolved).toMatchObject({ status: answer });
						if (answer === "applied") expect(resolved).toMatchObject({ recordRetained: true });
						// The replacement is still to be undone, which forgets its key.
						expect(await runner.abandon(scope, project, "no intent")).toMatchObject({
							reason: "NOT_FOUND",
						});
						expect(await inner.read(id)).toBe(peers);
						await expectRetried(made, id, "one-key");
					});
				}
			}

			for (const [stale, sibling] of [
				["another key", false],
				["that record, abandoned again", false],
				["that record, abandoned again", true],
			] as const) {
				test(`a release that ${sibling ? "a listing of another key made ask the store" : "asks the store again"} and hears of ${stale} keeps the command for a record that a listing finds up to the step in which it decides`, async () => {
					const outcomes = new Set<string>();
					// The listing is answered ever later: before, between and after the steps of the release.
					for (let steps = 0; steps < 24; steps += 1) {
						const { calls, retryCommands } = loggedCommands();
						const [first] = timeouts();
						const made = await sentRepeatedly(1, [first.promise], {
							retryCommands,
							acknowledgeDuplicateRisk: () => true,
						});
						const { runner, client, registry, clock, inner, hook, sent, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const record = await recordOf(registry, id);
						await abandonedByPeer(registry, id);
						const deletion = holdNext(hook, "after");
						const released = runner.release(scope, project, id);
						await deletion.reached;
						clock.now += 1_000;
						const peers = peersNow(record, clock);
						const others = peersNow(record, clock, "peer-key");
						await inner.update(id, () => (sibling ? others : peers));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => peers);
						if (stale === "another key") await inner.update(id, () => others);
						else await abandonedByPeer(registry, id);
						// Tells when the runner looks at what was read, and when it goes through what was listed.
						let [asked, answered, noted] = [0, false, "before"];
						const get = registry.get.bind(registry);
						const getting = spyOn(registry, "get").mockImplementation(async (...input) => {
							asked += 1;
							const read = await get(...input);
							if (read === undefined || asked > 1) return read;
							const { idempotencyKey } = read;
							return Object.defineProperty({ ...read }, "idempotencyKey", {
								get: () => {
									answered = true;
									return idempotencyKey;
								},
							});
						});
						const list = registry.list.bind(registry);
						const listing = spyOn(registry, "list").mockImplementation(async (...input) => {
							const listed = [...(await list(...input))];
							return Object.assign(listed, {
								[Symbol.iterator]: () => {
									if (answered) noted = "after";
									return Array.prototype[Symbol.iterator].call(listed);
								},
							});
						});
						const looking = holdRead(hook, "found");
						deletion.gate.resolve(undefined);
						await looking.reached;
						await inner.update(id, () => peers);
						const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
						hook.listed = () => {
							reached.resolve(undefined);
							return gate.promise;
						};
						const listed = runner.unresolved(scope, project);
						await reached.promise;
						looking.gate.resolve(undefined);
						for (let step = 0; step < steps; step += 1) await Promise.resolve();
						gate.resolve(undefined);
						expect(await listed).toHaveLength(1);
						expect(await released).toMatchObject({ status: "released" });
						getting.mockRestore();
						listing.mockRestore();
						expect(calls).toEqual(["save"]);
						expect(await inner.read(id)).toBe(peers);
						const kept = (await runner.retry(scope, project, id)).status === "applied";
						expect(client.sent).toHaveLength(kept ? 2 : 1);
						// It keeps the command exactly when it asked once more.
						expect(asked).toBe(kept ? 2 : 1);
						outcomes.add(`${noted} the answer, ${kept ? "kept" : "forgotten"}`);
					}
					expect([...outcomes].sort()).toEqual([
						"after the answer, forgotten",
						"after the answer, kept",
						"before the answer, kept",
					]);
				});
			}

			for (const restored of [false, true]) {
				test(`a release confirmed only after a listing found another key, whose own record was abandoned again, ${restored ? "keeps the command when that can be retried by the time it is told" : "forgets the command in the page and keeps the saved one"}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const deletion = holdNext(hook, "after");
					const released = runner.release(scope, project, id);
					await deletion.reached;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => peers);
					await abandonedByPeer(registry, id);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					if (restored) {
						await inner.update(id, () => peers);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
					}
					let again = 0;
					hook.read = () => {
						again += 1;
					};
					looking.gate.resolve(undefined);
					expect(await released).toMatchObject({ status: "released" });
					expect(again).toBe(restored ? 1 : 0);
					hook.read = undefined;
					expect(calls).toEqual(["save"]);
					if (restored) await expectRetried(made, id, "one-key");
					else await expectNoCommand(made, [id, peers]);
				});
			}

			for (const faulted of [false, true]) {
				test(`a success that asks the store about another key leaves the command to a later attempt that repeated its key and is ${faulted ? "recovered" : "preserved"} meanwhile`, async () => {
					const keys = ["one-key", "one-key", "other-key"];
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise],
						{ retryCommands },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => null);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					// The page holds the command for the third key alone, and for none once that is settled.
					await made.send();
					expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key", "other-key"]);
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					if (faulted) {
						hook.before = fail;
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "storage_fault" });
					}
					const restoring = holdNext(hook, "before");
					if (!faulted) second.reject(httpError(0, "TIMEOUT"));
					const recovering = faulted ? runner.abandon(scope, project, "no intent") : undefined;
					await restoring.reached;
					looking.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied" });
					restoring.gate.resolve(undefined);
					await recovering;
					if (!faulted) expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({
						idempotencyKey: "one-key",
						status: "unknown",
					});
					// The server may have seen the key first with the attempt that succeeded.
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const during of [false, true]) {
				test(`an attempt resolved as applied keeps its retry window for a later one that repeated its key while the store was asked about another key, ${during ? "also for a record written before the store answered" : "once the store has answered"}`, async () => {
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands,
						resolveOutcome: () => "applied",
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					const resolving = runner.reconcile(scope, project, id);
					await deletion.reached;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => null);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					if (during) {
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						// Other tabs know the window from the record alone.
						expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[0] });
					}
					looking.gate.resolve(undefined);
					expect(await resolving).toMatchObject({ status: "applied" });
					if (!during) {
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
					}
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a later attempt that repeats the key of a success and ends while the store is asked about another key is stored with the retry window of both", async () => {
				const { retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], { retryCommands });
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				// Other tabs know the window from the record alone.
				expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[0] });
				looking.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, "one-key");
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				test(`an attempt ${ending} keeps its retry window for a later one that repeated its key while the saved command was deleted`, async () => {
					const [deleting, gate] = [deferred<undefined>(), deferred<undefined>()];
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands: {
							save: () => undefined,
							load: () => undefined,
							delete: async () => {
								deleting.resolve(undefined);
								await gate.promise;
							},
						},
						resolveOutcome: () => "applied",
					});
					const { runner, sent, sentAt, id } = made;
					if (ending === "applied") first.resolve(APPLIED);
					else {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
					await deleting.promise;
					await made.send();
					gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: "applied" });
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			/** `retryCommands` whose first delete waits for `gate`. */
			function firstDeleteHeld() {
				const [deleting, gate] = [deferred<undefined>(), deferred<undefined>()];
				let deletes = 0;
				const retryCommands: SharingMutationRunnerOptions["retryCommands"] = {
					save: () => undefined,
					load: () => undefined,
					delete: async () => {
						deletes += 1;
						if (deletes > 1) return;
						deleting.resolve(undefined);
						await gate.promise;
					},
				};
				return { reached: deleting.promise, gate, retryCommands };
			}
			/** Another tab, which knows only what is stored. */
			const freshRunner = ({
				client,
				registry,
				clock,
			}: Pick<ReturnType<typeof setup>, "client" | "registry" | "clock">) =>
				createSharingMutationRunner({ client, registry, now: () => clock.now });

			/**
			 * The first attempt of `made` is answered, and waits: for the store to confirm the delete of its record,
			 * for the store to be asked again, because a listing found the record that a peer stored meanwhile with
			 * its key or with another one, or for the application's store to delete the saved command.
			 */
			const settlementWaits = [
				"the store confirmed that",
				"the store was asked again",
				"the store was asked about another key",
				"the saved command was deleted",
			] as const;
			async function heldSettlement(
				ending: "applied" | "resolved as applied",
				wait: (typeof settlementWaits)[number],
				answers: Promise<WireMutationResult>[],
			) {
				const held = firstDeleteHeld();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, ...answers], {
					retryCommands:
						wait === "the saved command was deleted"
							? held.retryCommands
							: loggedCommands().retryCommands,
					resolveOutcome: () => "applied",
				});
				const { runner, registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				if (ending !== "applied") {
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
				}
				const deletion =
					wait === "the saved command was deleted" ? undefined : holdNext(hook, "after");
				if (ending === "applied") first.resolve(APPLIED);
				const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
				if (deletion === undefined) {
					await held.reached;
					return { ...made, ended, gate: held.gate };
				}
				await deletion.reached;
				if (wait === "the store confirmed that") return { ...made, ended, gate: deletion.gate };
				const key = wait === "the store was asked again" ? "one-key" : "peer-key";
				await inner.update(id, () => peersNow(record, clock, key));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				return { ...made, ended, gate: looking.gate };
			}
			/** `grant` is sent with "one-key" once more after the window from `start`, and has one of its own. */
			async function expectOwnWindow(
				{
					runner,
					client,
					registry,
					clock,
					inner,
				}: Pick<
					Awaited<ReturnType<typeof sentRepeatedly>>,
					"runner" | "client" | "registry" | "clock" | "inner"
				>,
				id: string,
				start: number,
				answer: ReturnType<typeof timeouts>[number],
			) {
				await inner.update(id, () => null);
				clock.now = start + DAY + 1_000;
				const { now: startedAt } = clock;
				const before = client.sent.length;
				const attempt = runner.submit(scope, grant);
				await until(() => client.sent.length === before + 1);
				answer.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({
					idempotencyKey: "one-key",
					sentAt: startedAt,
				});
				const [listed] = await runner.unresolved(scope, project);
				expect(listed).not.toHaveProperty("retryBlocked");
				await expectRetried({ runner, client }, id, "one-key");
			}

			for (const ending of ["applied", "resolved as applied"] as const) {
				for (const wait of settlementWaits) {
					test(`an attempt ${ending} gives its retry window to the record of a later one that repeated its key and ended while ${wait}`, async () => {
						const [second] = timeouts();
						const made = await heldSettlement(ending, wait, [second.promise]);
						const { registry, clock, sent, sentAt, id } = made;
						await made.send();
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						// Other tabs know the window from the record alone.
						const bounded = { idempotencyKey: "one-key", status: "unknown", sentAt: sentAt[0] };
						expect(await registry.get(id)).toMatchObject(bounded);
						made.gate.resolve(undefined);
						expect(await made.ended).toMatchObject({ status: "applied" });
						expect(await registry.get(id)).toMatchObject(bounded);
						const { now: at } = clock;
						const tab = { ...made, runner: freshRunner(made) };
						await expectBlockedFrom(tab, id, sentAt[0] as number);
						clock.now = at;
						await expectRetried(made, id, "one-key");
					});

					test(`an attempt ${ending} bounds no new one once a later one with its key was applied and has ended while ${wait}`, async () => {
						const [second, third] = timeouts();
						const made = await heldSettlement(ending, wait, [second.promise, third.promise]);
						const { inner, sent, sentAt, id } = made;
						await made.send();
						second.resolve(ALREADY);
						expect(await sent[1]).toMatchObject({ status: "applied" });
						expect(await inner.entries()).toEqual([]);
						made.gate.resolve(undefined);
						expect(await made.ended).toMatchObject({ status: "applied" });
						await expectOwnWindow(made, id, sentAt[0] as number, third);
					});
				}

				test(`an attempt ${ending} whose record another key has replaced bounds no new one with its own key`, async () => {
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome: () => "applied",
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const settling = holdNext(hook, "before");
					if (ending === "applied") first.resolve(APPLIED);
					const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
					await settling.reached;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					settling.gate.resolve(undefined);
					expect(await ended).toMatchObject(
						ending === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "RESOLUTION_STALE" },
					);
					await expectOwnWindow(made, id, sentAt[0] as number, second);
				});
			}

			test("an attempt resolved as applied bounds no new one when a later one with its key was applied and has ended before the resolver answered", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [third] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
				});
				const { runner, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await made.send();
				second.resolve(ALREADY);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				await expectOwnWindow(made, id, sentAt[0] as number, third);
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				for (const how of [
					"admits it only after that",
					"throws after it has stored a record",
					"throws after it has stored a record that a peer marked as unknown",
					"throws after it has stored a record that a peer marks as unknown only after that",
					"admits nothing, and a peer changed the record that it stored",
					"throws only after that, with nothing stored",
					"throws before that, with nothing stored",
				] as const) {
					const bounds = !how.endsWith("nothing stored");
					test(`an attempt ${ending} whose key a registry without the hook is asked for while the saved command is deleted ${bounds ? "keeps its retry window" : "bounds no new one"} when that ${how}`, async () => {
						const held = firstDeleteHeld();
						const [first, later] = timeouts();
						const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
						let begins = 0;
						const made = await through(
							(registry) => {
								const silent = untold(registry);
								return {
									...silent,
									begin: async (input) => {
										begins += 1;
										if (begins !== 2) return silent.begin(input);
										began.resolve(undefined);
										if (how === "admits it only after that") {
											await answer.promise;
											return silent.begin(input);
										}
										if (!bounds) {
											await answer.promise;
											return fail();
										}
										const begun = await silent.begin(input);
										const marked =
											how === "throws after it has stored a record that a peer marked as unknown";
										if (how.startsWith("throws") && !marked) return fail();
										const { record } = begun;
										const peers = { ...record, status: "unknown" as const };
										await made.inner.update(record.intentId, () => serializeIntentRecord(peers));
										if (marked) return fail();
										return { ...begun, admitted: false as const, record: peers };
									},
								};
							},
							[first.promise, later.promise],
							{
								newKey: () => "one-key",
								extra: {
									retryCommands: held.retryCommands,
									resolveOutcome: () => "applied" as const,
								},
							},
						);
						const { runner, registry, clock, inner } = made;
						const { now: start } = clock;
						const attempt = runner.submit(scope, grant);
						await made.sent(1);
						const [id] = await made.stored();
						if (ending === "applied") first.resolve(APPLIED);
						else {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await attempt).toMatchObject({ status: "unknown" });
						}
						const ended = ending === "applied" ? attempt : runner.reconcile(scope, project, id);
						await held.reached;
						expect(await inner.entries()).toEqual([]);
						clock.now += 1_000;
						const again = runner.submit(scope, grant).catch((error: unknown) => error);
						await began.promise;
						const overlaps =
							how === "admits it only after that" ||
							how === "throws only after that, with nothing stored";
						if (!overlaps) {
							answer.resolve(undefined);
							await again;
						}
						// By the call that failed itself, and not only once the settlement asks the store about it.
						if (how === "throws after it has stored a record that a peer marked as unknown")
							expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
						if (how.endsWith("only after that") && how.startsWith("throws after")) {
							const later = await recordOf(registry, id);
							expect(later).toMatchObject({ status: "pending", sentAt: start + 1_000 });
							const unknown = serializeIntentRecord({ ...later, status: "unknown" });
							await inner.update(id, () => unknown);
						}
						held.gate.resolve(undefined);
						expect(await ended).toMatchObject({ status: "applied" });
						if (overlaps) answer.resolve(undefined);
						if (how === "admits it only after that") {
							await made.sent(2);
							later.reject(httpError(0, "TIMEOUT"));
							expect(await again).toMatchObject({ status: "unknown" });
						}
						await again;
						if (!bounds) {
							expect(await inner.entries()).toEqual([]);
							return expectOwnWindow(made, id, start, later);
						}
						if (how === "throws after it has stored a record") {
							// Nothing may rewrite it while it is `pending`, so other tabs do not know the window yet.
							const later = await recordOf(registry, id);
							expect(later).toMatchObject({ status: "pending", sentAt: start + 1_000 });
							const unknown = serializeIntentRecord({ ...later, status: "unknown" });
							await inner.update(id, () => unknown);
							expect(await runner.submit(scope, grant)).toMatchObject({
								reason: "UNRESOLVED_INTENT",
							});
						}
						expect(await registry.get(id)).toMatchObject({
							idempotencyKey: "one-key",
							status: "unknown",
							sentAt: start,
						});
						await expectBlockedFrom(made, id, start);
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
					});
				}
			}

			for (const [name, at, answer] of [
				["finds that record when it is asked again", "after", "same_key"],
				["gives no answer when it is asked again", "after", "no_answer"],
				["finds that record when it is asked about another key", "after", "other_same_key"],
				["gives no answer when it is asked about another key", "after", "other_no_answer"],
				["finds that record at once", "before", "survives"],
				["fails", "before", "fails"],
			] as const) {
				test(`a success whose command another key took from the page holds it again for a record that a peer brought back with its key, when the store ${name}`, async () => {
					const keys = ["one-key", "other-key"];
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const settling = holdNext(hook, at);
					first.resolve(APPLIED);
					await settling.reached;
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					expect(client.sent.map(keyOf)).toEqual(["one-key", "other-key"]);
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					const lists = async (text: string) => {
						await inner.update(id, () => text);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
					};
					if (answer.startsWith("other")) await lists(peersNow(record, clock, "peer-key"));
					if (answer === "other_same_key") await inner.update(id, () => peers);
					else if (answer !== "other_no_answer") await lists(peers);
					if (answer === "no_answer") hook.read = fail;
					if (answer === "other_no_answer") {
						const looking = holdRead(hook, "found");
						settling.gate.resolve(undefined);
						await looking.reached;
						await lists(peers);
						looking.gate.reject(new Error("store down"));
					} else if (answer === "fails") settling.gate.reject(new Error("store down"));
					else settling.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(hook.read).toBeUndefined();
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "one-key" });
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const [resolved, fails] of [
				["applied", true],
				["not_applied", true],
				["applied", false],
				["not_applied", false],
			] as const) {
				test(`an attempt resolved as ${resolved} whose command another key took from the page holds it again for a record that a peer brought back with its key, when the store ${fails ? "fails" : "tells of that record"}`, async () => {
					const keys = ["one-key", "other-key"];
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands, resolveOutcome: () => resolved },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					const settling = holdNext(hook, "before");
					const resolving = runner.reconcile(scope, project, id);
					await settling.reached;
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					if (fails) settling.gate.reject(new Error("store down"));
					else settling.gate.resolve(undefined);
					expect(await resolving).toMatchObject(
						!fails
							? { status: "unknown", code: "RESOLUTION_STALE" }
							: resolved === "applied"
								? { status: "applied", recordRetained: true }
								: { status: "unknown", code: "UNRESOLVED" },
					);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const then of ["is still there", "was replaced by one with its own key"] as const) {
				test(`a success that finds another key after a later attempt with its key was refused ${then === "is still there" ? "bounds no new one" : "keeps the command and its retry window"} when that record ${then}`, async () => {
					const keys = ["one-key", "one-key", "other-key"];
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const [third, last] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise, last.promise],
						{ retryCommands },
						1_000,
						() => keys.shift() ?? "one-key",
					);
					const { registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const settling = holdNext(hook, "before");
					first.resolve(APPLIED);
					await settling.reached;
					await made.send();
					second.resolve(refusal);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					// Leaves the page with the command for no key.
					await made.send();
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					if (then !== "is still there")
						hook.after = () =>
							inner.update(id, () => peersNow(record, clock)).then(() => undefined);
					settling.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					if (then === "is still there")
						return expectOwnWindow(made, id, sentAt[0] as number, last);
					last.resolve(ALREADY);
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a success confirmed only after a later attempt with its key was refused bounds no new one when the store then holds nothing first, and another key once it is asked about the refusal", async () => {
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const [third] = timeouts();
				const answers = [first.promise, second.promise, third.promise];
				const made = await sentRepeatedly(1, answers, { retryCommands });
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await made.send();
				second.resolve(refusal);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => peersNow(record, clock));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const others = peersNow(record, clock, "peer-key");
				hook.found = () => inner.update(id, () => others).then(() => undefined);
				deletion.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				expect(await inner.read(id)).toBe(others);
				expect(calls).toEqual(["save", "save"]);
				await expectOwnWindow(made, id, sentAt[0] as number, third);
			});

			test("a success whose store discarded the run that deleted its record, and then found it gone, keeps the retry window of an earlier applied attempt when a later one was refused meanwhile, and the store holds another key once it is asked about that", async () => {
				const [zero, first] = timeouts();
				const [second] = timeouts();
				const made = await sentRepeatedly(1, [zero.promise, first.promise, second.promise], {
					retryCommands: loggedCommands().retryCommands,
				});
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				hook.before = fail;
				zero.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				await made.send();
				const own = await recordOf(registry, id);
				// A peer removes the record before the store runs the settlement again.
				const settling = holdNext(hook, "retried");
				first.resolve(APPLIED);
				await settling.reached;
				await made.send();
				second.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => peersNow(own, clock));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const others = peersNow(own, clock, "peer-key");
				hook.found = () => inner.update(id, () => others).then(() => undefined);
				settling.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.read(id)).toBe(others);
				// The peer brings the record back that it removed, without the window.
				await inner.update(id, () => looseUnknown(own, { now: sentAt[1] as number }));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			test("an attempt resolved as applied that was known only to the page bounds no new one when the store holds another key by then", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
				});
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				await expectOwnWindow(made, id, sentAt[0] as number, second);
			});

			test("an attempt resolved as applied once another key has replaced the record of a later unresolved one keeps its retry window for that one", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
				});
				const { runner, registry, clock, inner, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const later = await recordOf(registry, id);
				expect(later).toMatchObject({ sentAt: sentAt[1] });
				await inner.update(id, () => peersNow(later, clock, "peer-key"));
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				// The peer brings the later one back.
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			test("an attempt that the store fails to settle holds its command again when its record was listed, and a submission with another key then took the command, before the resolver answered", async () => {
				const keys = ["one-key", "other-key"];
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise],
					{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
					1_000,
					() => keys.shift() as string,
				);
				const { runner, registry, clock, inner, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const record = await recordOf(registry, id);
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await made.send();
				await inner.update(id, () => peersNow(record, clock));
				hook.before = fail;
				resolution.resolve("not_applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "UNRESOLVED" });
				expect(hook.before).toBeUndefined();
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await expectRetried(made, id, "one-key");
			});

			for (const during of ["before the store is asked", "while the store answers"] as const) {
				test(`a success that finds another key in the place of a later refused attempt with its key bounds no new one, when that was refused ${during}`, async () => {
					const [first, second] = timeouts();
					const [last] = timeouts();
					const made = await sentRepeatedly(2, [first.promise, second.promise, last.promise], {
						retryCommands: loggedCommands().retryCommands,
					});
					const { registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const refuse = async () => {
						second.resolve(refusal);
						expect(await sent[1]).toMatchObject({ status: "not_applied" });
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
					};
					if (during === "before the store is asked") {
						await refuse();
						first.resolve(APPLIED);
					} else {
						const settling = holdNext(hook, "before");
						first.resolve(APPLIED);
						await settling.reached;
						await refuse();
						settling.gate.resolve(undefined);
					}
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await expectOwnWindow(made, id, sentAt[0] as number, last);
				});
			}

			test("an attempt resolved as applied bounds no new one when a later one with its key was refused, and the resolution found another key before the store confirmed that", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [last] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, last.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
				});
				const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const record = await recordOf(registry, id);
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await made.send();
				const deletion = holdNext(hook, "after");
				second.resolve(refusal);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				deletion.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "not_applied" });
				await expectOwnWindow(made, id, sentAt[0] as number, last);
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				for (const wait of settlementWaits) {
					test(`an attempt ${ending} gives its retry window to the record of a later one that repeated its key already while that is in flight, and ${wait}`, async () => {
						const [second] = timeouts();
						const made = await heldSettlement(ending, wait, [second.promise]);
						const { registry, clock, sent, sentAt, id } = made;
						await made.send();
						// What tells the two apart stays its own.
						const bounded = { idempotencyKey: "one-key", sentAt: sentAt[0], createdAt: sentAt[1] };
						expect(await registry.get(id)).toMatchObject({ ...bounded, status: "pending" });
						const { now: at } = clock;
						await expectBlockedFrom(
							{ ...made, runner: freshRunner(made) },
							id,
							sentAt[0] as number,
						);
						clock.now = at;
						made.gate.resolve(undefined);
						expect(await made.ended).toMatchObject({ status: "applied" });
						second.resolve(ALREADY);
						const settled = await sent[1];
						expect(settled).toMatchObject({ status: "applied" });
						expect(settled).not.toHaveProperty("recordRetained");
						expect(await made.inner.entries()).toEqual([]);
					});
				}
			}

			test("another tab that read a record leaves a later one with its key alone, which took its retry window while that is in flight", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome: () => "applied",
				});
				const { runner, registry, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const abandoning = holdNext(hook, "before");
				const abandoned = freshRunner(made).abandon(scope, project, id);
				await abandoning.reached;
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				await made.send();
				const later = { status: "pending", sentAt: sentAt[0], createdAt: sentAt[1] };
				expect(await registry.get(id)).toMatchObject(later);
				abandoning.gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ reason: "NOT_FOUND" });
				expect(await registry.get(id)).toMatchObject(later);
				deletion.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied" });
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			for (const fails of [false, true]) {
				test(`a submission made while the release of an applied attempt with its key waits is stored with its own retry window, and ${fails ? "bounded once that fails" : "keeps it once that is confirmed"}`, async () => {
					const [first, second] = timeouts();
					const made = await releasing([first.promise, second.promise]);
					const { registry, sent, sentAt, id } = made;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied" });
					await made.send();
					const own = { status: "pending", sentAt: sentAt[1], createdAt: sentAt[1] };
					expect(await registry.get(id)).toMatchObject(own);
					await made.confirm(fails);
					expect(await registry.get(id)).toMatchObject(own);
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({ sentAt: sentAt[fails ? 0 : 1] });
					await expectWindowFrom(made, id, sentAt[fails ? 0 : 1] as number);
				});
			}

			/**
			 * How a later attempt with the key can end while its record may be brought back. `end` runs that attempt
			 * and returns its record, whose place `inner` then gives to a peer's record with another key.
			 */
			const leftBehind = [
				"was applied, but could not be settled",
				"timed out once another key had taken the place of its record",
				"was never sent, and a peer changed its record",
				"was stored by a call that failed",
			] as const;
			async function leaveBehind(
				made: Awaited<ReturnType<typeof sentRepeatedly>>,
				how: (typeof leftBehind)[number],
				answer: ReturnType<typeof timeouts>[number],
				activity: { active: boolean },
			): Promise<IntentRecord> {
				const { runner, registry, clock, inner, hook, sent, id } = made;
				const swap = async (record: IntentRecord) => {
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					return record;
				};
				if (how === "was applied, but could not be settled") {
					await made.send();
					hook.before = fail;
					answer.resolve(ALREADY);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					return swap(await recordOf(registry, id));
				}
				if (how === "timed out once another key had taken the place of its record") {
					await made.send();
					const record = await swap(await recordOf(registry, id));
					answer.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					return record;
				}
				await made.gone();
				if (how === "was stored by a call that failed") {
					hook.after = fail;
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
					return swap(await recordOf(registry, id));
				}
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				const changed = { ...(await recordOf(registry, id)), status: "unknown" as const };
				await inner.update(id, () => serializeIntentRecord(changed));
				activity.active = false;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				activity.active = true;
				expect(await registry.get(id)).toEqual(changed);
				return swap(changed);
			}

			for (const ending of ["applied", "resolved as applied"] as const) {
				for (const how of leftBehind) {
					test(`an attempt ${ending} that finds another key keeps its retry window for the record of a later one that ${how}`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const activity = { active: true };
						const [first, second] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise], {
							retryCommands: loggedCommands().retryCommands,
							resolveOutcome,
							isActive: () => activity.active,
						});
						const { runner, inner, sent, sentAt, id } = made;
						let ended = sent[0];
						if (ending !== "applied") {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
							ended = runner.reconcile(scope, project, id);
							await asked;
						}
						const later = await leaveBehind(made, how, second, activity);
						expect(later).toMatchObject({
							idempotencyKey: "one-key",
							sentAt: (sentAt[0] ?? 0) + 1_000,
						});
						if (ending === "applied") first.resolve(APPLIED);
						else resolution.resolve("applied");
						expect(await ended).toMatchObject(
							ending === "applied"
								? { status: "applied", recordRetained: true }
								: { status: "unknown", code: "RESOLUTION_STALE" },
						);
						// The peer brings the later one back.
						await inner.update(id, () => serializeIntentRecord(later));
						await expectBlockedFrom(made, id, sentAt[0] as number);
					});
				}
			}

			test("a faulted attempt resolved as applied with nothing stored keeps its retry window for the record of a later one that was stored by a call that failed", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], { resolveOutcome });
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				await made.gone();
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				// The recovery fails too, so the resolver is asked about the fault.
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// The next recovery succeeds, and a peer removes that record before the submission stores its own.
				hook.after = () => {
					hook.before = async () => {
						await inner.update(id, () => null);
						hook.after = fail;
					};
				};
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const later = await recordOf(registry, id);
				expect(later).toMatchObject({
					idempotencyKey: "one-key",
					sentAt: (sentAt[0] ?? 0) + 1_000,
				});
				await inner.update(id, () => null);
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			for (const known of ["stored", "known only to the page"] as const) {
				test(`an attempt resolved as applied that was ${known} bounds no new one once a later unresolved one with its key is gone and another one was settled after that`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [third, last] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise, last.promise],
						{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
					);
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					const faulted = known !== "stored";
					if (faulted) {
						await made.gone();
						hook.before = fail;
					}
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: faulted ? "storage_fault" : "unknown" });
					if (faulted) hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					// Recovers the fault, if any.
					if (faulted)
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					await made.send();
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					await made.send();
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					if (faulted) await inner.update(id, () => peersNow(record, clock, "peer-key"));
					resolution.resolve("applied");
					expect(await resolving).toMatchObject(
						faulted
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "RESOLUTION_STALE" },
					);
					await expectOwnWindow(made, id, sentAt[0] as number, last);
				});
			}

			test("an attempt resolved as applied bounds no new one when a later one with its key was settled while a call was running that then failed with nothing stored", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [last] = timeouts();
				const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
				let begins = 0;
				const made = await through(
					(registry) => {
						const silent = untold(registry);
						return {
							...silent,
							begin: async (input) => {
								begins += 1;
								if (begins !== 3) return silent.begin(input);
								began.resolve(undefined);
								await answer.promise;
								return fail();
							},
						};
					},
					[first.promise, second.promise, last.promise],
					{ newKey: () => "one-key", extra: { resolveOutcome } },
				);
				const { runner, clock, inner } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => null);
				clock.now += 1_000;
				const later = runner.submit(scope, grant);
				await made.sent(2);
				const failing = runner.submit(scope, grant);
				await began.promise;
				// Deleted by a peer: while that call runs, the success leaves whatever it finds.
				await inner.update(id, () => null);
				second.resolve(APPLIED);
				expect(await later).toMatchObject({ status: "applied" });
				answer.resolve(undefined);
				expect(await failing.catch(() => "failed")).toBe("failed");
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				await expectOwnWindow(made, id, start, last);
			});

			test("an attempt resolved as applied bounds no new one when the store found the record of a later one with its key before that was settled, but tells of it only afterwards", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [last] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, last.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
				});
				const { runner, inner, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await made.send();
				const finding = holdNext(hook, "after");
				resolution.resolve("applied");
				await finding.reached;
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				finding.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				await expectOwnWindow(made, id, sentAt[0] as number, last);
			});

			test("a success bounds no new one when the store holds another key only once it is asked about a later refused attempt, which an earlier one had found before", async () => {
				const [zero, first] = timeouts();
				const [second, last] = timeouts();
				const answers = [zero, first, second, last].map(({ promise }) => promise);
				const made = await sentRepeatedly(2, answers, {
					retryCommands: loggedCommands().retryCommands,
				});
				const { registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await made.send();
				second.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				// Settled by the success, so it only looks for what it would bound.
				zero.reject(httpError(0, "TIMEOUT"));
				await sent[0];
				deletion.gate.resolve(undefined);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "peer-key" });
				await expectOwnWindow(made, id, sentAt[0] as number, last);
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				for (const asks of ["again", "about another key"] as const) {
					for (const answer of ["finds that record", "gives no answer"] as const) {
						test(`an attempt ${ending} holds its command again for its record, which was listed after another key had taken the command while the store was asked ${asks} and ${answer}`, async () => {
							const keys = ["one-key", "other-key"];
							const [first, second] = timeouts();
							const made = await sentRepeatedly(
								1,
								[first.promise, second.promise],
								{
									retryCommands: loggedCommands().retryCommands,
									resolveOutcome: () => "applied",
								},
								1_000,
								() => keys.shift() as string,
							);
							const { runner, registry, clock, inner, hook, sent, id } = made;
							const record = await recordOf(registry, id);
							const lists = async (text: string) => {
								await inner.update(id, () => text);
								expect(await runner.unresolved(scope, project)).toHaveLength(1);
							};
							if (ending !== "applied") {
								first.reject(httpError(0, "TIMEOUT"));
								expect(await sent[0]).toMatchObject({ status: "unknown" });
							}
							const deletion = holdNext(hook, "after");
							if (ending === "applied") first.resolve(APPLIED);
							const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
							await deletion.reached;
							await lists(peersNow(record, clock, asks === "again" ? "one-key" : "peer-key"));
							if (asks !== "again") await inner.update(id, () => peersNow(record, clock));
							const looking = holdRead(hook, "found");
							deletion.gate.resolve(undefined);
							await looking.reached;
							await made.send();
							second.resolve(APPLIED);
							expect(await sent[1]).toMatchObject({ status: "applied" });
							clock.now += 1_000;
							await lists(peersNow(record, clock));
							if (answer === "finds that record") looking.gate.resolve(undefined);
							else looking.gate.reject(new Error("store down"));
							expect(await ended).toMatchObject({ status: "applied", recordRetained: true });
							await expectRetried(made, id, "one-key");
						});
					}
				}

				test(`an attempt ${ending} holds its command again for its record, which was listed after another key had taken the command while the store tells late of an earlier one`, async () => {
					const keys = ["one-key", "other-key"];
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					let ended = sent[0];
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						ended = runner.reconcile(scope, project, id);
						await asked;
					}
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock));
					const finding = holdNext(hook, "after");
					if (ending === "applied") first.resolve(APPLIED);
					else resolution.resolve("applied");
					await finding.reached;
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					await inner.update(id, () => peersNow(record, clock));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					finding.gate.resolve(undefined);
					expect(await ended).toMatchObject(
						ending === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "RESOLUTION_STALE" },
					);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const asks of ["again", "about another key"] as const) {
				test(`a success that was asked ${asks} and is told late of a record with its key holds no command for it when another key was settled since`, async () => {
					const keys = ["one-key", "other-key"];
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands: loggedCommands().retryCommands },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					const peers = peersNow(record, clock);
					await inner.update(id, () =>
						asks === "again" ? peers : peersNow(record, clock, "peer-key"),
					);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => peers);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					looking.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await expectNoCommand({ runner, client, inner }, [id, peers]);
				});
			}

			for (const resolved of ["applied", "not_applied"] as const) {
				for (const store of ["fails", "tells of that record"] as const) {
					test(`an attempt resolved as ${resolved} whose command another key took from the page before the resolver answered holds it again for a record that a peer brought back with its key, when the store ${store}`, async () => {
						const keys = ["one-key", "other-key"];
						const { asked, resolution, resolveOutcome } = heldResolver();
						const [first, second] = timeouts();
						const made = await sentRepeatedly(
							1,
							[first.promise, second.promise],
							{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
							1_000,
							() => keys.shift() as string,
						);
						const { runner, registry, clock, inner, hook, sent, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const record = await recordOf(registry, id);
						const resolving = runner.reconcile(scope, project, id);
						await asked;
						await made.send();
						second.resolve(APPLIED);
						expect(await sent[1]).toMatchObject({ status: "applied" });
						clock.now += 1_000;
						await inner.update(id, () => peersNow(record, clock));
						if (store === "fails") hook.before = fail;
						resolution.resolve(resolved);
						expect(await resolving).toMatchObject(
							store !== "fails"
								? { status: "unknown", code: "RESOLUTION_STALE" }
								: resolved === "applied"
									? { status: "applied", recordRetained: true }
									: { status: "unknown", code: "UNRESOLVED" },
						);
						await expectRetried(made, id, "one-key");
					});
				}
			}

			for (const then of ["another key", "nothing"] as const) {
				test(`a success that was told of a record with its key holds no command for it when the store has ${then} once it is asked about a later refused attempt`, async () => {
					const keys = ["one-key", "one-key", "other-key"];
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(
						2,
						[first.promise, second.promise, third.promise],
						{ retryCommands: loggedCommands().retryCommands },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, id } = made;
					const later = (await inner.read(id)) as string;
					const record = await recordOf(registry, id);
					// Leaves the page with the command for no key.
					await made.send();
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					await inner.update(id, () => later);
					const settling = holdNext(hook, "after");
					hook.readBack = true;
					first.resolve(APPLIED);
					await settling.reached;
					second.resolve(refusal);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					hook.read = async () => {
						// Heard of while the store is read, so that nothing stored then proves nothing.
						if (then === "nothing") await runner.unresolved(scope, project);
						await inner.update(id, () =>
							then === "nothing" ? null : peersNow(record, clock, "peer-key"),
						);
					};
					settling.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					expect(hook.read).toBeUndefined();
					await expectNoCommand({ runner, client, inner }, [id, peers]);
				});
			}

			for (const later of ["one-key", "later-key"]) {
				test(`a release that finds nothing leaves the command to a submission with ${later === "one-key" ? "its key" : "another key"} that was admitted during the acknowledgment and is being preserved`, async () => {
					const keys = ["one-key", later, "other-key"];
					const { calls, retryCommands } = loggedCommands();
					const [asked, acknowledged] = [deferred<undefined>(), deferred<boolean>()];
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise],
						{
							retryCommands,
							acknowledgeDuplicateRisk: () => {
								asked.resolve(undefined);
								return acknowledged.promise;
							},
						},
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					await abandonedByPeer(registry, id);
					const released = runner.release(scope, project, id);
					await asked.promise;
					await made.send();
					// The page holds the command for the third key alone, and for none once that is settled.
					await made.send();
					expect(client.sent.map(keyOf)).toEqual(["one-key", later, "other-key"]);
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					const restoring = holdNext(hook, "before");
					second.reject(httpError(0, "TIMEOUT"));
					await restoring.reached;
					acknowledged.resolve(true);
					expect(await released).toMatchObject({ reason: "ACKNOWLEDGEMENT_REQUIRED" });
					restoring.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({
						idempotencyKey: later,
						status: "unknown",
					});
					expect(calls.filter((call) => call === "save")).toHaveLength(3);
					await expectRetried(made, id, later);
				});
			}

			for (const sibling of [false, true]) {
				test(`two releases that overlap, and both find the same record abandoned again after a listing found ${sibling ? "another key" : "that"}, each ask the store once and forget the command in the page`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const abandoned = (await inner.read(id)) as string;
					const release = async () => {
						const deletion = holdNext(hook, "after");
						const released = runner.release(scope, project, id);
						await deletion.reached;
						expect(await inner.entries()).toEqual([]);
						return { deletion, released };
					};
					const one = await release();
					await inner.update(id, () => abandoned);
					const other = await release();
					if (sibling) {
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
					}
					await inner.update(id, () => abandoned);
					if (!sibling) expect(await runner.unresolved(scope, project)).toHaveLength(1);
					let asked = 0;
					const get = registry.get.bind(registry);
					const getting = spyOn(registry, "get").mockImplementation(async (...input) => {
						asked += 1;
						// Ends releases that would make each other ask forever.
						if (asked > 20) throw new Error("asked too often");
						return get(...input);
					});
					one.deletion.gate.resolve(undefined);
					other.deletion.gate.resolve(undefined);
					for (const { released } of [one, other])
						expect(await released).toMatchObject({ status: "released" });
					getting.mockRestore();
					expect(asked).toBe(2);
					expect(calls).toEqual(["save"]);
					expect(await inner.read(id)).toBe(abandoned);
					await expectNoCommand(made, [id, peersNow(record, clock)]);
				});
			}

			for (const heard of ["a record that can be retried", "no answer"] as const) {
				test(`a release that finds its record abandoned again asks the store once more when an overlapping one got ${heard} meanwhile`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						acknowledgeDuplicateRisk: () => true,
					});
					const { runner, registry, clock, inner, hook, sent, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					await abandonedByPeer(registry, id);
					const abandoned = (await inner.read(id)) as string;
					const release = async () => {
						const deletion = holdNext(hook, "after");
						const released = runner.release(scope, project, id);
						await deletion.reached;
						return { deletion, released };
					};
					const one = await release();
					await inner.update(id, () => abandoned);
					const other = await release();
					await inner.update(id, () => abandoned);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					const looking = holdRead(hook, "found");
					one.deletion.gate.resolve(undefined);
					await looking.reached;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					if (heard === "no answer") hook.read = fail;
					other.deletion.gate.resolve(undefined);
					expect(await other.released).toMatchObject({ status: "released" });
					expect(hook.read).toBeUndefined();
					let again = 0;
					hook.read = () => {
						again += 1;
					};
					looking.gate.resolve(undefined);
					expect(await one.released).toMatchObject({ status: "released" });
					expect(again).toBe(1);
					expect(calls).toEqual(["save"]);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const [ending, noted, found] of [
				["applied", "another key", "nothing"],
				["applied", "another key", "another key"],
				["released", "its own key", "nothing"],
				["released", "its own key", "another key"],
				["released", "its own key", "its own record, abandoned"],
				["released", "another key", "nothing"],
				["released", "another key", "its own record, abandoned"],
			] as const) {
				test(`an attempt ${ending} only after a listing found ${noted} leaves the command to a later one that repeated its key before the store was asked again and held ${found}`, async () => {
					const keys = ["one-key", "one-key", "other-key"];
					const { retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise],
						{ retryCommands, acknowledgeDuplicateRisk: () => true },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					let ended = sent[0] as Promise<SharingMutationOutcome>;
					let deletion: ReturnType<typeof holdNext> | undefined;
					if (ending === "released") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await ended).toMatchObject({ status: "unknown" });
						await abandonedByPeer(registry, id);
						deletion = holdNext(hook, "after");
						ended = runner.release(scope, project, id);
						await deletion.reached;
					}
					await made.send();
					// The page holds the command for the third key alone, and for none once that is settled.
					await made.send();
					expect(client.sent.map(keyOf)).toEqual(["one-key", "one-key", "other-key"]);
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					if (deletion === undefined) {
						deletion = holdNext(hook, "after");
						first.resolve(APPLIED);
						await deletion.reached;
					}
					const others = peersNow(record, clock, "peer-key");
					await inner.update(id, () =>
						noted === "another key" ? others : peersNow(record, clock),
					);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => {
						if (found === "nothing") return null;
						if (found === "another key") return others;
						return serializeIntentRecord({ ...record, status: "abandoned" });
					});
					// The later one starts to be preserved before the store is asked again.
					const restoring = holdNext(hook, "before");
					second.reject(httpError(0, "TIMEOUT"));
					await restoring.reached;
					deletion.gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: ending });
					await inner.update(id, () => null);
					restoring.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					expect(await registry.get(id)).toMatchObject({
						idempotencyKey: "one-key",
						status: "unknown",
					});
					await expectBlockedFrom(made, id, sentAt[ending === "applied" ? 0 : 1] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const answer of ["applied", "not_applied"] as const) {
				test(`an attempt that the store fails to settle as "${answer}" keeps the command for its record, listed before the resolver answered, when the page held it only for an unsent replacement`, async () => {
					const made = await replacedWhileAsked(true);
					const { runner, clock, inner, hook, id, record } = made;
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					hook.before = fail;
					made.resolution.resolve(answer);
					expect(await made.resolving).toMatchObject({
						status: answer,
						...(answer === "applied" ? { recordRetained: true } : {}),
					});
					expect(hook.before).toBeUndefined();
					// The replacement is still to be undone, which forgets its key.
					expect(await runner.abandon(scope, project, "no intent")).toMatchObject({
						reason: "NOT_FOUND",
					});
					expect(await inner.read(id)).toBe(peers);
					if (answer === "applied") await expectBlockedFrom(made, id, made.start);
					await expectRetried(made, id, "one-key");
				});

				test(`an attempt resolved as "${answer}" whose replacement, never saved, was forgotten holds its command again for a record that nothing here found, when the store gives no answer`, async () => {
					const made = await undoneWhileResolved(answer, false);
					const { runner, clock, inner, hook, id, record, undo } = made;
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					await inner.update(id, () => null);
					const looking = holdRead(hook, "found");
					undo.gate.resolve(undefined);
					await looking.reached;
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					looking.gate.reject(new Error("store down"));
					const resolved = await made.resolving;
					expect(resolved).toMatchObject({ status: answer });
					expect(resolved).not.toHaveProperty("recordRetained");
					expect(made.calls).toEqual(made.before);
					expect(await inner.read(id)).toBe(peers);
					if (answer === "applied") await expectBlockedFrom(made, id, made.start);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const ending of ["applied", "resolved as applied", "resolved as not_applied"] as const) {
				test(`an attempt ${ending} that gets no answer about another key counts its own record when a listing finds that up to the step in which it decides`, async () => {
					const outcomes: string[] = [];
					// The listing is answered ever later: before, between and after the steps of the attempt.
					for (let steps = 0; steps < 24; steps += 1) {
						const { calls, retryCommands } = loggedCommands();
						const [first] = timeouts();
						let [ended, noted] = [false, "before"];
						const made = await sentRepeatedly(1, [first.promise], {
							retryCommands,
							resolveOutcome: () => (ending === "resolved as applied" ? "applied" : "not_applied"),
							onChanged: () => {
								ended = true;
							},
						});
						const { runner, registry, clock, inner, hook, sent, id } = made;
						const record = await recordOf(registry, id);
						if (ending !== "applied") {
							first.reject(httpError(0, "TIMEOUT"));
							expect(await sent[0]).toMatchObject({ status: "unknown" });
						}
						const deletion = holdNext(hook, "after");
						if (ending === "applied") first.resolve(APPLIED);
						const outcome = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
						await deletion.reached;
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						const looking = holdRead(hook, "found");
						deletion.gate.resolve(undefined);
						await looking.reached;
						const peers = peersNow(record, clock);
						await inner.update(id, () => peers);
						// Tells when the runner goes through what was listed, which is when it notes that.
						const list = registry.list.bind(registry);
						const listing = spyOn(registry, "list").mockImplementation(async (...input) => {
							const listed = [...(await list(...input))];
							return Object.assign(listed, {
								[Symbol.iterator]: () => {
									if (ended) noted = "after";
									return Array.prototype[Symbol.iterator].call(listed);
								},
							});
						});
						const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
						hook.listed = () => {
							reached.resolve(undefined);
							return gate.promise;
						};
						ended = false;
						const listed = runner.unresolved(scope, project);
						await reached.promise;
						looking.gate.reject(new Error("store down"));
						for (let step = 0; step < steps; step += 1) await Promise.resolve();
						gate.resolve(undefined);
						expect(await listed).toHaveLength(1);
						const told = (await outcome) as SharingMutationOutcome;
						listing.mockRestore();
						expect(calls).toEqual(["save"]);
						const kept =
							ending === "resolved as not_applied"
								? told.status === "unknown"
								: "recordRetained" in told;
						outcomes.push(`${noted} it ended, ${kept ? "kept" : "not kept"}`);
						// Either way, a retry of that record has the command.
						await expectRetried(made, id, "one-key");
					}
					expect(outcomes).toContain("before it ended, kept");
					expect(outcomes).toContain("after it ended, not kept");
					expect(outcomes).not.toContain("after it ended, kept");
					// One step lies between the decision and the hook that tells of the end.
					const late = outcomes.filter((outcome) => outcome === "before it ended, not kept");
					expect(late.length).toBeLessThanOrEqual(1);
				});

				test(`an attempt ${ending} whose own key was listed, and is gone when the store is asked once more, counts only another key found after that when the store then gives no answer`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						retryCommands,
						resolveOutcome: () => (ending === "resolved as applied" ? "applied" : "not_applied"),
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const deletion = holdNext(hook, "after");
					if (ending === "applied") first.resolve(APPLIED);
					const ended = ending === "applied" ? sent[0] : runner.reconcile(scope, project, id);
					await deletion.reached;
					const others = peersNow(record, clock, "peer-key");
					clock.now += 1_000;
					const peers = peersNow(record, clock);
					const lists = async (text: string) => {
						await inner.update(id, () => text);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
					};
					await lists(others);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					await lists(peers);
					await inner.update(id, () => null);
					const again = holdRead(hook, "found");
					looking.gate.resolve(undefined);
					await again.reached;
					await lists(others);
					// Nobody here hears of this one.
					await inner.update(id, () => peers);
					hook.read = fail;
					again.gate.resolve(undefined);
					const outcome = await ended;
					expect(hook.read).toBeUndefined();
					expect(outcome).toMatchObject({
						status: ending === "resolved as not_applied" ? "not_applied" : "applied",
					});
					expect(outcome).not.toHaveProperty("recordRetained");
					expect(calls).toEqual(["save"]);
					if (ending !== "resolved as not_applied")
						await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			for (const resolution of ["applied", "not_applied"] as const) {
				test(`an attempt resolved as "${resolution}" holds its command again for a listed record when another submission took that from the page while the store was asked`, async () => {
					const keys = ["one-key", "other-key"];
					const { calls, retryCommands } = loggedCommands();
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{ retryCommands, resolveOutcome: () => resolution },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					const resolving = runner.reconcile(scope, project, id);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					await made.send();
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied" });
					// The page holds the command for no key any more.
					expect(calls).toEqual(["save", "save", "delete"]);
					const peers = peersNow(record, clock);
					await inner.update(id, () => peers);
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					deletion.gate.resolve(undefined);
					expect(await resolving).toMatchObject(
						resolution === "applied"
							? { status: "applied", recordRetained: true }
							: { status: "unknown", code: "UNRESOLVED" },
					);
					expect(await inner.read(id)).toBe(peers);
					if (resolution === "applied") await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a success keeps the saved command for an earlier attempt that comes to rely on a peer's record only while the store is asked again", async () => {
				const { calls, retryCommands } = sharedCommands();
				const saves: { gate?: Promise<undefined> } = {};
				const keys = ["earlier-key", "applied-key", "unsent-key"];
				const [first, second] = timeouts();
				const made = await through(asGiven, [first.promise, second.promise], {
					newKey: () => keys.shift() as string,
					extra: {
						retryCommands: {
							...retryCommands,
							save: async (...input) => {
								await retryCommands?.save?.(...input);
								await saves.gate;
							},
						},
					},
				});
				const { runner, registry, clock, inner, hook, epoch } = made;
				const earlier = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				await inner.update(id, () => null);
				const applied = runner.submit(scope, grant);
				await made.sent(2);
				await inner.update(id, () => null);
				// Admitted before the success asks the store, so that the page does not hold the command for it later.
				const saving = deferred<undefined>();
				saves.gate = saving.promise;
				const replaced = runner.submit(scope, grant);
				await until(() => calls.length === 3);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await earlier).toMatchObject({ status: "unknown" });
				const replacement = await recordOf(registry, id);
				expect(replacement).toMatchObject({ idempotencyKey: "unsent-key" });
				await inner.update(id, () => null);
				const settlement = holdNext(hook, "after");
				second.resolve(APPLIED);
				await settlement.reached;
				await inner.update(id, () => peersNow(record, clock, "peer-key"));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await inner.update(id, () => null);
				const looking = holdRead(hook, "read");
				settlement.gate.resolve(undefined);
				await looking.reached;
				// A peer brings the replacement back, changed: the earlier one relies on that once it is not undone.
				await inner.update(id, () => serializeIntentRecord({ ...replacement, attempts: 2 }));
				epoch.now += 1;
				saving.resolve(undefined);
				expect(await replaced).toMatchObject({ reason: "SCOPE_CHANGED" });
				await inner.update(id, () => null);
				let again = 0;
				hook.read = () => {
					again += 1;
				};
				looking.gate.resolve(undefined);
				expect(await applied).toMatchObject({ status: "applied" });
				expect(again).toBe(1);
				expect(calls).toEqual(["save", "save", "save"]);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				await expectRetried(made, id, "earlier-key");
			});

			/** The first attempt, which timed out, is resolved: the resolver is asked, and has not answered yet. */
			async function askedAbout(
				answers: Promise<WireMutationResult>[],
				{ newKey, ...extra }: Setup["extra"] & { newKey?: () => string } = {},
			) {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, ...answers],
					{ retryCommands: loggedCommands().retryCommands, ...extra, resolveOutcome },
					1_000,
					newKey,
				);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await made.sent[0]).toMatchObject({ status: "unknown" });
				const resolving = made.runner.reconcile(scope, project, made.id);
				await asked;
				return { ...made, resolving, resolution };
			}

			for (const order of ["in order", "in reverse order"] as const) {
				test(`two later successes that settle ${order} and find another key in the place of their record leave an earlier attempt, resolved only after them, its retry window for that record`, async () => {
					const [second, third] = timeouts();
					const made = await askedAbout([second.promise, third.promise]);
					const { registry, clock, inner, sent, sentAt, id, resolving, resolution } = made;
					await made.send();
					const later = await recordOf(registry, id);
					await made.send();
					await inner.update(id, () => peersNow(later, clock, "peer-key"));
					// In reverse order, the latest one leaves what it has to forget to the one that still runs.
					const ends = [
						[second, sent[1]],
						[third, sent[2]],
					] as const;
					for (const [answer, outcome] of order === "in order" ? ends : [ends[1], ends[0]]) {
						answer.resolve(APPLIED);
						expect(await outcome).toMatchObject({ status: "applied", recordRetained: true });
					}
					resolution.resolve("applied");
					expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
					await inner.update(id, () => serializeIntentRecord(later));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			test("a later success that finds another key while a registry without the hook has not answered leaves an earlier attempt, resolved only after that, its retry window", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
				let begins = 0;
				const made = await through(
					(registry) => {
						const silent = untold(registry);
						return {
							...silent,
							begin: async (input) => {
								begins += 1;
								if (begins === 3) {
									began.resolve(undefined);
									await answer.promise;
								}
								return silent.begin(input);
							},
						};
					},
					[first.promise, second.promise],
					{ newKey: () => "one-key", extra: { resolveOutcome } },
				);
				const { runner, registry, clock, inner } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => null);
				clock.now += 1_000;
				const success = runner.submit(scope, grant);
				await made.sent(2);
				const later = await recordOf(registry, id);
				await inner.update(id, () => peersNow(later, clock, "peer-key"));
				const waiting = runner.submit(scope, grant);
				await began.promise;
				second.resolve(APPLIED);
				expect(await success).toMatchObject({ status: "applied", recordRetained: true });
				// It admits nothing: what waited for it is forgotten now.
				answer.resolve(undefined);
				expect(await waiting).toMatchObject({ status: "blocked" });
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, start);
			});

			for (const how of [...leftBehind, "timed out, before a peer removed its record"] as const) {
				if (how === "was stored by a call that failed") continue;
				test(`a faulted attempt resolved as applied with nothing stored keeps its retry window for the record of a later one that ${how}`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const activity = { active: true };
					const [first, second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise], {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome,
						isActive: () => activity.active,
					});
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					await made.gone();
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					// Recovers the fault, which the resolver was asked about.
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					let later: IntentRecord;
					if (how === "timed out, before a peer removed its record") {
						await made.send();
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						later = await recordOf(registry, id);
					} else later = await leaveBehind(made, how, second, activity);
					expect(later.idempotencyKey).toBe("one-key");
					expect(later.sentAt).toBeGreaterThan(sentAt[0] as number);
					await inner.update(id, () => null);
					resolution.resolve("applied");
					expect(await resolving).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
					await inner.update(id, () => serializeIntentRecord(later));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			// The 65 are more than the runner tells apart for one key (`MAX_UNCLEARED_ORDERS`).
			for (const [count, after, answer, status] of [
				[1, "the last one with their key was refused", refusal, "not_applied"],
				[65, "65 more with their key were settled", APPLIED, "applied"],
			] as const) {
				test(`a faulted attempt resolved as applied with nothing stored keeps its retry window for the record of a later one that could not be settled, also when ${after}`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const others = Array.from({ length: count }, () => deferred<WireMutationResult>());
					const answers = [first, second, ...others].map(({ promise }) => promise);
					const made = await sentRepeatedly(1, answers, {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome,
					});
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					await made.gone();
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					// Recovers the fault, which the resolver was asked about.
					expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
					await made.send();
					const later = await recordOf(registry, id);
					for (const _ of others) await made.send();
					// The latest first, which deletes its own record. The others find nothing stored.
					for (const [index, other] of [...others.entries()].reverse()) {
						other.resolve(answer);
						expect(await sent[index + 2]).toMatchObject({ status });
						expect(await inner.entries()).toEqual([]);
					}
					await inner.update(id, () => serializeIntentRecord(later));
					hook.before = fail;
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					await inner.update(id, () => null);
					resolution.resolve("applied");
					expect(await resolving).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
					await inner.update(id, () => serializeIntentRecord(later));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			test("a release that is confirmed late does not end the retry window of a faulted attempt made since for the record of one after that, which could not be settled", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [third] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome,
					acknowledgeDuplicateRisk: () => true,
				});
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				await abandonedByPeer(registry, id);
				const confirmation = holdNext(hook, "after");
				const releasing = runner.release(scope, project, id);
				await confirmation.reached;
				await made.send();
				await made.gone();
				hook.before = fail;
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "storage_fault" });
				hook.before = fail;
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				// Recovers the fault, which the resolver was asked about.
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				await made.send();
				const later = await recordOf(registry, id);
				hook.before = fail;
				third.resolve(APPLIED);
				expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
				confirmation.gate.resolve(undefined);
				expect(await releasing).toMatchObject({ status: "released" });
				await inner.update(id, () => null);
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, sentAt[1] as number);
			});

			test("an attempt that times out while nothing is stored keeps its retry window for the record of a later one that could not be settled", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(2, [first.promise, second.promise]);
				const { registry, inner, hook, sent, sentAt, id } = made;
				const later = await recordOf(registry, id);
				hook.before = fail;
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () => null);
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			/** A submission is stopped before it is sent, once `then` was done with its record. */
			async function stoppedAfter(
				{ runner, hook }: Pick<Awaited<ReturnType<typeof sentRepeatedly>>, "runner" | "hook">,
				activity: { active: boolean },
				then: () => Promise<unknown>,
			) {
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				await then();
				activity.active = false;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				activity.active = true;
			}

			test("a submission that is stopped before it is sent, and whose record another key replaced, leaves the retry window of an applied attempt with its key", async () => {
				const activity = { active: true };
				const [first] = timeouts();
				const made = await sentRepeatedly(1, [first.promise], { isActive: () => activity.active });
				const { registry, clock, inner, hook, sent, sentAt, id } = made;
				const record = await recordOf(registry, id);
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				await made.gone();
				await stoppedAfter(made, activity, () =>
					inner.update(id, () => peersNow(record, clock, "peer-key")),
				);
				await inner.update(id, () => peersNow(record, clock));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			test("a submission that is stopped before it is sent, and whose record another key replaced, leaves an earlier attempt, resolved only after that, its retry window for the record of one in between", async () => {
				const activity = { active: true };
				const [second] = timeouts();
				const made = await askedAbout([second.promise], { isActive: () => activity.active });
				const { registry, clock, inner, sentAt, id, resolving, resolution } = made;
				const later = await leaveBehind(
					made,
					"timed out once another key had taken the place of its record",
					second,
					activity,
				);
				await made.gone();
				await stoppedAfter(made, activity, async () =>
					inner.update(id, () => peersNow(later, clock, "peer-key")),
				);
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				expect(await registry.get(id)).toMatchObject({ idempotencyKey: "peer-key" });
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			for (const then of ["replaced", "removed"] as const) {
				test(`a retry that is stopped before it is sent, and whose claimed record a peer ${then}, leaves the retry window of an applied attempt with its key`, async () => {
					const activity = { active: true };
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						isActive: () => activity.active,
					});
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					clock.now += 1_000;
					await inner.update(id, () => peersNow({ ...record, status: "unknown" }, clock));
					const claim = holdNext(hook, "after");
					const retrying = runner.retry(scope, project, id, { command: grant });
					await claim.reached;
					await inner.update(id, () =>
						then === "removed" ? null : peersNow(record, clock, "peer-key"),
					);
					activity.active = false;
					claim.gate.resolve(undefined);
					expect(await retrying).toMatchObject({ reason: "SCOPE_CHANGED" });
					activity.active = true;
					expect(client.sent).toHaveLength(1);
					await inner.update(id, () => peersNow(record, clock));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			/**
			 * The first attempt was applied, and its saved command is being deleted. `begin` stands in for the call of
			 * a registry without the hook that the second submission makes, and is given what the first one stored.
			 */
			async function whileDeleting(
				begin: (
					made: Awaited<ReturnType<typeof through>>,
					record: IntentRecord,
				) => Promise<Awaited<ReturnType<IntentRegistry["begin"]>>>,
				wrap: (registry: IntentRegistry) => IntentRegistry = untold,
			) {
				const held = firstDeleteHeld();
				const [first] = timeouts();
				let begins = 0;
				let record: IntentRecord | undefined;
				const made = await through(
					(registry) => {
						const wrapped = wrap(registry);
						return {
							...wrapped,
							begin: async (input) => {
								begins += 1;
								if (begins !== 2 || record === undefined) return wrapped.begin(input);
								return begin(made, record);
							},
						};
					},
					[first.promise],
					{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
				);
				const { runner, clock, registry } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [storedId] = await made.stored();
				record = await recordOf(registry, storedId);
				first.resolve(APPLIED);
				await held.reached;
				clock.now += 1_000;
				return { ...made, attempt, start, storedId, gate: held.gate };
			}
			const looseUnknown = (record: IntentRecord, clock: { now: number }) =>
				peersNow({ ...record, status: "unknown" }, clock);

			for (const [name, interrupt] of [
				[
					"a peer claims that first",
					(made, pending) => {
						made.hook.before = () => pending();
					},
				],
				[
					"the store fails",
					(made) => {
						made.hook.before = fail;
					},
				],
				[
					"a peer claims that before the store reads it back",
					(made, pending) => {
						made.hook.readBack = true;
						made.hook.after = () => pending();
					},
				],
			] as [
				string,
				(made: Awaited<ReturnType<typeof through>>, pending: () => Promise<void>) => void,
			][]) {
				test(`a success gives its retry window to a record that a call which threw had stored, once its saved command is deleted, when that call could not because ${name}`, async () => {
					let interrupted = false;
					const made = await whileDeleting(async (current, record) => {
						const { inner, clock } = current;
						await inner.update(record.intentId, () => looseUnknown(record, clock));
						interrupt(current, async () => {
							interrupted = true;
							await inner.update(record.intentId, () =>
								peersNow({ ...record, status: "pending", attempts: 2 }, clock),
							);
						});
						return fail();
					});
					const { runner, registry, clock, inner, hook, storedId: id, start } = made;
					const { now: later } = clock;
					await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
					expect(hook.before).toBeUndefined();
					expect(hook.after).toBeUndefined();
					expect(interrupted).toBe(name !== "the store fails");
					delete hook.readBack;
					// That claim times out in the other tab, which does not know the window.
					const left = await recordOf(registry, id);
					expect(left.sentAt).toBe(later);
					await inner.update(id, () => serializeIntentRecord({ ...left, status: "unknown" }));
					made.gate.resolve(undefined);
					expect(await made.attempt).toMatchObject({ status: "applied" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});
			}

			test("a submission that finds a record without the retry window of an applied attempt gives it that window, also when the runner was inactive meanwhile, and then holds no command for it", async () => {
				const made = await whileDeleting(async ({ inner, registry, clock, epoch }, record) => {
					await inner.update(record.intentId, () => looseUnknown(record, clock));
					epoch.now += 1;
					const found = await recordOf(registry, record.intentId);
					return { admitted: false, record: found } as Awaited<ReturnType<IntentRegistry["begin"]>>;
				});
				const { runner, registry, client, storedId: id, start } = made;
				expect(await runner.submit(scope, grant)).toEqual({
					status: "blocked",
					reason: "SCOPE_CHANGED",
				});
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
				made.gate.resolve(undefined);
				await made.attempt;
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
				expect(client.sent).toHaveLength(1);
				await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
			});

			for (const known of [
				"after an earlier call has answered",
				"after a reload, once an attempt was resolved",
				"without Web Crypto",
			] as const) {
				test(`a call that throws after it has stored a record under an id of the registry's own gives that the retry window of an applied attempt, ${known}`, async () => {
					const held = firstDeleteHeld();
					const [first] = timeouts();
					const { inner, store } = slowStore();
					const reloads = known === "after a reload, once an attempt was resolved";
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise],
					});
					const { client, clock, registry } = made;
					const own = withOwnIds(registry);
					let throwing: IntentRecord | undefined;
					const custom: IntentRegistry = {
						...own,
						begin: async (input) => {
							if (throwing === undefined) return own.begin(input);
							const { intentId } = throwing;
							const loose = looseUnknown(throwing, clock);
							await inner.update(intentId, () => loose);
							return fail();
						},
					};
					const start = (extra: Setup["extra"] = {}) =>
						createSharingMutationRunner({
							client,
							registry: custom,
							now: () => clock.now,
							resolveOutcome: () => "applied",
							...extra,
						});
					const { now: startedAt } = clock;
					const { retryCommands } = held;
					let runner = start(reloads ? {} : { retryCommands });
					const attempt = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[storedId]] = (await inner.entries()) as [[string, string]];
					const record = await recordOf(registry, storedId);
					const id = renamed(storedId);
					let ended: Promise<SharingMutationOutcome> = attempt;
					if (reloads) {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await attempt).toMatchObject({ status: "unknown", intentId: id });
						runner = start({ retryCommands });
						ended = runner.reconcile(scope, project, id);
					} else first.resolve(APPLIED);
					await held.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					throwing = record;
					const submit = () =>
						expect(runner.submit(scope, grant)).rejects.toThrow(
							"store down",
						) as unknown as Promise<void>;
					if (known === "without Web Crypto") await withoutGlobal("crypto", submit);
					else await submit();
					// By that call itself: nothing else has asked the store yet.
					expect(await registry.get(storedId)).toMatchObject({
						status: "unknown",
						sentAt: startedAt,
						createdAt: startedAt + 1_000,
					});
					held.gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: "applied" });
					const tab = createSharingMutationRunner({
						client,
						registry: own,
						now: () => clock.now,
					});
					await expectBlockedFrom({ client, clock, runner: tab }, id, startedAt);
				});
			}

			/** The kit's registry behind one that passes the hook on, but ignores the record that the hook returns. */
			const ignoringWindow = (registry: IntentRegistry): IntentRegistry => ({
				...registry,
				begin: (input) => {
					const [symbol] = Object.getOwnPropertySymbols(input);
					if (symbol === undefined) throw new Error("no hook");
					const told = (input as unknown as Record<symbol, AdmissionHook>)[symbol];
					return registry.begin(
						withAdmissionHook(input, (...run) => {
							told?.(...run);
							return undefined;
						}),
					);
				},
			});

			test("a record that took the retry window of an earlier attempt keeps its own creation and attempts, so that a tab which read the earlier one does not abandon it, also after another tab retried it", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise, Promise.resolve(ALREADY)],
					{
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome: () => "applied",
					},
				);
				const { runner, client, registry, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const abandoning = holdNext(hook, "before");
				const abandoned = freshRunner(made).abandon(scope, project, id);
				await abandoning.reached;
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				await made.send();
				// Another tab retries it, which times out there.
				const timesOut = { ...client, execute: () => Promise.reject(httpError(0, "TIMEOUT")) };
				const tab = freshRunner({ ...made, client: timesOut });
				expect(await tab.retry(scope, project, id, { command: grant })).toMatchObject({
					status: "unknown",
				});
				const later = {
					status: "unknown",
					sentAt: sentAt[0],
					createdAt: sentAt[1],
					attempts: 2,
				};
				expect(await registry.get(id)).toMatchObject(later);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				expect(await registry.get(id)).toMatchObject(later);
				abandoning.gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ reason: "NOT_FOUND" });
				expect(await registry.get(id)).toMatchObject(later);
				deletion.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied" });
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied" });
			});

			test("a record that is given the retry window of an earlier attempt only once it is unknown is still that of its own attempt, which settles it, and not of the earlier one", async () => {
				const held = firstDeleteHeld();
				const [first, second] = timeouts();
				const made = await through(ignoringWindow, [first.promise, second.promise], {
					newKey: () => "one-key",
					extra: { retryCommands: held.retryCommands },
				});
				const { runner, client, registry, clock, inner, hook } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				await registry.transition(id, "one-key", (current) => ({ ...current, status: "unknown" }));
				const abandoning = holdNext(hook, "before");
				const abandoned = freshRunner(made).abandon(scope, project, id);
				await abandoning.reached;
				first.resolve(APPLIED);
				await held.reached;
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				const later = runner.submit(scope, grant);
				await made.sent(2);
				expect(await registry.get(id)).toMatchObject({ status: "pending", sentAt: start + 1_000 });
				const timesOut = { ...client, execute: () => Promise.reject(httpError(0, "TIMEOUT")) };
				const tab = freshRunner({ ...made, client: timesOut });
				expect(await tab.retry(scope, project, id, { command: grant })).toMatchObject({
					status: "unknown",
				});
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start + 1_000 });
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
				const bounded = { sentAt: start, createdAt: start + 1_000, attempts: 2, status: "unknown" };
				expect(await registry.get(id)).toMatchObject(bounded);
				abandoning.gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ reason: "NOT_FOUND" });
				expect(await registry.get(id)).toMatchObject(bounded);
				second.resolve(APPLIED);
				const settled = await later;
				expect(settled).toMatchObject({ status: "applied" });
				expect(settled).not.toHaveProperty("recordRetained");
				expect(await inner.entries()).toEqual([]);
				held.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
			});

			for (const asks of ["again", "about another key"] as const) {
				for (const since of ["nothing", "a newer record with its key"] as const) {
					test(`an attempt resolved as applied that was asked ${asks} and is told late of a record with its key ${since === "nothing" ? "bounds no new one once a later one with that key was settled" : "keeps its retry window when a newer record was found after a later one was settled"}`, async () => {
						const [first, second] = timeouts();
						const [last] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise, last.promise], {
							retryCommands: loggedCommands().retryCommands,
							resolveOutcome: () => "applied",
						});
						const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						const record = await recordOf(registry, id);
						const deletion = holdNext(hook, "after");
						const resolving = runner.reconcile(scope, project, id);
						await deletion.reached;
						await inner.update(id, () =>
							peersNow(record, clock, asks === "again" ? "one-key" : "peer-key"),
						);
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => peersNow(record, clock));
						const looking = holdRead(hook, "found");
						deletion.gate.resolve(undefined);
						await looking.reached;
						await made.send();
						second.resolve(APPLIED);
						expect(await sent[1]).toMatchObject({ status: "applied" });
						expect(await inner.entries()).toEqual([]);
						if (since !== "nothing") {
							clock.now += 1_000;
							await inner.update(id, () => peersNow(record, clock));
							expect(await runner.unresolved(scope, project)).toHaveLength(1);
						}
						looking.gate.resolve(undefined);
						expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
						if (since === "nothing") await expectOwnWindow(made, id, sentAt[0] as number, last);
						else await expectBlockedFrom(made, id, sentAt[0] as number);
					});
				}
			}

			test("a success that the store fails to settle holds no command for its record when an earlier one is told late of that, after a third key was settled", async () => {
				const keys = ["one-key", "other-key", "third-key"];
				const [first, second] = timeouts();
				const [third] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise, third.promise],
					{ retryCommands: loggedCommands().retryCommands },
					1_000,
					() => keys.shift() as string,
				);
				const { runner, registry, clock, inner, hook, sent, id } = made;
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				first.resolve(APPLIED);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				await made.send();
				const other = await recordOf(registry, id);
				expect(other.idempotencyKey).toBe("other-key");
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				const settling = holdNext(hook, "before");
				second.resolve(APPLIED);
				await settling.reached;
				await made.send();
				third.resolve(APPLIED);
				expect(await sent[2]).toMatchObject({ status: "applied" });
				looking.gate.resolve(undefined);
				expect(await sent[0]).toMatchObject({ status: "applied" });
				settling.gate.reject(new Error("store down"));
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () => serializeIntentRecord({ ...other, status: "unknown" }));
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
			});

			test("a success that the store fails to settle holds no command for its record when the check for a call that threw is told late of that, after a third key was settled", async () => {
				const keys = ["one-key", "other-key", "third-key"];
				const held = firstDeleteHeld();
				const [first, second] = timeouts();
				const [third] = timeouts();
				let begins = 0;
				const made = await through(
					(registry) => {
						const silent = untold(registry);
						return {
							...silent,
							begin: async (input) => {
								begins += 1;
								return begins === 2 ? fail() : silent.begin(input);
							},
						};
					},
					[first.promise, second.promise, third.promise],
					{
						newKey: () => keys.shift() as string,
						extra: { retryCommands: held.retryCommands },
					},
				);
				const { runner, registry, inner, hook } = made;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				first.resolve(APPLIED);
				await held.reached;
				await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
				const success = runner.submit(scope, grant);
				await made.sent(2);
				const [id] = await made.stored();
				const other = await recordOf(registry, id);
				expect(other.idempotencyKey).toBe("other-key");
				const looking = holdRead(hook, "found");
				held.gate.resolve(undefined);
				await looking.reached;
				const settling = holdNext(hook, "before");
				second.resolve(APPLIED);
				await settling.reached;
				await inner.update(id, () => null);
				const last = runner.submit(scope, grant);
				await made.sent(3);
				third.resolve(APPLIED);
				expect(await last).toMatchObject({ status: "applied" });
				looking.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				settling.gate.reject(new Error("store down"));
				expect(await success).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () => serializeIntentRecord({ ...other, status: "unknown" }));
				expect(await runner.retry(scope, project, id)).toMatchObject({
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
			});

			for (const ending of ["applied", "resolved as applied"] as const) {
				test(`an attempt ${ending} that the store fails to settle holds no command for its record when a read that started before that tells late of it, after another key was settled`, async () => {
					const keys = ["one-key", "one-key", "other-key"];
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise, third.promise],
						{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, id } = made;
					const record = await recordOf(registry, id);
					const resolved = ending !== "applied";
					let ended = sent[1];
					if (resolved) {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						ended = runner.reconcile(scope, project, id);
						await asked;
						await made.send();
					}
					// The other attempt with the key asks the store again, because a listing found a record.
					const deletion = holdNext(hook, "after");
					(resolved ? second : first).resolve(APPLIED);
					await deletion.reached;
					if (resolved) await inner.update(id, () => peersNow(record, clock));
					else await made.send();
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					const looking = holdRead(hook, "found");
					deletion.gate.resolve(undefined);
					await looking.reached;
					const settling = holdNext(hook, "before");
					if (resolved) resolution.resolve("applied");
					else {
						second.resolve(APPLIED);
						ended = sent[1];
					}
					await settling.reached;
					await made.send();
					third.resolve(APPLIED);
					expect(await sent[2]).toMatchObject({ status: "applied" });
					looking.gate.resolve(undefined);
					expect(await sent[resolved ? 1 : 0]).toMatchObject({
						status: "applied",
						recordRetained: true,
					});
					settling.gate.reject(new Error("store down"));
					expect(await ended).toMatchObject({ status: "applied", recordRetained: true });
					clock.now += 1_000;
					const peers = peersNow({ ...record, status: "unknown" }, clock);
					await expectNoCommand({ runner, client, inner }, [id, peers]);
				});
			}

			for (const found of ["another key", "nothing"] as const) {
				test(`a refusal confirmed only after a later one with its key bounds no new one when the store has ${found} once it is asked about the later one${found === "nothing" ? ", while another key is admitted" : ""}`, async () => {
					let key = "one-key";
					const [first, second] = timeouts();
					const [third, last] = timeouts();
					const other = deferred<WireMutationResult>();
					const answers = [first, second, third].map(({ promise }) => promise);
					if (found === "nothing") answers.push(other.promise);
					const made = await sentRepeatedly(
						1,
						[...answers, last.promise],
						{ retryCommands: loggedCommands().retryCommands },
						1_000,
						() => key,
					);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					await made.send();
					const deletion = holdNext(hook, "after");
					second.resolve(refusal);
					await deletion.reached;
					await made.send();
					const settling = holdNext(hook, "before");
					first.resolve(APPLIED);
					await settling.reached;
					third.resolve(refusal);
					expect(await sent[2]).toMatchObject({ status: "not_applied" });
					// The success finds that, which may have been stored before or after the later refusal.
					await inner.update(id, () => peersNow(record, clock, "peer-key"));
					settling.gate.resolve(undefined);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					let admitted: Promise<SharingMutationOutcome> | undefined;
					if (found === "nothing")
						hook.read = () => {
							hook.read = async () => {
								await inner.update(id, () => null);
								hook.found = async () => {
									key = "other-key";
									admitted = runner.submit(scope, grant);
									await until(() => client.sent.length === 4);
									key = "one-key";
								};
							};
						};
					deletion.gate.resolve(undefined);
					expect(await sent[1]).toMatchObject({ status: "not_applied" });
					expect(hook.read).toBeUndefined();
					expect(hook.found).toBeUndefined();
					if (found === "nothing") {
						other.resolve(APPLIED);
						expect(await admitted).toMatchObject({ status: "applied" });
					}
					await expectOwnWindow(made, id, sentAt[0] as number, last);
				});
			}

			for (const gone of ["its own undo deleted", "a peer deleted first"] as const) {
				const deletes = (inner: IntentStore, id: string) => async () => {
					if (gone !== "its own undo deleted") await inner.update(id, () => null);
				};

				test(`a submission that is stopped before it is sent, and whose record ${gone}, leaves the retry window of an applied attempt with its key that could not be settled`, async () => {
					const activity = { active: true };
					const [first] = timeouts();
					const made = await sentRepeatedly(1, [first.promise], {
						isActive: () => activity.active,
					});
					const { registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await made.gone();
					await stoppedAfter(made, activity, deletes(inner, id));
					expect(await inner.entries()).toEqual([]);
					await inner.update(id, () => peersNow(record, clock));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});

				for (const known of ["stored", "known only to the page"] as const) {
					test(`a submission that is stopped before it is sent, and whose record ${gone}, leaves an earlier attempt that was ${known}, resolved only after that, its retry window for the record of one in between`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const activity = { active: true };
						const [first, second] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise], {
							retryCommands: loggedCommands().retryCommands,
							resolveOutcome,
							isActive: () => activity.active,
						});
						const { runner, registry, inner, hook, sent, sentAt, id } = made;
						const faulted = known !== "stored";
						if (faulted) {
							await made.gone();
							hook.before = fail;
						}
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: faulted ? "storage_fault" : "unknown" });
						if (faulted) hook.before = fail;
						const resolving = runner.reconcile(scope, project, id);
						await asked;
						// Recovers the fault, which the resolver was asked about.
						if (faulted)
							expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
						await made.send();
						second.reject(httpError(0, "TIMEOUT"));
						expect(await sent[1]).toMatchObject({ status: "unknown" });
						const later = await recordOf(registry, id);
						await made.gone();
						await stoppedAfter(made, activity, deletes(inner, id));
						expect(await inner.entries()).toEqual([]);
						resolution.resolve("applied");
						expect(await resolving).toMatchObject(
							faulted
								? { status: "applied", code: "RESOLVED_APPLIED" }
								: { status: "unknown", code: "RESOLUTION_STALE" },
						);
						await inner.update(id, () => serializeIntentRecord(later));
						await expectBlockedFrom(made, id, sentAt[0] as number);
					});
				}
			}

			for (const gone of ["is still stored", "is gone by then"] as const) {
				test(`an attempt resolved as applied whose unsent replacement ${gone} leaves the retry window of an earlier one that could not be settled, whose key the replacement repeated`, async () => {
					const keys = ["pair-key", "one-key", "pair-key"];
					const activity = { active: true };
					const [first, second] = timeouts();
					const asked: string[] = [];
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{
							isActive: () => activity.active,
							resolveOutcome: async ({ intentId, idempotencyKey }): Promise<OutcomeResolution> => {
								asked.push(idempotencyKey);
								if (gone !== "is still stored") await made.inner.update(intentId, () => null);
								return "applied";
							},
						},
						1_000,
						() => keys.shift() as string,
					);
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const record = await recordOf(registry, id);
					hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await made.send();
					await made.gone();
					// The second attempt finds only the replacement, which is stopped and cannot be undone.
					const admission = holdNext(hook, "after");
					const stopped = runner.submit(scope, grant);
					await admission.reached;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[1]).toMatchObject({ status: "unknown" });
					activity.active = false;
					hook.before = fail;
					admission.gate.resolve(undefined);
					expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
					activity.active = true;
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "pair-key" });
					hook.before = fail;
					expect(await runner.reconcile(scope, project, id)).toMatchObject({
						status: "applied",
						code: "RESOLVED_APPLIED",
					});
					expect(asked).toEqual(["one-key"]);
					expect(await inner.entries()).toEqual([]);
					expect(client.sent.map(keyOf)).toEqual(["pair-key", "one-key"]);
					await inner.update(id, () => peersNow(record, clock, "pair-key"));
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			test("a call that throws after a later success had found another key, which is gone by then, leaves an earlier attempt, resolved only after that, its retry window for the record of that success", async () => {
				const { asked, resolution, resolveOutcome } = heldResolver();
				const [first, second] = timeouts();
				const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
				let begins = 0;
				const made = await through(
					(registry) => {
						const silent = untold(registry);
						return {
							...silent,
							begin: async (input) => {
								begins += 1;
								if (begins !== 3) return silent.begin(input);
								began.resolve(undefined);
								await answer.promise;
								return fail();
							},
						};
					},
					[first.promise, second.promise],
					{ newKey: () => "one-key", extra: { resolveOutcome } },
				);
				const { runner, registry, clock, inner } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				first.reject(httpError(0, "TIMEOUT"));
				expect(await attempt).toMatchObject({ status: "unknown" });
				const resolving = runner.reconcile(scope, project, id);
				await asked;
				await inner.update(id, () => null);
				clock.now += 1_000;
				const success = runner.submit(scope, grant);
				await made.sent(2);
				const later = await recordOf(registry, id);
				await inner.update(id, () => peersNow(later, clock, "peer-key"));
				const throwing = runner.submit(scope, grant).catch(() => "failed");
				await began.promise;
				second.resolve(APPLIED);
				expect(await success).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () => null);
				// It stored nothing: what waited for it is asked about now.
				answer.resolve(undefined);
				expect(await throwing).toBe("failed");
				resolution.resolve("applied");
				expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
				await inner.update(id, () => serializeIntentRecord(later));
				await expectBlockedFrom(made, id, start);
			});

			for (const another of [false, true]) {
				test(`that nothing was stored after a success, and that another key was after a later refusal, are judged apart once the call that both waited for throws${another ? ", also while another one still runs, which then throws too" : ""}, so that an earlier attempt, resolved only after that, keeps its retry window`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [third] = timeouts();
					/** Calls that wait before they throw. */
					const calls = [0, 1].map(() => ({
						began: deferred<undefined>(),
						answer: deferred<undefined>(),
					}));
					let held = 0;
					let holding = false;
					let tell: AdmissionHook | undefined;
					const made = await through(
						(registry) => {
							const passing = copied(registry);
							return {
								...passing,
								begin: async (input) => {
									if (!holding) return passing.begin(input);
									holding = false;
									const [symbol] = Object.getOwnPropertySymbols(input);
									if (symbol === undefined) throw new Error("no hook");
									tell ??= (input as unknown as Record<symbol, AdmissionHook>)[symbol];
									const call = calls[held];
									held += 1;
									call?.began.resolve(undefined);
									await call?.answer.promise;
									return fail();
								},
							};
						},
						[first.promise, second.promise, third.promise],
						{ newKey: () => "one-key", extra: { resolveOutcome } },
					);
					const { runner, registry, clock, inner, hook } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					first.reject(httpError(0, "TIMEOUT"));
					expect(await attempt).toMatchObject({ status: "unknown" });
					// It has read that record, and looks for it again only later.
					const abandoning = holdNext(hook, "before");
					const abandoned = runner.abandon(scope, project, id);
					await abandoning.reached;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					await inner.update(id, () => null);
					clock.now += 1_000;
					const success = runner.submit(scope, grant);
					await made.sent(2);
					await inner.update(id, () => null);
					// The call for another command tells of this intent, but not with which key.
					holding = true;
					const throwing = runner.submit(scope, { ...grant, role: "editor" }).catch(() => "failed");
					await calls[0]?.began.promise;
					tell?.(id, true);
					second.resolve(APPLIED);
					const settled = await success;
					expect(settled).toMatchObject({ status: "applied" });
					expect(settled).not.toHaveProperty("recordRetained");
					clock.now += 1_000;
					const refused = runner.submit(scope, grant);
					await made.sent(3);
					const later = await recordOf(registry, id);
					// The store runs its callback again, so that the refusal may delete its record meanwhile.
					tell?.(id, false);
					const deletion = holdNext(hook, "after");
					third.resolve(refusal);
					await deletion.reached;
					expect(await inner.entries()).toEqual([]);
					await inner.update(id, () => peersNow(later, clock, "peer-key"));
					abandoning.gate.resolve(undefined);
					expect(await abandoned).toMatchObject({ reason: "NOT_FOUND" });
					tell?.(id, true);
					deletion.gate.resolve(undefined);
					expect(await refused).toMatchObject({ status: "not_applied" });
					await inner.update(id, () => null);
					holding = another;
					const alsoThrowing = another
						? runner.submit(scope, grant).catch(() => "failed")
						: Promise.resolve("failed");
					if (another) await calls[1]?.began.promise;
					calls[0]?.answer.resolve(undefined);
					expect(await throwing).toBe("failed");
					calls[1]?.answer.resolve(undefined);
					expect(await alsoThrowing).toBe("failed");
					resolution.resolve("applied");
					expect(await resolving).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
					await inner.update(id, () => serializeIntentRecord(later));
					await expectBlockedFrom(made, id, start);
				});
			}

			for (const known of ["stored", "known only to the page"] as const) {
				for (const ends of ["times out", "is applied"] as const) {
					test(`a refusal that finds another key once it is confirmed leaves an earlier attempt that was ${known}, resolved only after that, its retry window for the record of one in between that ${ends} meanwhile`, async () => {
						const { asked, resolution, resolveOutcome } = heldResolver();
						const [first, second] = timeouts();
						const [third] = timeouts();
						const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
							retryCommands: loggedCommands().retryCommands,
							resolveOutcome,
						});
						const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
						const faulted = known !== "stored";
						if (faulted) {
							await made.gone();
							hook.before = fail;
						}
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: faulted ? "storage_fault" : "unknown" });
						if (faulted) hook.before = fail;
						const resolving = runner.reconcile(scope, project, id);
						await asked;
						// Recovers the fault, which the resolver was asked about.
						if (faulted)
							expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
						await made.send();
						const later = await recordOf(registry, id);
						await made.send();
						const deletion = holdNext(hook, "after");
						third.resolve(refusal);
						await deletion.reached;
						expect(await inner.entries()).toEqual([]);
						await inner.update(id, () => peersNow(later, clock, "peer-key"));
						if (ends === "times out") second.reject(httpError(0, "TIMEOUT"));
						else second.resolve(APPLIED);
						expect(await sent[1]).toMatchObject(
							ends === "times out"
								? { status: "unknown" }
								: { status: "applied", recordRetained: true },
						);
						deletion.gate.resolve(undefined);
						expect(await sent[2]).toMatchObject({ status: "not_applied" });
						expect(await registry.get(id)).toMatchObject({ idempotencyKey: "peer-key" });
						if (faulted) await inner.update(id, () => null);
						resolution.resolve("applied");
						expect(await resolving).toMatchObject(
							faulted
								? { status: "applied", code: "RESOLVED_APPLIED" }
								: { status: "unknown", code: "RESOLUTION_STALE" },
						);
						await inner.update(id, () => serializeIntentRecord(later));
						await expectBlockedFrom(made, id, sentAt[0] as number);
					});
				}
			}

			/**
			 * The first attempt was resolved as applied, and the store is asked again, because a listing found the
			 * record of a peer. It has seen that, and answers at `looking`. `before` runs then, and after that a later
			 * attempt with the key is settled and leaves nothing stored.
			 */
			async function askedAgainAndSettledSince(
				answers: Promise<WireMutationResult>[],
				extra: Setup["extra"] = {},
				before: (
					made: Awaited<ReturnType<typeof sentRepeatedly>>,
					record: IntentRecord,
				) => Promise<void> = async () => undefined,
			) {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, ...answers], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome: () => "applied",
					...extra,
				});
				const { runner, registry, clock, inner, hook, sent, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const record = await recordOf(registry, id);
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				await inner.update(id, () => peersNow(record, clock));
				expect(await runner.unresolved(scope, project)).toHaveLength(1);
				const looking = holdRead(hook, "found");
				deletion.gate.resolve(undefined);
				await looking.reached;
				await before(made, record);
				await made.send();
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied" });
				expect(await inner.entries()).toEqual([]);
				return { ...made, record, resolving, looking };
			}

			// From just before the attempt hears of its read until just before it decides about the window.
			for (const steps of [0, 1, 2]) {
				test(`an attempt resolved as applied that is told late of a record with its key keeps its retry window for a newer one, whose listing started after a later attempt was settled and ends ${steps} steps after that answer`, async () => {
					const made = await askedAgainAndSettledSince([]);
					const { runner, clock, inner, hook, sentAt, id, record, resolving, looking } = made;
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock));
					const [reached, gate] = [deferred<undefined>(), deferred<undefined>()];
					hook.listed = () => {
						reached.resolve(undefined);
						return gate.promise;
					};
					const listing = runner.unresolved(scope, project);
					await reached.promise;
					looking.gate.resolve(undefined);
					for (let step = 0; step < steps; step += 1) await Promise.resolve();
					gate.resolve(undefined);
					expect(await listing).toHaveLength(1);
					expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			test("two reads that both started before a later attempt was settled, and tell late of a record with its key, do not bring the retry window of an earlier one back for each other", async () => {
				const activity = { active: true };
				const [last] = timeouts();
				const { retryCommands } = loggedCommands();
				const saves: { hold?: () => Promise<undefined> } = {};
				let stopped: Promise<SharingMutationOutcome> | undefined;
				let undoing: ReturnType<typeof holdRead> | undefined;
				const made = await askedAgainAndSettledSince(
					[last.promise],
					{
						retryCommands: {
							...(retryCommands as NonNullable<typeof retryCommands>),
							save: async () => {
								const { hold } = saves;
								delete saves.hold;
								await hold?.();
							},
						},
						isActive: () => activity.active,
					},
					async ({ runner, clock, inner, hook, gone, id }, record) => {
						// A submission is stopped once its command was saved. Its undo asks the store again, because a
						// listing found another key.
						await gone();
						const [saving, saved] = [deferred<undefined>(), deferred<undefined>()];
						saves.hold = () => {
							saving.resolve(undefined);
							return saved.promise;
						};
						stopped = runner.submit(scope, grant);
						await saving.promise;
						const undo = holdNext(hook, "after");
						activity.active = false;
						saved.resolve(undefined);
						await undo.reached;
						activity.active = true;
						expect(await inner.entries()).toEqual([]);
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
						expect(await runner.unresolved(scope, project)).toHaveLength(1);
						await inner.update(id, () => peersNow(record, clock));
						undoing = holdRead(hook, "found");
						undo.gate.resolve(undefined);
						await undoing.reached;
					},
				);
				const { sentAt, id, resolving, looking } = made;
				undoing?.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				looking.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied", recordRetained: true });
				await expectOwnWindow(made, id, sentAt[0] as number, last);
			});

			for (const which of ["created", "found"] as const) {
				test(`a call that throws after its registry told of the record that it ${which}, but ignored the window for it, gives that the retry window of an applied attempt once a peer has made it unknown`, async () => {
					const held = firstDeleteHeld();
					const [first] = timeouts();
					let begins = 0;
					const made = await through(
						(registry) => {
							const ignoring = ignoringWindow(registry);
							return {
								...ignoring,
								begin: async (input) => {
									begins += 1;
									const begun = await ignoring.begin(input);
									if (begins !== 2) return begun;
									expect(begun.admitted).toBe(which === "created");
									await registry.transition(begun.record.intentId, "one-key", (current) => ({
										...current,
										status: "unknown",
									}));
									return fail();
								},
							};
						},
						[first.promise],
						{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
					);
					const { runner, client, registry, clock, inner } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					first.resolve(APPLIED);
					await held.reached;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					if (which === "found") await inner.update(id, () => peersNow(record, clock));
					await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
					// By that call itself: nothing else has asked the store yet.
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						sentAt: start,
						createdAt: start + 1_000,
					});
					expect(client.sent).toHaveLength(1);
					held.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied" });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});
			}

			for (const ends of ["times out", "is applied"] as const) {
				test(`an applied attempt that could not be settled gives its retry window to a later one while the saved command of a submission that was never sent is being deleted, also once an earlier one that was still running ${ends}`, async () => {
					const held = firstDeleteHeld();
					const activity = { active: true };
					const [saving, saved] = [deferred<undefined>(), deferred<undefined>()];
					let saves = 0;
					const [zero, first] = timeouts();
					const [second] = timeouts();
					const made = await sentRepeatedly(2, [zero.promise, first.promise, second.promise], {
						retryCommands: {
							...(held.retryCommands as NonNullable<typeof held.retryCommands>),
							save: async () => {
								saves += 1;
								if (saves !== 3) return;
								saving.resolve(undefined);
								await saved.promise;
							},
						},
						isActive: () => activity.active,
					});
					const { runner, registry, inner, hook, sent, sentAt, id } = made;
					hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					await made.gone();
					const stopped = runner.submit(scope, grant);
					await saving.promise;
					activity.active = false;
					saved.resolve(undefined);
					await held.reached;
					activity.active = true;
					expect(await inner.entries()).toEqual([]);
					// The last request with the key ends while that waits.
					if (ends === "times out") zero.reject(httpError(0, "TIMEOUT"));
					else zero.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({
						status: ends === "times out" ? "unknown" : "applied",
					});
					await made.send();
					// From the moment it is stored, for other tabs.
					expect(await registry.get(id)).toMatchObject({
						status: "pending",
						createdAt: sentAt[2],
						sentAt: sentAt[0],
					});
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[2]).toMatchObject({ status: "unknown" });
					held.gate.resolve(undefined);
					expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, sentAt[0] as number);
				});
			}

			/**
			 * The attempt is settled, and a peer changes the record with its key before the store reads it back. The
			 * attempt hears of that only at `told`: another key has been settled by then.
			 */
			async function readBackLate(
				made: Awaited<ReturnType<typeof sentRepeatedly>>,
				settles: () => Promise<SharingMutationOutcome>,
				settleOther: () => Promise<void>,
			) {
				const { registry, clock, inner, hook, id } = made;
				const record = await recordOf(registry, id);
				clock.now += 1_000;
				const peers = peersNow({ ...record, status: "unknown" }, clock);
				const [read, told] = [deferred<undefined>(), deferred<undefined>()];
				hook.readBack = true;
				hook.after = async () => {
					await inner.update(id, () => peers);
				};
				hook.told = () => {
					read.resolve(undefined);
					return told.promise;
				};
				const ended = settles();
				await read.promise;
				delete hook.readBack;
				await made.send();
				await settleOther();
				expect(await inner.entries()).toEqual([]);
				return { peers, ended, told };
			}

			for (const ending of ["applied", "resolved as applied"] as const) {
				const outcomes =
					ending === "applied"
						? ({ status: "applied", recordRetained: true } as const)
						: ({ status: "unknown", code: "RESOLUTION_STALE" } as const);

				test(`an attempt ${ending} holds no command for its record, which a peer changed before the store read it back, when it hears of that only after another key was settled`, async () => {
					const keys = ["one-key", "other-key"];
					const [first, second] = timeouts();
					const made = await sentRepeatedly(
						1,
						[first.promise, second.promise],
						{
							retryCommands: loggedCommands().retryCommands,
							resolveOutcome: () => "applied",
						},
						1_000,
						() => keys.shift() as string,
					);
					const { runner, sent, id } = made;
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
					}
					const settles = () => {
						if (ending !== "applied") return runner.reconcile(scope, project, id);
						first.resolve(APPLIED);
						return sent[0] as Promise<SharingMutationOutcome>;
					};
					const { peers, ended, told } = await readBackLate(made, settles, async () => {
						second.resolve(APPLIED);
						expect(await sent[1]).toMatchObject({ status: "applied" });
					});
					told.resolve(undefined);
					expect(await ended).toMatchObject(outcomes);
					await expectNoCommand(made, [id, peers]);
				});

				test(`an attempt ${ending} leaves the command of a third key when it hears only after another key was settled that a peer had changed its record before the store read it back`, async () => {
					const keys = ["one-key", "one-key", "other-key", "third-key"];
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [other, last] = timeouts();
					const answers = [first, second, other, last].map(({ promise }) => promise);
					const made = await sentRepeatedly(
						1,
						answers,
						{ retryCommands: loggedCommands().retryCommands, resolveOutcome },
						1_000,
						() => keys.shift() as string,
					);
					const { runner, registry, sent, id } = made;
					let resolving: Promise<SharingMutationOutcome> | undefined;
					if (ending !== "applied") {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						resolving = runner.reconcile(scope, project, id);
						await asked;
					}
					// Another attempt with the same key, which ends last.
					await made.send();
					const settles = () => {
						if (resolving !== undefined) {
							resolution.resolve("applied");
							return resolving;
						}
						first.resolve(APPLIED);
						return sent[0] as Promise<SharingMutationOutcome>;
					};
					const { ended, told } = await readBackLate(made, settles, async () => {
						other.resolve(APPLIED);
						expect(await sent[2]).toMatchObject({ status: "applied" });
					});
					await made.send();
					last.reject(httpError(0, "TIMEOUT"));
					expect(await sent[3]).toMatchObject({ status: "unknown" });
					told.resolve(undefined);
					expect(await ended).toMatchObject(outcomes);
					// It finds the third key, so the page only drops the command for its own.
					second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "third-key" });
					await expectRetried(made, id, "third-key");
				});
			}

			test("a record that took the retry window of an earlier attempt keeps its own creation and attempts when it times out, so that a tab which read the earlier one does not abandon it", async () => {
				const [first, second] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise], {
					retryCommands: loggedCommands().retryCommands,
					resolveOutcome: () => "applied",
				});
				const { runner, registry, hook, sent, sentAt, id } = made;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				const abandoning = holdNext(hook, "before");
				const abandoned = freshRunner(made).abandon(scope, project, id);
				await abandoning.reached;
				const deletion = holdNext(hook, "after");
				const resolving = runner.reconcile(scope, project, id);
				await deletion.reached;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const later = {
					status: "unknown",
					createdAt: sentAt[1],
					sentAt: sentAt[0],
					attempts: 1,
				};
				expect(await registry.get(id)).toMatchObject(later);
				abandoning.gate.resolve(undefined);
				expect(await abandoned).toMatchObject({ reason: "NOT_FOUND" });
				expect(await registry.get(id)).toMatchObject(later);
				deletion.gate.resolve(undefined);
				expect(await resolving).toMatchObject({ status: "applied" });
				expect(await registry.get(id)).toMatchObject(later);
				await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, sentAt[0] as number);
			});

			for (const gives of [
				"a success",
				"an earlier attempt that times out after a success",
				"a retry of it",
			] as const) {
				test(`a record that takes the retry window of an earlier attempt from ${gives} keeps its own creation and attempts`, async () => {
					const [zero, first] = timeouts();
					const [second] = timeouts();
					const retried = Promise.reject<WireMutationResult>(httpError(0, "TIMEOUT"));
					retried.catch(() => undefined);
					const answers = [zero.promise, first.promise, second.promise, retried];
					const made = await sentRepeatedly(3, answers, {
						retryCommands: loggedCommands().retryCommands,
					});
					const { runner, registry, clock, inner, sent, sentAt, id } = made;
					second.reject(httpError(0, "TIMEOUT"));
					expect(await sent[2]).toMatchObject({ status: "unknown" });
					let expected = {
						status: "unknown",
						createdAt: sentAt[2] as number,
						sentAt: sentAt[1] as number,
						attempts: 1,
					};
					first.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
					if (gives !== "a success") {
						zero.reject(httpError(0, "TIMEOUT"));
						expect(await sent[0]).toMatchObject({ status: "unknown" });
						expected = { ...expected, sentAt: sentAt[0] as number };
					}
					if (gives === "a retry of it") {
						// A peer stores a newer one without that window.
						const record = await recordOf(registry, id);
						clock.now += 1_000;
						await inner.update(id, () => peersNow(record, clock));
						expected = { ...expected, createdAt: clock.now, attempts: 2 };
						expect(await runner.retry(scope, project, id)).toMatchObject({ status: "unknown" });
					}
					expect(await registry.get(id)).toMatchObject(expected);
				});
			}

			test("a faulted attempt resolved as applied, whose unsent replacement repeated its key and is gone, keeps its retry window and the command for the record of one in between", async () => {
				const activity = { active: true };
				const { calls, retryCommands } = loggedCommands();
				const [first, second] = timeouts();
				const made = await sentRepeatedly(
					1,
					[first.promise, second.promise, Promise.resolve(APPLIED)],
					{
						retryCommands,
						isActive: () => activity.active,
						resolveOutcome: async ({ intentId }): Promise<OutcomeResolution> => {
							await made.inner.update(intentId, () => null);
							return "applied";
						},
					},
				);
				const { runner, registry, inner, hook, sent, sentAt, id } = made;
				await made.send();
				second.reject(httpError(0, "TIMEOUT"));
				expect(await sent[1]).toMatchObject({ status: "unknown" });
				const between = await recordOf(registry, id);
				expect(between).toMatchObject({ status: "unknown", sentAt: sentAt[1] });
				await made.gone();
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				hook.before = fail;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "storage_fault" });
				activity.active = false;
				hook.before = fail;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				activity.active = true;
				// The replacement still cannot be undone, and stands for the first attempt.
				hook.before = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "applied",
					code: "RESOLVED_APPLIED",
				});
				expect(await inner.entries()).toEqual([]);
				expect(calls).toEqual(["save", "save"]);
				await inner.update(id, () => serializeIntentRecord(between));
				await expectBlockedFrom(made, id, sentAt[0] as number);
				await expectRetried(made, id, "one-key");
			});

			for (const ends of ["times out", "is applied"] as const) {
				test(`a refusal that finds another key keeps the retry window of an applied attempt that could not be settled for the record of one in between that ${ends} meanwhile`, async () => {
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
						retryCommands: loggedCommands().retryCommands,
					});
					const { registry, clock, inner, hook, sent, sentAt, id } = made;
					hook.before = fail;
					first.resolve(APPLIED);
					expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
					await made.send();
					const between = await recordOf(registry, id);
					await made.send();
					const deletion = holdNext(hook, "after");
					third.resolve(refusal);
					await deletion.reached;
					await inner.update(id, () => peersNow(between, clock, "peer-key"));
					if (ends === "times out") second.reject(httpError(0, "TIMEOUT"));
					else second.resolve(APPLIED);
					expect(await sent[1]).toMatchObject({
						status: ends === "times out" ? "unknown" : "applied",
					});
					deletion.gate.resolve(undefined);
					expect(await sent[2]).toMatchObject({ status: "not_applied" });
					expect(await registry.get(id)).toMatchObject({ idempotencyKey: "peer-key" });
					// As a tab wrote it that does not know the window.
					await inner.update(id, () =>
						peersNow({ ...between, status: "unknown" }, { now: sentAt[1] as number }),
					);
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			test("a success that finds another key after a later refusal keeps the retry window of an applied attempt that could not be settled for its own record", async () => {
				const [first, second] = timeouts();
				const [third] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
					retryCommands: loggedCommands().retryCommands,
				});
				const { registry, clock, inner, hook, sent, sentAt, id } = made;
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[0]).toMatchObject({ status: "applied", recordRetained: true });
				await made.send();
				const between = await recordOf(registry, id);
				await made.send();
				third.resolve(refusal);
				expect(await sent[2]).toMatchObject({ status: "not_applied" });
				expect(await inner.entries()).toEqual([]);
				await inner.update(id, () => peersNow(between, clock, "peer-key"));
				second.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				await inner.update(id, () =>
					peersNow({ ...between, status: "unknown" }, { now: sentAt[1] as number }),
				);
				await expectBlockedFrom(made, id, sentAt[0] as number);
			});

			for (const stays of [true, false]) {
				test(`a call that throws only after an applied attempt was settled, and whose registry had told of a record that ${stays ? "is still stored, gives that the retry window" : "is gone by then, leaves no retry window behind"}`, async () => {
					const held = firstDeleteHeld();
					const [first, last] = timeouts();
					let begins = 0;
					let settled: Promise<SharingMutationOutcome> | undefined;
					const made = await through(
						(registry) => {
							const passing = copied(registry);
							return {
								...passing,
								begin: async (input) => {
									begins += 1;
									const begun = await passing.begin(input);
									if (begins !== 2) return begun;
									expect(begun.admitted).toBe(false);
									// The saved command is deleted, and the first attempt ends, before this throws.
									held.gate.resolve(undefined);
									expect(await settled).toMatchObject({ status: "applied" });
									if (!stays) await made.inner.update(begun.record.intentId, () => null);
									return fail();
								},
							};
						},
						[first.promise, last.promise, Promise.resolve(APPLIED)],
						{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
					);
					const { runner, registry, clock, inner } = made;
					const { now: start } = clock;
					settled = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					first.resolve(APPLIED);
					await held.reached;
					clock.now += 1_000;
					await inner.update(id, () => looseUnknown(record, clock));
					await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
					if (!stays) return expectOwnWindow(made, id, start, last);
					// By that call itself: nothing else has asked the store since.
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						sentAt: start,
						createdAt: start + 1_000,
					});
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});
			}

			for (const known of ["this command", "another command", "nothing"] as const) {
				test(`a call that throws after its registry told of a record under another id than its own gives that the retry window of an applied attempt, when ${known === "nothing" ? "nothing" : `only ${known}`} was answered before`, async () => {
					const [first] = timeouts();
					const { inner, store } = slowStore();
					const made = setup({
						store,
						retryWindow: window,
						newKey: () => "one-key",
						answers: [first.promise, APPLIED],
					});
					const { client, clock, registry } = made;
					const own = forwardingOwnIds(registry);
					let throws = false;
					const custom: IntentRegistry = {
						...own,
						begin: async (input) => {
							const begun = await own.begin(input);
							if (!throws) return begun;
							expect(begun.admitted).toBe(false);
							return fail();
						},
					};
					const [deleting, gate] = [deferred<undefined>(), deferred<undefined>()];
					let holds = false;
					const start = () =>
						createSharingMutationRunner({
							client,
							registry: custom,
							now: () => clock.now,
							onInvitationIssued: () => undefined,
							resolveOutcome: () => "applied",
							retryCommands: {
								save: () => undefined,
								load: () => undefined,
								delete: async () => {
									if (!holds) return;
									deleting.resolve(undefined);
									await gate.promise;
								},
							},
						});
					const { now: startedAt } = clock;
					let runner = start();
					let ended = runner.submit(scope, grant);
					await until(() => client.sent.length === 1);
					const [[storedId]] = (await inner.entries()) as [[string, string]];
					const record = await recordOf(registry, storedId);
					if (known === "this command") {
						holds = true;
						first.resolve(APPLIED);
					} else {
						first.reject(httpError(0, "TIMEOUT"));
						expect(await ended).toMatchObject({ status: "unknown" });
						// A reload: the new page has heard of the other command's id at most.
						runner = start();
						if (known === "another command")
							expect(await runner.submit(scope, invite)).toMatchObject({ status: "applied" });
						holds = true;
						ended = runner.reconcile(scope, project, renamed(storedId));
					}
					await deleting.promise;
					expect(await inner.entries()).toEqual([]);
					clock.now += 1_000;
					await inner.update(storedId, () => looseUnknown(record, clock));
					throws = true;
					await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
					expect(await registry.get(storedId)).toMatchObject({
						status: "unknown",
						sentAt: startedAt,
						createdAt: startedAt + 1_000,
					});
					gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: "applied" });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, storedId, startedAt);
				});
			}

			for (const [passes, own] of [
				["passes the hook on", forwardingOwnIds],
				["passes no hook on", withOwnIds],
			] as const)
				for (const [earlier, mapped] of [
					["another one", renamed],
					["the calculated one", (id: string) => id],
				] as const) {
					test(`a call that throws gives a record under an id of the registry's own the retry window of an applied attempt, also when the command was answered with ${earlier} before, with a registry that ${passes}`, async () => {
						const [first] = timeouts();
						const { inner, store } = slowStore();
						const made = setup({
							store,
							retryWindow: window,
							newKey: () => "one-key",
							answers: [first.promise],
						});
						const { client, clock, registry } = made;
						/** Also its own inverse. */
						const swapped = (id: string) => `${id.slice(32)}${id.slice(0, 32)}`;
						const [before, after] = [own(registry, mapped), own(registry, swapped)];
						let current = before;
						let throws = false;
						const custom: IntentRegistry = {
							...registry,
							begin: async (input) => {
								if (!throws) return current.begin(input);
								if (own === forwardingOwnIds) await current.begin(input);
								return fail();
							},
							get: (id) => current.get(id),
							transition: (id, key, change) => current.transition(id, key, change),
							list: (from, resource) => current.list(from, resource),
							preserve: (record, at) => current.preserve(record, at),
						};
						const held = firstDeleteHeld();
						const runner = createSharingMutationRunner({
							client,
							registry: custom,
							now: () => clock.now,
							resolveOutcome: () => "applied",
							retryCommands: held.retryCommands,
						});
						const { now: startedAt } = clock;
						const attempt = runner.submit(scope, grant);
						await until(() => client.sent.length === 1);
						const [[storedId]] = (await inner.entries()) as [[string, string]];
						const record = await recordOf(registry, storedId);
						first.reject(httpError(0, "TIMEOUT"));
						expect(await attempt).toMatchObject({ status: "unknown", intentId: mapped(storedId) });
						current = after;
						const ended = runner.reconcile(scope, project, swapped(storedId));
						await held.reached;
						expect(await inner.entries()).toEqual([]);
						clock.now += 1_000;
						await inner.update(storedId, () => looseUnknown(record, clock));
						throws = true;
						await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
						expect(await registry.get(storedId)).toMatchObject({
							status: "unknown",
							sentAt: startedAt,
							createdAt: startedAt + 1_000,
						});
						held.gate.resolve(undefined);
						expect(await ended).toMatchObject({ status: "applied" });
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, storedId, startedAt);
					});
				}

			test("a call that throws while the saved command of an applied attempt is being deleted leaves no retry window behind, when its registry had told of a record that was gone before the attempt was settled", async () => {
				const held = firstDeleteHeld();
				const [found, answer] = [deferred<undefined>(), deferred<undefined>()];
				const [first, last] = timeouts();
				let begins = 0;
				const made = await through(
					(registry) => {
						const passing = copied(registry);
						return {
							...passing,
							begin: async (input) => {
								begins += 1;
								const begun = await passing.begin(input);
								if (begins !== 2) return begun;
								expect(begun.admitted).toBe(false);
								found.resolve(undefined);
								await answer.promise;
								return fail();
							},
						};
					},
					[first.promise, last.promise],
					{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
				);
				const { runner, clock, inner } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const thrown = runner.submit(scope, grant).catch((error: unknown) => error);
				await found.promise;
				await inner.update(id, () => null);
				first.resolve(APPLIED);
				await held.reached;
				answer.resolve(undefined);
				expect(await thrown).toMatchObject({ message: "store down" });
				held.gate.resolve(undefined);
				expect(await attempt).toMatchObject({ status: "applied" });
				await expectOwnWindow(made, id, start, last);
			});

			/**
			 * The first attempt was applied, and the saved command is being deleted. The registry passes the hook on.
			 * A second submission finds a record that a peer stored meanwhile, which is gone before that call
			 * throws, and what it held is asked about: the store has answered `looking` that it holds nothing.
			 */
			async function thrownWhileHeld(third: (begun: () => Promise<unknown>) => Promise<unknown>) {
				const held = firstDeleteHeld();
				const [first, last] = timeouts();
				let begins = 0;
				let settled: Promise<SharingMutationOutcome> | undefined;
				let looking: ReturnType<typeof holdRead> | undefined;
				const made = await through(
					(registry) => {
						const passing = copied(registry);
						return {
							...passing,
							begin: async (input) => {
								begins += 1;
								if (begins === 3) {
									await third(() => passing.begin(input));
									return fail();
								}
								const begun = await passing.begin(input);
								if (begins !== 2) return begun;
								expect(begun.admitted).toBe(false);
								held.gate.resolve(undefined);
								expect(await settled).toMatchObject({ status: "applied" });
								await made.inner.update(begun.record.intentId, () => null);
								looking = holdRead(made.hook, "found");
								return fail();
							},
						};
					},
					[first.promise, last.promise],
					{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
				);
				const { runner, registry, clock, inner } = made;
				const { now: start } = clock;
				settled = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				first.resolve(APPLIED);
				await held.reached;
				clock.now += 1_000;
				await inner.update(id, () => looseUnknown(record, clock));
				const thrown = runner.submit(scope, grant).catch((error: unknown) => error);
				await until(() => looking !== undefined);
				await looking?.reached;
				const answered = async () => {
					looking?.gate.resolve(undefined);
					expect(await thrown).toMatchObject({ message: "store down" });
				};
				return { ...made, id, record, start, last, answered };
			}
			/** A peer's attempt ends as unknown, without the window, and a submission here then finds its record. */
			async function foundUnknown(
				{ runner, registry, inner }: Awaited<ReturnType<typeof through>>,
				id: string,
			) {
				const left = await recordOf(registry, id);
				await inner.update(id, () => serializeIntentRecord({ ...left, status: "unknown" }));
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}

			for (const how of ["is unknown", "is pending", "cannot be read then"] as const) {
				test(`a call that throws after its registry told of a record keeps the retry window of an applied attempt for that, when another one hears only then that the store held nothing before, and the record ${how}`, async () => {
					const made = await thrownWhileHeld((begun) => begun());
					const { runner, registry, clock, inner, hook, id, record, start } = made;
					const status = how === "is pending" ? "pending" : "unknown";
					await inner.update(id, () => peersNow({ ...record, status }, clock));
					const reading = holdRead(hook, "found");
					const thrown = runner.submit(scope, grant).catch((error: unknown) => error);
					await reading.reached;
					await made.answered();
					if (how === "cannot be read then") reading.gate.reject(new Error("store down"));
					else reading.gate.resolve(undefined);
					expect(await thrown).toMatchObject({ message: "store down" });
					if (how === "is unknown")
						// By that call itself.
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							sentAt: start,
							createdAt: start + 1_000,
						});
					else {
						expect(await registry.get(id)).toMatchObject({ status, sentAt: start + 1_000 });
						await foundUnknown(made, id);
					}
					await expectBlockedFrom(made, id, start);
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});
			}

			for (const stays of [true, false]) {
				test(`a call that throws while another one still runs, which throws too after its registry told of a record that ${stays ? "is still stored, keeps the retry window of an applied attempt for that" : "is gone by then, leaves no retry window behind"}`, async () => {
					const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
					const made = await thrownWhileHeld(async (begun) => {
						await begun();
						began.resolve(undefined);
						await answer.promise;
					});
					const { runner, registry, clock, inner, id, record, start, last } = made;
					await inner.update(id, () => looseUnknown(record, clock));
					const thrown = runner.submit(scope, grant).catch((error: unknown) => error);
					await began.promise;
					// What was held for the first of them is held again for the other one.
					await made.answered();
					if (!stays) await inner.update(id, () => null);
					answer.resolve(undefined);
					expect(await thrown).toMatchObject({ message: "store down" });
					if (!stays) return expectOwnWindow(made, id, start, last);
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});
			}

			for (const [what, answer] of [
				["no answer", undefined],
				["an answer that has no record", { admitted: false }],
				["an answer whose record is undefined", { admitted: false, record: undefined }],
			] as const) {
				test(`a call whose registry told of a record and then answers without one keeps the retry window of an applied attempt whose saved command is being deleted for that, with ${what}`, async () => {
					const held = firstDeleteHeld();
					const [first] = timeouts();
					let broken = false;
					const made = await through(
						(registry) => ({
							...registry,
							begin: async (input) => {
								const begun = await registry.begin(input);
								return broken ? (answer as unknown as typeof begun) : begun;
							},
						}),
						[first.promise],
						{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
					);
					const { runner, registry, clock, inner } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					first.resolve(APPLIED);
					await held.reached;
					clock.now += 1_000;
					const loose = peersNow(record, clock);
					await inner.update(id, () => loose);
					broken = true;
					await expect(runner.submit(scope, grant)).rejects.toThrow();
					broken = false;
					held.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied" });
					await foundUnknown(made, id);
					await expectBlockedFrom(made, id, start);
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
				});

				test(`a call whose registry told of a record and then answers without one keeps an applied attempt, whose store confirms only then that it left nothing, from forgetting that record, with ${what}`, async () => {
					const { calls, retryCommands } = loggedCommands();
					const [first] = timeouts();
					let broken = false;
					const made = await through(
						(registry) => ({
							...registry,
							begin: async (input) => {
								const begun = await registry.begin(input);
								return broken ? (answer as unknown as typeof begun) : begun;
							},
						}),
						[first.promise],
						{ newKey: () => "one-key", extra: { retryCommands } },
					);
					const { runner, registry, clock, inner, hook } = made;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					const record = await recordOf(registry, id);
					const deletion = holdNext(hook, "after");
					first.resolve(APPLIED);
					await deletion.reached;
					clock.now += 1_000;
					await inner.update(id, () => peersNow(record, clock));
					broken = true;
					await expect(runner.submit(scope, grant)).rejects.toThrow();
					deletion.gate.resolve(undefined);
					expect(await attempt).toMatchObject({ status: "applied", recordRetained: true });
					expect(calls).toEqual(["save"]);
				});
			}

			for (const [kind, wrap] of [
				["the kit's registry", (registry: IntentRegistry) => registry],
				["a registry that passes the hook on", copied],
			] as const) {
				for (const how of [
					"is pending",
					"cannot be read then",
					...(wrap === copied ? (["cannot be parsed"] as const) : []),
				] as const) {
					test(`a call that throws after its registry told of a record keeps the retry window of an applied attempt whose saved command is being deleted for that, with ${kind}, when the record ${how}`, async () => {
						const held = firstDeleteHeld();
						const [first] = timeouts();
						const made = await through(wrap, [first.promise], {
							newKey: () => "one-key",
							extra: { retryCommands: held.retryCommands },
						});
						const { runner, registry, clock, inner, hook } = made;
						const { now: start } = clock;
						const attempt = runner.submit(scope, grant);
						await made.sent(1);
						const [id] = await made.stored();
						const record = await recordOf(registry, id);
						first.resolve(APPLIED);
						await held.reached;
						clock.now += 1_000;
						const status = how === "is pending" ? "pending" : "unknown";
						const loose = peersNow({ ...record, status }, clock);
						await inner.update(id, () => (how === "cannot be parsed" ? "not a record" : loose));
						hook.after = () => {
							if (how === "cannot be read then" && wrap === copied) hook.read = fail;
							return fail();
						};
						expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
						expect(hook.read).toBeUndefined();
						held.gate.resolve(undefined);
						expect(await attempt).toMatchObject({ status: "applied" });
						await inner.update(id, () => loose);
						await foundUnknown(made, id);
						await expectBlockedFrom(made, id, start);
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
					});
				}
			}

			/**
			 * A page whose registry is `own` was reloaded, and has not submitted anything since. The attempt from
			 * before was resolved as applied, and its saved command is being deleted. `answer` is what becomes of a
			 * `begin()` once the kit's registry has answered it.
			 */
			async function reloadedWhileDeleting(
				own: typeof withOwnIds,
				answer: { with?: <T>(begun: T) => Promise<T> | T },
			) {
				const held = firstDeleteHeld();
				const { inner, store, hook } = slowStore();
				const made = setup({
					store,
					retryWindow: window,
					newKey: () => "one-key",
					answers: [httpError(0, "TIMEOUT")],
				});
				const { client, clock, registry } = made;
				const custom = own(registry);
				const start = () =>
					createSharingMutationRunner({
						client,
						registry: {
							...custom,
							begin: async (input) => {
								const begun = await custom.begin(input);
								return answer.with === undefined ? begun : answer.with(begun);
							},
						},
						now: () => clock.now,
						resolveOutcome: () => "applied",
						retryCommands: held.retryCommands,
					});
				const { now: startedAt } = clock;
				const ownId = intentOf(await start().submit(scope, grant));
				const storedId = renamed(ownId);
				const record = await recordOf(registry, storedId);
				const runner = start();
				const ended = runner.reconcile(scope, project, ownId);
				await held.reached;
				expect(await inner.entries()).toEqual([]);
				clock.now += 1_000;
				return { ...made, runner, inner, hook, record, storedId, ownId, startedAt, ended, held };
			}

			for (const [passes, own] of [
				["passes the hook on", forwardingOwnIds],
				["passes no hook on", withOwnIds],
			] as const) {
				for (const ends of ["answers", "throws"] as const) {
					test(`the first call after a reload that ${ends} only after an applied attempt was settled gives the record that it had found the retry window, with a registry that has ids of its own and ${passes}`, async () => {
						const [found, answer] = [deferred<undefined>(), deferred<undefined>()];
						const answering: Parameters<typeof reloadedWhileDeleting>[1] = {};
						const made = await reloadedWhileDeleting(own, answering);
						answering.with = async (begun) => {
							found.resolve(undefined);
							await answer.promise;
							return ends === "throws" ? fail() : begun;
						};
						const { runner, registry, clock, inner, record, storedId, startedAt } = made;
						await inner.update(storedId, () => looseUnknown(record, clock));
						const submitted = runner.submit(scope, grant).catch((error: unknown) => error);
						await found.promise;
						made.held.gate.resolve(undefined);
						expect(await made.ended).toMatchObject({ status: "applied" });
						answer.resolve(undefined);
						expect(await submitted).toMatchObject(
							ends === "throws" ? { message: "store down" } : { reason: "UNRESOLVED_INTENT" },
						);
						expect(await registry.get(storedId)).toMatchObject({
							status: "unknown",
							sentAt: startedAt,
							createdAt: startedAt + 1_000,
						});
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, storedId, startedAt);
					});
				}

				for (const [did, how] of [
					["stored", "is still pending"],
					["stored", "cannot be read"],
					["found", "is still pending"],
					["found", "cannot be read"],
				] as const) {
					test(`the first call after a reload that throws once it has ${did} a record keeps the retry window of an applied attempt whose saved command is being deleted for that, when the record ${how} then, with a registry that has ids of its own and ${passes}`, async () => {
						const answer: Parameters<typeof reloadedWhileDeleting>[1] = {};
						const made = await reloadedWhileDeleting(own, answer);
						const { runner, registry, clock, inner, hook, record, storedId, ownId, startedAt } =
							made;
						if (did === "found")
							await inner.update(storedId, () => peersNow({ ...record, status: "pending" }, clock));
						const times = async () => {
							const left = await recordOf(registry, storedId);
							await inner.update(storedId, () =>
								serializeIntentRecord({ ...left, status: "unknown" }),
							);
						};
						answer.with = async () => {
							if (how === "cannot be read") {
								await times();
								hook.read = fail;
							}
							return fail();
						};
						await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
						expect(hook.read).toBeUndefined();
						delete answer.with;
						expect(await registry.get(storedId)).toMatchObject({ sentAt: startedAt + 1_000 });
						made.held.gate.resolve(undefined);
						expect(await made.ended).toMatchObject({ status: "applied" });
						if (how === "is still pending") await times();
						expect(await runner.submit(scope, grant)).toMatchObject({
							reason: "UNRESOLVED_INTENT",
							intentId: ownId,
						});
						expect(await registry.get(storedId)).toMatchObject({
							status: "unknown",
							sentAt: startedAt,
						});
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, storedId, startedAt);
					});
				}
			}

			test("a call that throws without telling keeps the retry window of an applied attempt for a record under an id of the registry's own, also when that is gone once another call that still ran has ended, and a peer brings it back", async () => {
				const [began, answer] = [deferred<undefined>(), deferred<undefined>()];
				const answering: Parameters<typeof reloadedWhileDeleting>[1] = {};
				const made = await reloadedWhileDeleting(withOwnIds, answering);
				const { runner, registry, clock, inner, record, storedId, startedAt } = made;
				answering.with = async () => {
					began.resolve(undefined);
					await answer.promise;
					return fail();
				};
				const other = runner
					.submit(scope, { ...grant, subject: { type: "user", id: "someone-else" } })
					.catch((error: unknown) => error);
				await began.promise;
				const [[otherId]] = (await inner.entries()) as [[string, string]];
				await inner.update(otherId, () => null);
				made.held.gate.resolve(undefined);
				expect(await made.ended).toMatchObject({ status: "applied" });
				await inner.update(storedId, () => peersNow({ ...record, status: "pending" }, clock));
				answering.with = fail;
				await expect(runner.submit(scope, grant)).rejects.toThrow("store down");
				await inner.update(storedId, () => null);
				answer.resolve(undefined);
				expect(await other).toMatchObject({ message: "store down" });
				delete answering.with;
				await inner.update(storedId, () => looseUnknown(record, clock));
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				expect(await registry.get(storedId)).toMatchObject({ sentAt: startedAt });
				await expectBlockedFrom({ ...made, runner: freshRunner(made) }, storedId, startedAt);
			});

			/** An attempt was applied, and its saved command is being deleted, with the kit's own registry. */
			async function deletingWithKit(
				answers: Promise<WireMutationResult>[],
				newKey = () => "one-key",
			) {
				const held = firstDeleteHeld();
				const [first] = timeouts();
				const made = await through((registry) => registry, [first.promise, ...answers], {
					newKey,
					extra: { retryCommands: held.retryCommands },
				});
				const { runner, registry, clock } = made;
				const { now: start } = clock;
				const attempt = runner.submit(scope, grant);
				await made.sent(1);
				const [id] = await made.stored();
				const record = await recordOf(registry, id);
				first.resolve(APPLIED);
				await held.reached;
				clock.now += 1_000;
				return { ...made, attempt, start, id, record, gate: held.gate };
			}

			for (const ends of ["fails", "answers"] as const) {
				for (const status of ["unknown", "pending"] as const) {
					test(`a submission whose store ${ends} only after an applied attempt was settled keeps the retry window for the ${status} record that it had found`, async () => {
						const made = await deletingWithKit([]);
						const { runner, registry, clock, inner, hook, id, record, start } = made;
						await inner.update(id, () => peersNow({ ...record, status }, clock));
						const finding = holdNext(hook, "after");
						const submitted = runner.submit(scope, grant);
						await finding.reached;
						made.gate.resolve(undefined);
						expect(await made.attempt).toMatchObject({ status: "applied" });
						if (ends === "fails") finding.gate.reject(new Error("store down"));
						else finding.gate.resolve(undefined);
						expect(await submitted).toMatchObject(
							ends === "fails" ? { status: "unavailable" } : { reason: "UNRESOLVED_INTENT" },
						);
						// By that call itself.
						expect(await registry.get(id)).toMatchObject({
							status,
							sentAt: status === "unknown" ? start : start + 1_000,
							createdAt: start + 1_000,
						});
						await foundUnknown(made, id);
						await expectBlockedFrom(made, id, start);
						await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
					});
				}
			}

			test("a submission whose store fails while the saved command of an applied attempt is being deleted gives the record that it had found the retry window by itself", async () => {
				const made = await deletingWithKit([]);
				const { runner, registry, clock, inner, hook, id, record, start } = made;
				await inner.update(id, () => looseUnknown(record, clock));
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
				made.gate.resolve(undefined);
				expect(await made.attempt).toMatchObject({ status: "applied" });
				await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
			});

			test("a submission whose store fails only after an applied attempt was settled leaves no retry window behind when the record that it had found is gone by then", async () => {
				const [last] = timeouts();
				const made = await deletingWithKit([last.promise]);
				const { runner, clock, inner, hook, id, record, start } = made;
				await inner.update(id, () => looseUnknown(record, clock));
				const finding = holdNext(hook, "after");
				const submitted = runner.submit(scope, grant);
				await finding.reached;
				made.gate.resolve(undefined);
				expect(await made.attempt).toMatchObject({ status: "applied" });
				await inner.update(id, () => null);
				finding.gate.reject(new Error("store down"));
				expect(await submitted).toMatchObject({ status: "unavailable" });
				await expectOwnWindow(made, id, start, last);
			});

			for (const ended of [true, false]) {
				test(`a submission that found a record before an applied attempt was settled, and creates one with another key when its store runs it again, leaves no retry window behind, ${ended ? "once it has ended" : "also while it is still being sent"}`, async () => {
					const [second, last] = timeouts();
					const keys = ["one-key", "second-key"];
					const made = await deletingWithKit(
						[second.promise, last.promise],
						() => keys.shift() ?? "one-key",
					);
					const { runner, registry, client, clock, inner, hook, id, record, start } = made;
					await inner.update(id, () => looseUnknown(record, clock));
					const again = holdNext(hook, "retried");
					const submitted = runner.submit(scope, grant);
					await again.reached;
					made.gate.resolve(undefined);
					expect(await made.attempt).toMatchObject({ status: "applied" });
					await inner.update(id, () => null);
					again.gate.resolve(undefined);
					await made.sent(2);
					expect(keyOf(client.sent[1])).toBe("second-key");
					if (ended) {
						second.resolve(refusal);
						expect(await submitted).toMatchObject({ status: "not_applied" });
						return expectOwnWindow(made, id, start, last);
					}
					await inner.update(id, () => null);
					clock.now += 1_000;
					const later = runner.submit(scope, grant);
					await made.sent(3);
					expect(await registry.get(id)).toMatchObject({
						idempotencyKey: "one-key",
						sentAt: clock.now,
					});
					second.resolve(refusal);
					expect(await submitted).toMatchObject({ status: "unknown", concurrentAttempt: true });
					last.resolve(APPLIED);
					expect(await later).toMatchObject({ status: "applied" });
				});
			}

			for (const [passes, wrap] of [
				["passes the hook on", copied],
				["passes no hook on", untold],
			] as const) {
				/** As `deletingWithKit`, with a registry that throws once `throws` is set. */
				const deletingWithWrapper = async (answers: Promise<WireMutationResult>[]) => {
					const held = firstDeleteHeld();
					const [first] = timeouts();
					const state = { throws: false };
					const timedOut = Promise.reject<WireMutationResult>(httpError(0, "TIMEOUT"));
					timedOut.catch(() => undefined);
					const made = await through(
						(registry) => {
							const wrapped = wrap(registry);
							return {
								...wrapped,
								begin: async (input) => {
									const begun = await wrapped.begin(input);
									return state.throws ? fail() : begun;
								},
							};
						},
						[first.promise, timedOut, ...answers],
						{ newKey: () => "one-key", extra: { retryCommands: held.retryCommands } },
					);
					const { runner, inner, clock } = made;
					const { now: start } = clock;
					const attempt = runner.submit(scope, grant);
					await made.sent(1);
					const [id] = await made.stored();
					first.resolve(APPLIED);
					await held.reached;
					// Another command that another tab has sent, with the same key.
					const tab = createSharingMutationRunner({
						client: made.client,
						registry: made.registry,
						now: () => clock.now,
						onInvitationIssued: () => undefined,
					});
					const other = intentOf(await tab.submit(scope, invite));
					expect(other).not.toBe(id);
					const otherThrows = async () => {
						state.throws = true;
						await expect(runner.submit(scope, invite)).rejects.toThrow("store down");
						state.throws = false;
						await inner.update(other, () => null);
					};
					return { ...made, attempt, start, id, gate: held.gate, otherThrows };
				};

				test(`a call for another command that throws, and had found a record with the same key, leaves no retry window of an applied attempt behind, with a registry that ${passes}`, async () => {
					const [last] = timeouts();
					const made = await deletingWithWrapper([last.promise]);
					await made.otherThrows();
					made.gate.resolve(undefined);
					expect(await made.attempt).toMatchObject({ status: "applied" });
					await expectOwnWindow(made, made.id, made.start, last);
				});

				test(`a call for another command that throws, and had found a record with the same key, does not keep a success from deleting its own record, with a registry that ${passes}`, async () => {
					const [second] = timeouts();
					const made = await deletingWithWrapper([second.promise]);
					const later = made.runner.submit(scope, grant);
					await made.sent(3);
					await made.otherThrows();
					second.resolve(APPLIED);
					const settled = await later;
					expect(settled).toMatchObject({ status: "applied" });
					expect(settled).not.toHaveProperty("recordRetained");
					expect(await made.inner.entries()).toEqual([]);
					made.gate.resolve(undefined);
					expect(await made.attempt).toMatchObject({ status: "applied" });
				});
			}

			for (const [when, found] of [
				["before the store is read again", "a record"],
				["while the store is read again", "a record"],
				["while the store is read again", "nothing at first"],
				["before the store is read again", "no answer"],
			] as const) {
				test(`a storage fault resolved as applied, which a later attempt with its key that became one too has replaced ${when}, keeps its retry window for the record that a peer stored, when that read finds ${found}`, async () => {
					const { asked, resolution, resolveOutcome } = heldResolver();
					const [first, second] = timeouts();
					const [third] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise, third.promise], {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome,
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					const start = sentAt[0] as number;
					hook.before = fail;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "storage_fault" });
					// Only the page knows the attempt when it is resolved.
					await made.gone();
					hook.before = fail;
					const resolving = runner.reconcile(scope, project, id);
					await asked;
					// This ends the fault, while the resolver is asked about that attempt.
					expect(await runner.submit(scope, grant)).toMatchObject(inFlight);
					const { ended, told } = await readBackLate(
						made,
						() => {
							resolution.resolve("applied");
							return resolving;
						},
						async () => {
							second.resolve(APPLIED);
							expect(await sent[1]).toMatchObject({ status: "applied" });
						},
					);
					await made.send();
					const record = await recordOf(registry, id);
					const loose = looseUnknown(record, clock);
					const faults = async () => {
						hook.before = fail;
						third.reject(httpError(0, "TIMEOUT"));
						expect(await sent[2]).toMatchObject({ status: "storage_fault" });
					};
					await inner.update(id, () => (found === "a record" ? loose : null));
					if (when === "before the store is read again") {
						await faults();
						if (found === "no answer") hook.read = fail;
						told.resolve(undefined);
					} else {
						const looking = holdRead(hook, "found");
						told.resolve(undefined);
						await looking.reached;
						if (found !== "a record") {
							await inner.update(id, () => loose);
							expect(await runner.unresolved(scope, project)).toHaveLength(1);
						}
						await faults();
						looking.gate.resolve(undefined);
					}
					expect(await ended).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
					expect(hook.read).toBeUndefined();
					if (found === "no answer") expect(await inner.entries()).toEqual([]);
					else
						expect(await registry.get(id)).toMatchObject({
							status: "unknown",
							createdAt: record.createdAt,
							sentAt: start,
						});
					// The recovery of the later attempt keeps to it too.
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					expect(await registry.get(id)).toMatchObject({ status: "unknown", sentAt: start });
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, start);
					await expectBlockedFrom(made, id, start);
				});
			}

			for (const [when, tight, preserved] of [
				["in this tab and in another one", false, false],
				["also when its window is as short already", true, false],
				["also when only its own timeout can still store that", true, true],
			] as const) {
				test(`the record of a later attempt made after the clock was set back stays blocked until the clock has passed the retry of the applied one, ${when}`, async () => {
					const [first, retry] = timeouts();
					const [second] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, retry.promise, second.promise], {
						retryCommands: loggedCommands().retryCommands,
					});
					const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
					const start = sentAt[0] as number;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					clock.now = start + 900;
					const retried = runner.retry(scope, project, id);
					await until(() => client.sent.length === 2);
					await inner.update(id, () => null);
					clock.now = start + 200;
					const later = runner.submit(scope, grant);
					await until(() => client.sent.length === 3);
					const record = await recordOf(registry, id);
					expect(record).toMatchObject({ createdAt: start + 200, updatedAt: start + 200 });
					if (tight) {
						// Then only `updatedAt` is left to store.
						await inner.update(id, () =>
							serializeIntentRecord({ ...record, status: "unknown", sentAt: start }),
						);
					} else {
						second.reject(httpError(0, "TIMEOUT"));
						expect(await later).toMatchObject({ status: "unknown" });
					}
					if (preserved) hook.before = fail;
					retry.resolve(APPLIED);
					expect(await retried).toMatchObject({ status: "applied", recordRetained: true });
					if (tight) {
						expect(await registry.get(id)).toMatchObject({
							updatedAt: start + (preserved ? 200 : 900),
						});
						second.reject(httpError(0, "TIMEOUT"));
						expect(await later).toMatchObject({ status: "unknown" });
					}
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						createdAt: start + 200,
						sentAt: start,
						updatedAt: start + 900,
						attempts: 1,
					});
					for (const tab of [runner, freshRunner(made)]) {
						clock.now = start + 899;
						expect(await tab.unresolved(scope, project)).toMatchObject([
							{ intentId: id, retryBlocked: "CLOCK_ROLLBACK" },
						]);
						expect(await tab.retry(scope, project, id, { command: grant })).toMatchObject({
							reason: "CLOCK_ROLLBACK",
						});
						clock.now = start + 900;
						const [listed] = await tab.unresolved(scope, project);
						expect(listed).not.toHaveProperty("retryBlocked");
					}
					expect(client.sent).toHaveLength(3);
				});
			}

			for (const found of ["nothing", "another key", "a newer record", "no answer"] as const) {
				const keeps = found === "a newer record" || found === "no answer";
				test(`an attempt resolved as applied that hears of a record a peer changed only after a later one with its key was settled ${keeps ? "keeps its retry window" : "bounds no new one"} when the store then has ${found}`, async () => {
					const [first, second] = timeouts();
					const [last] = timeouts();
					const made = await sentRepeatedly(1, [first.promise, second.promise, last.promise], {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome: () => "applied",
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					first.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					const { ended, told } = await readBackLate(
						made,
						() => runner.reconcile(scope, project, id),
						async () => {
							second.resolve(APPLIED);
							const settled = await sent[1];
							expect(settled).toMatchObject({ status: "applied" });
							expect(settled).not.toHaveProperty("recordRetained");
						},
					);
					clock.now += 1_000;
					const newer = peersNow(record, clock);
					if (found === "a newer record") await inner.update(id, () => newer);
					if (found === "another key")
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
					if (found === "no answer") hook.read = fail;
					told.resolve(undefined);
					expect(await ended).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
					expect(hook.read).toBeUndefined();
					if (!keeps) return expectOwnWindow(made, id, sentAt[0] as number, last);
					await inner.update(id, () => newer);
					await expectBlockedFrom(made, id, sentAt[0] as number);
				});
			}

			for (const first of ["nothing", "another key"] as const) {
				test(`an attempt resolved as applied that hears of a record a peer changed only after a later one with its key was settled gives a record that a peer brings back its retry window, and holds its command again, when the store had ${first} just before that`, async () => {
					const [one, two] = timeouts();
					const made = await sentRepeatedly(1, [one.promise, two.promise], {
						retryCommands: loggedCommands().retryCommands,
						resolveOutcome: () => "applied",
					});
					const { runner, registry, clock, inner, hook, sent, sentAt, id } = made;
					one.reject(httpError(0, "TIMEOUT"));
					expect(await sent[0]).toMatchObject({ status: "unknown" });
					const record = await recordOf(registry, id);
					const { ended, told } = await readBackLate(
						made,
						() => runner.reconcile(scope, project, id),
						async () => {
							two.resolve(APPLIED);
							expect(await sent[1]).toMatchObject({ status: "applied" });
						},
					);
					clock.now += 1_000;
					if (first === "another key")
						await inner.update(id, () => peersNow(record, clock, "peer-key"));
					const looking = holdRead(hook, "found");
					told.resolve(undefined);
					await looking.reached;
					const { now: later } = clock;
					await inner.update(id, () => looseUnknown(record, clock));
					expect(await runner.unresolved(scope, project)).toHaveLength(1);
					looking.gate.resolve(undefined);
					expect(await ended).toMatchObject({ status: "unknown", code: "RESOLUTION_STALE" });
					expect(await registry.get(id)).toMatchObject({
						status: "unknown",
						createdAt: later,
						sentAt: sentAt[0],
					});
					await expectBlockedFrom({ ...made, runner: freshRunner(made) }, id, sentAt[0] as number);
					await expectBlockedFrom(made, id, sentAt[0] as number);
					await expectRetried(made, id, "one-key");
				});
			}

			test("a storage fault updated before the clock was set back stays blocked until the clock has passed that, when the undo of a submission with its key finds a record of a peer that was updated earlier", async () => {
				const activity = { active: true };
				const [first, retry] = timeouts();
				const made = await sentRepeatedly(1, [first.promise, retry.promise], {
					retryCommands: loggedCommands().retryCommands,
					isActive: () => activity.active,
				});
				const { runner, client, registry, clock, inner, hook, sent, sentAt, id } = made;
				const start = sentAt[0] as number;
				first.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				clock.now = start + 900;
				const retried = runner.retry(scope, project, id);
				await until(() => client.sent.length === 2);
				const attempt = await recordOf(registry, id);
				expect(attempt).toMatchObject({ sentAt: start, updatedAt: start + 900, attempts: 2 });
				await inner.update(id, () => null);
				clock.now = start + 200;
				const admission = holdNext(hook, "after");
				const stopped = runner.submit(scope, grant);
				await admission.reached;
				hook.before = fail;
				retry.reject(httpError(0, "TIMEOUT"));
				expect(await retried).toMatchObject({ status: "storage_fault" });
				const left = { ...attempt, status: "unknown" as const, updatedAt: start + 200 };
				await inner.update(id, () => serializeIntentRecord(left));
				activity.active = false;
				admission.gate.resolve(undefined);
				expect(await stopped).toMatchObject({ reason: "SCOPE_CHANGED" });
				activity.active = true;
				expect(await registry.get(id)).toEqual({ ...left, updatedAt: start + 900 });
				for (const tab of [runner, freshRunner(made)]) {
					clock.now = start + 899;
					expect(await tab.unresolved(scope, project)).toMatchObject([
						{ intentId: id, retryBlocked: "CLOCK_ROLLBACK" },
					]);
					expect(await tab.retry(scope, project, id, { command: grant })).toMatchObject({
						reason: "CLOCK_ROLLBACK",
					});
					clock.now = start + 900;
					const [listed] = await tab.unresolved(scope, project);
					expect(listed).not.toHaveProperty("retryBlocked");
				}
				expect(client.sent).toHaveLength(2);
			});

			test("a record left pending by an answered attempt becomes unknown when an earlier one times out, also when it has that retry window already", async () => {
				const [zero, first] = timeouts();
				const [second] = timeouts();
				// The first two are sent in the same instant.
				const made = await sentRepeatedly(
					2,
					[zero.promise, first.promise, second.promise],
					{ retryCommands: loggedCommands().retryCommands },
					0,
				);
				const { registry, clock, hook, sent, sentAt, id } = made;
				hook.before = fail;
				first.resolve(APPLIED);
				expect(await sent[1]).toMatchObject({ status: "applied", recordRetained: true });
				clock.now += 1_000;
				await made.send();
				const own = { sentAt: sentAt[0], createdAt: sentAt[2], attempts: 1 };
				expect(await registry.get(id)).toMatchObject({ ...own, status: "pending" });
				hook.before = fail;
				second.resolve(APPLIED);
				expect(await sent[2]).toMatchObject({ status: "applied", recordRetained: true });
				expect(await registry.get(id)).toMatchObject({ ...own, status: "pending" });
				zero.reject(httpError(0, "TIMEOUT"));
				expect(await sent[0]).toMatchObject({ status: "unknown" });
				expect(await registry.get(id)).toMatchObject({ ...own, status: "unknown" });
			});
		});

		describe("one key for two intents", () => {
			const newKey = () => "one-key";

			test("a saved command does not make the other intent's unsaved one count as saved", async () => {
				const { store, hook } = slowStore();
				const deleted: string[] = [];
				const { runner, registry } = setup({
					store,
					newKey,
					answers: [httpError(0, "TIMEOUT")],
					extra: {
						resolveOutcome: () => "not_applied",
						retryCommands: {
							save: () => undefined,
							load: () => undefined,
							delete: (id) => void deleted.push(id),
						},
					},
				});
				// Stored, but never confirmed, so that its command is not saved.
				hook.after = fail;
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unavailable" });
				const unsaved = (await registry.list(scope, project))[0]?.intentId as string;
				const saved = intentOf(await runner.submit(scope, other));
				for (const id of [unsaved, saved]) {
					expect(await runner.reconcile(scope, project, id)).toMatchObject({
						status: "not_applied",
					});
				}
				expect(deleted).toEqual([saved]);
			});

			test("a settled intent does not drop the command of the other one admitted meanwhile", async () => {
				const { store, hook } = slowStore();
				const { runner, client } = setup({
					store,
					newKey,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
					extra: { resolveOutcome: () => "applied" },
				});
				const settled = intentOf(await runner.submit(scope, grant));
				const admission = holdNext(hook, "after");
				const submitted = runner.submit(scope, other);
				await admission.reached;
				expect(await runner.reconcile(scope, project, settled)).toMatchObject({
					status: "applied",
				});
				admission.gate.resolve(undefined);
				const id = intentOf(await submitted);
				expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(3);
			});

			test("a release does not make the other intent's abandonment keep its command", async () => {
				const { store, hook } = slowStore();
				const { runner, registry, client } = setup({
					store,
					newKey,
					retryWindow: window,
					answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
					extra: { acknowledgeDuplicateRisk: () => true },
				});
				const id = intentOf(await runner.submit(scope, grant));
				const released = intentOf(await runner.submit(scope, other));
				await runner.abandon(scope, project, released);
				const abandoning = holdNext(hook, "before");
				const abandonment = runner.abandon(scope, project, id);
				await abandoning.reached;
				expect(await runner.release(scope, project, released)).toMatchObject({
					status: "released",
				});
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				abandoning.gate.resolve(undefined);
				expect(await abandonment).toMatchObject({ status: "abandoned" });
				await registry.transition(id, "one-key", (current) => ({ ...current, status: "unknown" }));
				expect(await runner.retry(scope, project, id)).toMatchObject({
					status: "blocked",
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
				expect(client.sent).toHaveLength(2);
			});
		});

		test("a submission is in flight while a registry of the application, which calls no hook, still answers", async () => {
			const { inner, store, hook } = slowStore();
			const { registry, client } = setup({ store, retryWindow: window });
			let asked = 0;
			const runner = createSharingMutationRunner({
				client,
				registry: {
					...registry,
					begin: ({ scope: from, ...input }) =>
						registry.begin(
							"projected" in input
								? { scope: from, projected: input.projected }
								: { scope: from, command: input.command },
						),
				},
				resolveOutcome: () => {
					asked += 1;
					return "not_applied";
				},
			});
			const admission = holdNext(hook, "after");
			const submitted = runner.submit(scope, grant);
			await admission.reached;
			const before = await inner.entries();
			const id = before[0]?.[0] as string;
			for (const call of [
				runner.retry(scope, project, id, { command: grant }),
				runner.reconcile(scope, project, id),
				runner.abandon(scope, project, id),
			])
				expect(await call).toMatchObject(inFlight);
			expect(await inner.entries()).toEqual(before);
			expect([asked, client.sent.length]).toEqual([0, 0]);
			admission.gate.resolve(undefined);
			expect(await submitted).toMatchObject({ status: "applied", intentId: id });
			expect(await runner.abandon(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
		});

		/** A runner that `pause()` stops and starts again: it is active, but not the same as before. */
		function pausable() {
			let epoch = 0;
			const extra = withActivityEpoch({} as SharingMutationRunnerOptions, () => epoch);
			return {
				extra,
				pause: () => {
					epoch += 1;
				},
			};
		}

		for (const method of ["submit", "retry"] as const) {
			test(`a ${method} paused while a recovery fails reports the change, not the fault`, async () => {
				const made = slowStore();
				const { extra, pause } = pausable();
				const { runner, client, id, lose } = await aboutToFault(made, extra);
				await lose();
				const call = () =>
					method === "submit" ? runner.submit(scope, other) : runner.retry(scope, project, id);
				made.hook.before = fail;
				expect(await call()).toEqual(faultBlocked);
				made.hook.before = () => {
					pause();
					fail();
				};
				expect(await call()).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
				expect(client.sent).toHaveLength(1);
			});
		}

		for (const method of ["submit", "retry"] as const) {
			for (const paused of [false, true]) {
				test(`a ${method} still recovering a fault while another call loses its fence and a third recovers both ${paused ? "and that is paused reports the change" : "is not sent"}`, async () => {
					const { inner, store, hook } = slowStore();
					const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
					const { extra, pause } = pausable();
					const { runner, client, clock } = setup({
						store,
						retryWindow: window,
						answers: answers.map(({ promise }) => promise),
						extra,
					});
					const page = setup({
						store: inner,
						clock,
						retryWindow: window,
						answers: [httpError(0, "TIMEOUT")],
					});
					const third = { ...grant, subject: { type: "user", id: "third" } } as const;
					const left =
						method === "retry" ? intentOf(await page.runner.submit(scope, third)) : undefined;
					const first = runner.submit(scope, grant);
					const second = runner.submit(scope, other);
					await until(() => client.sent.length === 2);
					const lose = async (index: 0 | 1, outcome: typeof first) => {
						hook.before = fail;
						answers[index].reject(httpError(0, "TIMEOUT"));
						expect(await outcome).toMatchObject({ status: "storage_fault" });
					};
					const firstIsGrant = (client.sent[0] as { role: string }).role === grant.role;
					await lose(firstIsGrant ? 0 : 1, first);
					const [gate, reached] = [deferred<undefined>(), deferred<undefined>()];
					hook.after = () => {
						reached.resolve(undefined);
						return gate.promise;
					};
					const waiting =
						left === undefined
							? runner.submit(scope, third)
							: runner.retry(scope, project, left, { command: third });
					await reached.promise;
					await lose(firstIsGrant ? 1 : 0, second);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
					for (const intent of await runner.unresolved(scope, project))
						expect(intent).not.toHaveProperty("storageFault");
					if (paused) pause();
					gate.resolve(undefined);
					expect(await waiting).toEqual(
						paused ? { status: "blocked", reason: "SCOPE_CHANGED" } : faultBlocked,
					);
					expect(client.sent).toHaveLength(2);
					expect(await inner.entries()).toHaveLength(method === "retry" ? 3 : 2);
				});
			}
		}

		test("a retry paused after the store refused its claim reports the change, not the refusal", async () => {
			const { extra, pause } = pausable();
			const { runner, client, inner, hook, id } = await unresolvedIntent(extra);
			hook.before = async () => {
				await createIntentRegistry({ store: inner }).transition(
					id,
					keyOf(client.sent[0]),
					(record) => ({ ...record, status: "abandoned" }),
				);
				hook.after = pause;
			};
			expect(await runner.retry(scope, project, id)).toEqual({
				status: "blocked",
				reason: "SCOPE_CHANGED",
				kind: "grantRole",
				intentId: id,
				intentStatus: "abandoned",
			});
			expect(client.sent).toHaveLength(1);
		});

		for (const replaced of [true, false]) {
			test(`a release reports nothing of a record ${replaced ? "replaced" : "deleted"} during its acknowledgment`, async () => {
				let during: (() => Promise<void>) | undefined;
				const { runner, store, id } = await unresolvedIntent({
					acknowledgeDuplicateRisk: async () => {
						await during?.();
						return true;
					},
				});
				expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
				during = async () => {
					await store.update(id, () => null);
					if (!replaced) return;
					const peer = createIntentRegistry({ store, newKey: () => "peer-key" });
					await peer.begin({ scope, command: grant });
				};
				expect(await runner.release(scope, project, id)).toEqual({
					status: "blocked",
					reason: "ACKNOWLEDGEMENT_REQUIRED",
				});
				const left = await store.read(id);
				expect(left === null ? null : JSON.parse(left)).toEqual(
					replaced ? expect.objectContaining({ key: "peer-key", status: "pending" }) : null,
				);
			});
		}
	});

	describe("a runner that may no longer act", () => {
		const fenced = { status: "blocked", reason: "SCOPE_CHANGED" } as const;

		/** A runner with a switch, a counted `permissions()` and an application command store. */
		function fence(
			resolution: ReturnType<OutcomeResolver> = "unknown",
			answers: WireMutationResult[] | Error[] = [httpError(0, "TIMEOUT")],
		) {
			const state: { active: boolean; onSave?: (() => Promise<void> | void) | undefined } = {
				active: true,
			};
			const { inner, store, hook, writes } = slowStore();
			const saved = new Map<string, ProjectedCommand>();
			/** The calls that reached the application's command store. */
			const calls: ("save" | "load" | "delete")[] = [];
			let reads = 0;
			let asked = 0;
			const client = scriptedClient(answers);
			const { permissions } = client;
			client.permissions = (input) => {
				reads += 1;
				return permissions(input);
			};
			const extra: Setup["extra"] = {
				isActive: () => state.active,
				resolveOutcome: () => {
					asked += 1;
					return resolution;
				},
				acknowledgeDuplicateRisk: () => true,
				retryCommands: {
					save: async (id, command) => {
						calls.push("save");
						saved.set(id, command);
						await state.onSave?.();
					},
					load: (id) => {
						calls.push("load");
						return saved.get(id);
					},
					delete: (id) => {
						calls.push("delete");
						saved.delete(id);
					},
				},
			};
			const made = setup({ client, store, retryWindow: window, extra });
			return {
				...made,
				extra,
				state,
				inner,
				hook,
				saved,
				calls,
				writes,
				reads: () => reads,
				asked: () => asked,
			};
		}

		test("every method is blocked before it reads, writes or sends anything", async () => {
			const { runner, client, state, inner, reads } = fence();
			const id = intentOf(await runner.submit(scope, grant));
			const before = await inner.entries();
			state.active = false;
			for (const call of [
				() => runner.submit(scope, grant),
				() => runner.submit(scope, { ...grant, role: "editor" }),
				() => runner.retry(scope, project, id),
				() => runner.reconcile(scope, project, id),
				() => runner.abandon(scope, project, id),
				() => runner.release(scope, project, id),
			])
				expect(await call()).toEqual(fenced);
			expect(client.sent).toHaveLength(1);
			expect(reads()).toBe(0);
			expect(await inner.entries()).toEqual(before);
		});

		test("a throwing or non-boolean isActive blocks", async () => {
			for (const isActive of [
				() => {
					throw new Error("broken");
				},
				() => "yes" as never,
			]) {
				const { runner, client } = setup({ extra: { isActive } });
				expect(await runner.submit(scope, grant)).toEqual(fenced);
				expect(client.sent).toHaveLength(0);
			}
		});

		test("a submission fenced while its command is saved leaves nothing behind", async () => {
			const { runner, client, state, inner, saved } = fence();
			state.onSave = () => {
				state.active = false;
			};
			expect(await runner.submit(scope, grant)).toEqual(fenced);
			expect(client.sent).toHaveLength(0);
			expect(await inner.entries()).toEqual([]);
			expect(saved.size).toBe(0);
			expect(await runner.unresolved(scope, project)).toEqual([]);
		});

		test("a fenced submission leaves a record another tab changed, and its saved command", async () => {
			const { runner, client, state, inner, saved } = fence();
			state.onSave = async () => {
				state.active = false;
				const [[id, text]] = (await inner.entries()) as [[string, string]];
				await createIntentRegistry({ store: inner }).transition(
					id,
					JSON.parse(text).key,
					(record) => ({ ...record, status: "abandoned" }),
				);
			};
			expect(await runner.submit(scope, grant)).toMatchObject({
				...fenced,
				intentStatus: "abandoned",
			});
			expect(client.sent).toHaveLength(0);
			expect(await inner.entries()).toHaveLength(1);
			expect(saved.size).toBe(1);
		});

		test("a fenced submission leaves a record that replaced it alone, and does not report it", async () => {
			const { runner, client, registry, state, inner, saved } = fence();
			let theirs: unknown;
			state.onSave = async () => {
				state.active = false;
				const [[id, text]] = (await inner.entries()) as [[string, string]];
				const peer = createIntentRegistry({ store: inner, newKey: () => "peer-key" });
				await peer.transition(id, JSON.parse(text).key, () => null);
				theirs = (await peer.begin({ scope, command: grant })).record;
			};
			expect(await runner.submit(scope, grant)).toEqual(fenced);
			expect(client.sent).toHaveLength(0);
			expect(theirs).toMatchObject({ idempotencyKey: "peer-key", status: "pending" });
			const { intentId } = theirs as { intentId: string };
			expect((await registry.get(intentId)) as unknown).toEqual(theirs);
			expect(saved.size).toBe(1);
		});

		for (const peer of ["nothing", "a newer claim"] as const) {
			test(`a fenced submission whose delete failed is finished later, after ${peer} by a peer`, async () => {
				const { runner, client, registry, state, inner, hook, saved } = fence();
				state.onSave = () => {
					state.active = false;
					hook.before = () => {
						throw new Error("store down");
					};
				};
				const outcome = await runner.submit(scope, grant);
				expect(outcome).toMatchObject({ ...fenced, intentStatus: "unknown" });
				const id = intentOf(outcome);
				const begun = await registry.get(id);
				expect(begun).toMatchObject({ status: "pending", attempts: 1 });
				if (peer === "a newer claim")
					await createIntentRegistry({ store: inner }).transition(
						id,
						(begun as NonNullable<typeof begun>).idempotencyKey,
						(record) => ({ ...record, attempts: 2 }),
					);
				const kept = await registry.get(id);
				state.active = true;
				state.onSave = undefined;
				// Asking about the intent finishes the undo first, and sends nothing.
				expect(await runner.reconcile(scope, project, id)).toMatchObject(
					peer === "nothing" ? { reason: "NOT_FOUND" } : { status: "unknown" },
				);
				expect(await registry.get(id)).toEqual(peer === "nothing" ? undefined : kept);
				expect(saved.size).toBe(peer === "nothing" ? 0 : 1);
				expect((await runner.unresolved(scope, project)).map((intent) => intent.status)).toEqual(
					peer === "nothing" ? [] : ["pending"],
				);
				expect(client.sent).toHaveLength(0);
			});
		}

		test("a retry fenced while its command is loaded neither asks for permissions nor claims", async () => {
			const { runner, client, clock, registry, reads, inner } = fence();
			const id = intentOf(await runner.submit(scope, grant));
			const before = await registry.get(id);
			let current = true;
			// Another page: no command in memory, so the retry loads it from the application's store.
			const reloaded = setup({
				client,
				clock,
				store: inner,
				retryWindow: window,
				extra: {
					isActive: () => current,
					retryCommands: {
						save: () => undefined,
						load: () => {
							current = false;
							return grant;
						},
						delete: () => undefined,
					},
				},
			}).runner;
			expect(await reloaded.retry(scope, project, id)).toEqual({
				...fenced,
				kind: "grantRole",
				intentId: id,
				intentStatus: "unknown",
			});
			expect(reads()).toBe(0);
			expect(client.sent).toHaveLength(1);
			expect(await registry.get(id)).toEqual(before as NonNullable<typeof before>);
		});

		test("a retry fenced while the store confirms its claim is undone, not sent", async () => {
			const { runner, client, registry, state, hook } = fence();
			const id = intentOf(await runner.submit(scope, grant));
			const before = await registry.get(id);
			hook.after = () => {
				state.active = false;
			};
			expect(await runner.retry(scope, project, id)).toEqual({
				...fenced,
				kind: "grantRole",
				intentId: id,
				intentStatus: "unknown",
			});
			expect(client.sent).toHaveLength(1);
			expect(await registry.get(id)).toEqual({
				...(before as NonNullable<typeof before>),
				attempts: 2,
			});
		});

		/** The runner of another page over the same stores: it holds no command in memory. */
		function reloaded(made: ReturnType<typeof fence>) {
			const { client, clock, store, extra } = made;
			return setup({ client, clock, store, retryWindow: window, extra }).runner;
		}

		test("a submission fenced while the store admits it never reaches the command store", async () => {
			const { runner, client, state, inner, hook, calls } = fence();
			hook.after = () => {
				state.active = false;
			};
			expect(await runner.submit(scope, grant)).toEqual(fenced);
			expect(client.sent).toHaveLength(0);
			expect(await inner.entries()).toEqual([]);
			expect(calls).toEqual([]);
		});

		test("a failed undo of a submission that was never saved asks for no delete later either", async () => {
			const { runner, state, inner, hook, calls } = fence();
			hook.after = () => {
				state.active = false;
				hook.before = () => {
					throw new Error("store down");
				};
			};
			const id = intentOf(await runner.submit(scope, grant));
			expect(await inner.entries()).toHaveLength(1);
			state.active = true;
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ reason: "NOT_FOUND" });
			expect(await inner.entries()).toEqual([]);
			expect(calls).toEqual([]);
		});

		for (const [when, recovered, ending] of [
			["its record can be read again", "read"],
			["its record cannot be read, but is deleted", "deleted"],
			["the store stays down", "down", "resolved"],
			["the store stays down, also once it is released", "down", "released"],
			["the store stays down, also once a retry applies it", "down", "retried"],
		] as const) {
			test(`a final answer for a submission never saved asks for no delete when ${when}`, async () => {
				const { runner, client, state, inner, hook, calls } = fence("not_applied", [APPLIED]);
				const fail = () => {
					throw new Error("store down");
				};
				hook.after = () => {
					state.active = false;
					hook.before = fail;
				};
				const id = intentOf(await runner.submit(scope, grant));
				state.active = true;
				// The recovery fails once more. The resolver then answers.
				hook.before = () => {
					if (recovered === "down") hook.before = fail;
					return fail();
				};
				if (recovered !== "read") hook.read = fail;
				expect(await runner.reconcile(scope, project, id)).toMatchObject({
					status: "not_applied",
					code: "RESOLVED_NOT_APPLIED",
				});
				expect(await inner.entries()).toHaveLength(recovered === "down" ? 1 : 0);
				expect(calls).toEqual([]);
				if (recovered !== "down") return;
				// The fault is over, and the record is found once the store is back. What is remembered of
				// the submission still keeps the command store from being asked.
				hook.before = undefined;
				if (ending === "resolved") {
					expect(await runner.reconcile(scope, project, id)).toMatchObject({
						status: "not_applied",
						code: "RESOLVED_NOT_APPLIED",
					});
				} else if (ending === "released") {
					expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
					expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
				} else {
					expect(await runner.retry(scope, project, id, { command: grant })).toMatchObject({
						status: "applied",
						code: "APPLIED",
					});
				}
				expect(client.sent).toHaveLength(ending === "retried" ? 1 : 0);
				expect(await inner.entries()).toEqual([]);
				expect(calls).toEqual([]);
			});
		}

		test("a key that is used again and saved this time has its command deleted", async () => {
			const made = fence("not_applied", [APPLIED]);
			const { inner, hook, calls, state, client, store, extra } = made;
			const { runner } = setup({
				client,
				store,
				extra,
				retryWindow: window,
				newKey: () => "one-key",
			});
			const fail = () => {
				throw new Error("store down");
			};
			hook.after = () => {
				state.active = false;
				hook.before = fail;
			};
			const id = intentOf(await runner.submit(scope, grant));
			state.active = true;
			hook.before = () => {
				hook.before = fail;
				fail();
			};
			hook.read = fail;
			// Resolved without storage, so it stays remembered that the key was never saved.
			expect(await runner.reconcile(scope, project, id)).toMatchObject({ status: "not_applied" });
			hook.before = undefined;
			await inner.update(id, () => null);
			expect(calls).toEqual([]);
			expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
			expect(calls).toEqual(["save", "delete"]);
		});

		for (const resolution of ["applied", "not_applied"] as const) {
			for (const [when, readable, settles] of [
				["its record could be read", true, true],
				["its record could not be read", false, true],
				["its record could not be read and the settlement fails", false, false],
			] as const) {
				test(`a fault that ends while the resolver answers "${resolution}" asks for no delete, when ${when}`, async () => {
					const answer = deferred<OutcomeResolution>();
					const { runner, client, state, inner, hook, calls, asked } = fence(answer.promise);
					const fail = () => {
						throw new Error("store down");
					};
					hook.after = () => {
						state.active = false;
						hook.before = fail;
					};
					const id = intentOf(await runner.submit(scope, grant));
					state.active = true;
					// The reconcile cannot finish the undo either, and waits for the resolver.
					hook.before = fail;
					if (!readable) hook.read = fail;
					const reconciling = runner.reconcile(scope, project, id);
					while (asked() === 0) await new Promise((resolve) => setTimeout(resolve, 1));
					expect(await inner.entries()).toHaveLength(1);
					// Another submission finishes the undo, which ends the fault.
					const other = await runner.submit(scope, { ...grant, role: "editor" });
					expect(other.status).toBe("unknown");
					expect((await inner.entries()).map(([stored]) => stored)).toEqual([intentOf(other)]);
					if (!settles) hook.before = fail;
					answer.resolve(resolution);
					// What was read is gone by now, so an answer about a stored record is out of date.
					expect(await reconciling).toMatchObject(
						readable
							? { status: "unknown", code: "RESOLUTION_STALE" }
							: { status: resolution, intentId: id },
					);
					// Only the other submission reached the command store.
					expect(calls).toEqual(["save"]);
					expect(client.sent).toHaveLength(1);
				});
			}
		}

		for (const answer of ["finds nothing", "fails"] as const) {
			test(`a retry fenced while its command store ${answer} reports the change`, async () => {
				const made = fence();
				const { runner, client, state, saved, extra, reads } = made;
				const id = intentOf(await runner.submit(scope, grant));
				saved.clear();
				const other = reloaded({
					...made,
					extra: {
						...extra,
						retryCommands: {
							save: () => undefined,
							load: async () => {
								state.active = false;
								if (answer === "fails") throw new Error("store down");
								return undefined;
							},
							delete: () => undefined,
						},
					},
				});
				expect(await other.retry(scope, project, id)).toEqual({
					...fenced,
					kind: "grantRole",
					intentId: id,
					intentStatus: "unknown",
				});
				expect(reads()).toBe(0);
				expect(client.sent).toHaveLength(1);
			});
		}

		test("a submission fenced while the store finds an existing intent remembers nothing", async () => {
			const made = fence();
			const { runner, client, state, hook, saved, calls } = made;
			const id = intentOf(await runner.submit(scope, grant));
			saved.clear();
			const other = reloaded(made);
			hook.after = () => {
				state.active = false;
			};
			expect(await other.submit(scope, grant)).toEqual(fenced);
			state.active = true;
			expect(await other.retry(scope, project, id)).toMatchObject({
				reason: "RETRY_COMMAND_UNAVAILABLE",
			});
			expect(client.sent).toHaveLength(1);
			expect(calls).toEqual(["save", "load"]);
		});

		for (const method of ["submit", "retry"] as const) {
			test(`a ${method} fenced while an earlier fault is recovered goes no further`, async () => {
				const { runner, client, registry, state, inner, hook, calls } = fence();
				const id = intentOf(await runner.submit(scope, grant));
				// A claim that is refused late, and whose undo fails before it writes anything.
				hook.after = () => {
					state.active = false;
					hook.before = () => {
						throw new Error("store down");
					};
				};
				expect(await runner.retry(scope, project, id)).toMatchObject(fenced);
				state.active = true;
				calls.length = 0;
				hook.after = () => {
					state.active = false;
				};
				const other = { ...grant, role: "editor" };
				expect(
					await (method === "submit"
						? runner.submit(scope, other)
						: runner.retry(scope, project, id)),
				).toEqual(fenced);
				// The recovery itself is finished; nothing new was admitted or claimed.
				expect(await registry.get(id)).toMatchObject({ status: "unknown", attempts: 2 });
				expect(await inner.entries()).toHaveLength(1);
				expect(calls).toEqual([]);
				expect(client.sent).toHaveLength(1);
			});
		}

		test("a retry fenced while its record is read neither loads its command nor claims", async () => {
			const made = fence();
			const { runner, client, registry, state, hook, calls, reads } = made;
			const id = intentOf(await runner.submit(scope, grant));
			const before = await registry.get(id);
			calls.length = 0;
			hook.read = () => {
				state.active = false;
			};
			expect(await reloaded(made).retry(scope, project, id)).toEqual(fenced);
			expect(calls).toEqual([]);
			expect(reads()).toBe(0);
			expect(client.sent).toHaveLength(1);
			expect(await registry.get(id)).toEqual(before as NonNullable<typeof before>);
		});

		for (const during of ["permissions are read", "the store runs its claim"] as const) {
			test(`a retry fenced while ${during} writes no claim`, async () => {
				const { runner, client, registry, state, hook, writes } = fence();
				const id = intentOf(await runner.submit(scope, grant));
				const before = await registry.get(id);
				const written = writes();
				if (during === "permissions are read") {
					const { permissions } = client;
					client.permissions = (input) => {
						state.active = false;
						return permissions(input);
					};
				} else
					hook.before = () => {
						state.active = false;
					};
				expect(await runner.retry(scope, project, id)).toEqual({
					...fenced,
					kind: "grantRole",
					intentId: id,
					intentStatus: "unknown",
				});
				expect(writes()).toBe(written);
				expect(client.sent).toHaveLength(1);
				expect(await registry.get(id)).toEqual(before as NonNullable<typeof before>);
			});
		}
	});
});

describe("after a reload", () => {
	test("pending stays blocked; retry needs a complete command (resubmit or application store)", async () => {
		const store = createMemoryIntentStore();
		const before = setup({
			store,
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
		});
		const id = intentOf(await before.runner.submit(scope, invite));
		// A new page: new runner and registry, same durable store, no command in memory.
		const after = setup({ store, client: before.client, retryWindow: { serverRetentionMs: DAY } });
		expect(await after.runner.unresolved(scope, project)).toMatchObject([
			{ intentId: id, status: "unknown" },
		]);
		expect(await after.runner.retry(scope, project, id)).toMatchObject({
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(
			await after.runner.retry(scope, project, id, {
				command: { ...invite, expiresAt: new Date("2030-05-05T05:05:05.556Z") },
			}),
		).toMatchObject({ reason: "COMMAND_MISMATCH" });
		expect(before.client.sent).toHaveLength(1);
		// Submitting the identical command again is blocked, and supplies the command for retry.
		expect(await after.runner.submit(scope, invite)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await after.runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(keyOf(before.client.sent[1])).toBe(keyOf(before.client.sent[0]));
	});

	test("retry captures the supplied command before reading storage", async () => {
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
		});
		const id = intentOf(await runner.submit(scope, invite));
		const expiresAt = new Date(invite.expiresAt);
		const options = { command: { ...invite, expiresAt } };

		expiresAt.setTime(Number.NaN);
		const invalid = runner.retry(scope, project, id, options);
		expiresAt.setTime(invite.expiresAt.getTime());
		expect(await invalid).toMatchObject({ reason: "COMMAND_MISMATCH" });
		expect(client.sent).toHaveLength(1);

		const retry = runner.retry(scope, project, id, options);
		expiresAt.setTime(0);
		options.command = { ...invite, expiresAt: new Date(1) };
		expect(await retry).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toEqual(client.sent[0]);
	});

	test("an application retry store replays the exact projected command", async () => {
		const secure = new Map<string, ProjectedCommand>();
		const retryCommands = {
			save: (id: string, command: ProjectedCommand) => void secure.set(id, command),
			load: (id: string) => structuredClone(secure.get(id)),
			delete: (id: string) => void secure.delete(id),
		};
		const store = createMemoryIntentStore();
		const before = setup({
			store,
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
			extra: { retryCommands },
		});
		const id = intentOf(await before.runner.submit(scope, invite));
		expect(secure.has(id)).toBe(true);
		const after = setup({
			store,
			client: before.client,
			retryWindow: { serverRetentionMs: DAY },
			extra: { retryCommands },
		});
		expect(await after.runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(before.client.sent[1]).toEqual(before.client.sent[0]);
		expect(secure.size).toBe(0);
	});
});

describe("resolution, abandon and release", () => {
	test("the resolver settles applied / not_applied; anything else stays unknown", async () => {
		const answers = ["unknown", "yes", "throw", "not_applied", "applied"];
		const resolveOutcome = () => {
			const answer = answers.shift();
			if (answer === "throw") throw new Error("resolver down");
			return answer as never;
		};
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
			extra: { resolveOutcome },
		});
		const id = intentOf(await runner.submit(scope, grant));
		for (let index = 0; index < 3; index += 1) {
			expect(await runner.reconcile(scope, project, id)).toMatchObject({
				status: "unknown",
				code: "UNRESOLVED",
			});
		}
		expect(await runner.reconcile(scope, project, id)).toMatchObject({
			status: "not_applied",
			code: "RESOLVED_NOT_APPLIED",
		});
		const id2 = intentOf(await runner.submit(scope, grant));
		expect(await runner.reconcile(scope, project, id2)).toMatchObject({
			status: "applied",
			code: "RESOLVED_APPLIED",
		});
		expect(client.sent).toHaveLength(2);
		const none = setup({ answers: [httpError(0, "TIMEOUT")] });
		const id3 = intentOf(await none.runner.submit(scope, grant));
		expect(await none.runner.reconcile(scope, project, id3)).toMatchObject({
			reason: "RESOLVER_MISSING",
		});
	});

	test("abandon keeps blocking; release needs a literal true acknowledgement", async () => {
		const acks: unknown[] = [false, "true", true];
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
			extra: { acknowledgeDuplicateRisk: () => acks.shift() as boolean },
		});
		const id = intentOf(await runner.submit(scope, grant));
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
		expect(await runner.submit(scope, grant)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(await runner.unresolved(scope, project)).toMatchObject([{ status: "abandoned" }]);
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(client.sent).toHaveLength(1);
		expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
	});

	test("without an acknowledger, an abandoned intent can never be released", async () => {
		const { runner, client } = setup({ answers: [httpError(0, "TIMEOUT")] });
		const id = intentOf(await runner.submit(scope, grant));
		await runner.abandon(scope, project, id);
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
		expect(client.sent).toHaveLength(1);
	});
});

describe("invitations", () => {
	test("the token goes to the callback once; outcomes never contain it; copy is one-time", async () => {
		const handed: unknown[] = [];
		const copies: number[] = [];
		const { runner } = setup({
			answers: [
				{
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				},
			],
			extra: {
				onInvitationIssued: (issued) => {
					handed.push(issued);
					return { copyLink: () => void copies.push(1) };
				},
			},
		});
		const outcome = await runner.submit(scope, invite);
		expect(handed).toEqual([{ resource: project, invitationId: "inv_1", token: "tok_SECRET" }]);
		expect(JSON.stringify(outcome).includes("tok_SECRET")).toBe(false);
		if (outcome.status !== "applied" || outcome.invitation?.delivery !== "copy_available")
			throw new Error("copy");
		expect(await outcome.invitation.copyLink()).toBe(true);
		expect(await outcome.invitation.copyLink()).toBe(false);
		expect(copies).toEqual([1]);
	});

	test("a throwing callback keeps the applied result and settles the intent", async () => {
		const changed: unknown[] = [];
		const { runner, client } = setup({
			answers: [
				{
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "t" },
				},
			],
			extra: {
				onInvitationIssued: () => {
					throw new Error("mailer down");
				},
				onChanged: () => {
					changed.push(1);
					throw new Error("cache hook broken");
				},
			},
		});
		expect(await runner.submit(scope, invite)).toMatchObject({
			status: "applied",
			code: "APPLIED",
			invitation: { delivery: "failed", invitationId: "inv_1" },
		});
		expect(changed).toEqual([1]);
		expect(await runner.unresolved(scope, project)).toEqual([]);
		expect(client.sent).toHaveLength(1);
	});

	test("ALREADY_APPLIED for an invitation reports a lost token, never a link", async () => {
		const handed: unknown[] = [];
		const { runner } = setup({
			answers: [httpError(0, "TIMEOUT"), ALREADY],
			retryWindow: { serverRetentionMs: DAY },
			extra: { onInvitationIssued: (issued) => void handed.push(issued) },
		});
		const id = intentOf(await runner.submit(scope, invite));
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
			invitation: { delivery: "token_lost" },
		});
		expect(handed).toEqual([]);
	});

	test("a settle that cannot be written still reports applied, and keeps blocking", async () => {
		const inner = createMemoryIntentStore();
		let failWrites = false;
		const store: IntentStore = {
			durability: "memory",
			update: (id, change) => {
				if (failWrites) return Promise.reject(new Error("disk full"));
				return inner.update(id, change);
			},
			read: (id) => inner.read(id),
			entries: () => inner.entries(),
		};
		const pending = deferred<WireMutationResult>();
		const { runner, client } = setup({ store, answers: [pending.promise] });
		const running = runner.submit(scope, grant);
		while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		failWrites = true;
		pending.resolve(APPLIED);
		expect(await running).toMatchObject({ status: "applied", recordRetained: true });
		failWrites = false;
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
		expect(client.sent).toHaveLength(1);
	});
});
