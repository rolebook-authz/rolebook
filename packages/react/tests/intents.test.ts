import { describe, expect, test } from "bun:test";
import { SharingKitUnavailableError } from "../src/core/errors.js";
import {
	createMemoryIntentStore,
	createWebStorageIntentStore,
	type IntentStore,
} from "../src/core/intent-store.js";
import {
	createIntentRegistry,
	type IntentRecord,
	requiredHorizonFrom,
	retryBlock,
	serializeIntentRecord,
	withAdmissionHook,
	withPreserveGuard,
} from "../src/core/intents.js";
import {
	createSharingMutationRunner,
	type RetryCommandStore,
	type SharingMutationRunnerOptions,
} from "../src/core/mutations.js";
import type { ProjectedCommand } from "../src/core/projection.js";
import {
	ALREADY,
	deferred,
	httpError,
	mapStorage,
	project,
	scope,
	scriptedClient,
	sharedLocks,
	withoutGlobal,
} from "./helpers.js";

const invite = {
	kind: "issueInvitation",
	resource: project,
	recipient: { type: "email", email: "secret.person@example.test" },
	role: "viewer",
	expiresAt: new Date("2030-05-05T05:05:05.555Z"),
} as const;
const grant = {
	kind: "grantRole",
	resource: project,
	subject: { type: "user", id: "editor" },
	role: "viewer",
};

async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof SharingKitUnavailableError) return error.code;
		throw error;
	}
	throw new Error("expected a rejection");
}

/** Two "tabs": separate store objects over one localStorage and one lock manager. */
function twoTabs() {
	const storage = mapStorage();
	const locks = sharedLocks();
	const tab = () => createWebStorageIntentStore({ storage, locks });
	return { storage, locks, a: tab(), b: tab() };
}

describe("atomic admission across independently constructed registries", () => {
	test("memory store: two registries, concurrent begin, exactly one admission and one key", async () => {
		const store = createMemoryIntentStore();
		let n = 0;
		const a = createIntentRegistry({ store, newKey: () => `key-a-${++n}` });
		const b = createIntentRegistry({ store, newKey: () => `key-b-${++n}` });
		const results = await Promise.all([
			a.begin({ scope, command: grant }),
			b.begin({ scope, command: grant }),
		]);
		expect(results.filter((result) => result.admitted)).toHaveLength(1);
		expect(new Set(results.map((result) => result.record.idempotencyKey)).size).toBe(1);
		expect(results[0].record.intentId).toBe(results[1].record.intentId);
	});

	test("Web Storage + Web Locks: two tabs, ten concurrent begins, one admission", async () => {
		const { a, b, storage, locks } = twoTabs();
		let n = 0;
		const registries = Array.from({ length: 10 }, (_, index) =>
			createIntentRegistry({ store: index % 2 === 0 ? a : b, newKey: () => `key-${++n}` }),
		);
		const results = await Promise.all(
			registries.map((registry) => registry.begin({ scope, command: grant })),
		);
		expect(results.filter((result) => result.admitted)).toHaveLength(1);
		const keys = new Set(results.map((result) => result.record.idempotencyKey));
		expect(keys.size).toBe(1);
		expect(storage.values.size).toBe(1);
		// Every admission went through the lock.
		expect(locks.granted.length).toBe(10);
		// All ten minted a key; nine were discarded without being stored.
		expect(n).toBe(10);
	});

	test("negative control: a store without serialization admits both (why atomicity is required)", async () => {
		const values = new Map<string, string>();
		const racy: IntentStore = {
			durability: "durable",
			async update(id, change) {
				const current = values.get(id) ?? null;
				await new Promise((resolve) => setTimeout(resolve, 1));
				const next = change(current);
				if (typeof next === "string") values.set(id, next);
				return values.get(id) ?? null;
			},
			async read(id) {
				return values.get(id) ?? null;
			},
			async entries() {
				return [...values];
			},
		};
		let n = 0;
		const a = createIntentRegistry({ store: racy, newKey: () => `key-${++n}` });
		const b = createIntentRegistry({ store: racy, newKey: () => `key-${++n}` });
		const results = await Promise.all([
			a.begin({ scope, command: grant }),
			b.begin({ scope, command: grant }),
		]);
		// Both observed "absent": the interleaving the real stores must exclude is reachable.
		expect(results.filter((result) => result.admitted).length).toBeGreaterThan(0);
		expect(results[0].record.idempotencyKey).not.toBe(results[1].record.idempotencyKey);
	});

	test("a store that runs change twice cannot admit twice (compare and verify)", async () => {
		const values = new Map<string, string>();
		const twice: IntentStore = {
			durability: "durable",
			async update(id, change) {
				change(values.get(id) ?? null);
				// Another writer lands between attempts, then the store retries.
				values.set(id, values.get(id) ?? "");
				const next = change(values.get(id) ?? null);
				if (typeof next === "string") values.set(id, next);
				return values.get(id) ?? null;
			},
			async read(id) {
				return values.get(id) ?? null;
			},
			async entries() {
				return [...values];
			},
		};
		const registry = createIntentRegistry({ store: twice, newKey: () => "k" });
		expect(await rejection(registry.begin({ scope, command: grant }))).toBe("STORAGE_UNAVAILABLE");
	});
});

/**
 * A store over one map whose `update` runs `change` once, lets `between` act as a concurrent
 * writer, then runs `change` again and commits only that last answer (an optimistic store retrying
 * after a conflict). Atomic in the contract's sense: only the committed run's read is current.
 */
function retryingStore(between: (values: Map<string, string>) => void) {
	const values = new Map<string, string>();
	let first = true;
	const store: IntentStore = {
		durability: "durable",
		async update(id, change) {
			if (first) {
				first = false;
				change(values.get(id) ?? null);
				between(values);
			}
			const next = change(values.get(id) ?? null);
			if (next === null) values.delete(id);
			else if (next !== undefined) values.set(id, next);
			return values.get(id) ?? null;
		},
		async read(id) {
			return values.get(id) ?? null;
		},
		async entries() {
			return [...values];
		},
	};
	return { store, values };
}

describe("admission is the committed creation, not identical bytes", () => {
	const fixedClock = () => 1_700_000_000_000;

	test("same key and clock, two registries over one memory store: exactly one admission", async () => {
		const store = createMemoryIntentStore();
		const options = { store, newKey: () => "same-key", now: fixedClock };
		const a = createIntentRegistry(options);
		const b = createIntentRegistry(options);
		const results = await Promise.all([
			a.begin({ scope, command: grant }),
			b.begin({ scope, command: grant }),
		]);
		expect(results.filter((result) => result.admitted)).toHaveLength(1);
		// Both saw byte-identical records: identity alone could not have told them apart.
		const [first, second] = results;
		expect(serializeIntentRecord(first.record)).toBe(serializeIntentRecord(second.record));
		// What is stored is exactly the admitted record.
		const admitted = results.find((result) => result.admitted);
		expect(await store.read(first.record.intentId)).toBe(
			serializeIntentRecord(admitted?.record as IntentRecord),
		);
		// A later identical begin with the same key and clock is not admitted either.
		expect((await a.begin({ scope, command: grant })).admitted).toBe(false);
	});

	test("same key and clock, two tabs over Web Storage + Web Locks: exactly one admission", async () => {
		const { a, b, storage } = twoTabs();
		const registries = Array.from({ length: 6 }, (_, index) =>
			createIntentRegistry({
				store: index % 2 === 0 ? a : b,
				newKey: () => "same-key",
				now: fixedClock,
			}),
		);
		const results = await Promise.all(
			registries.map((registry) => registry.begin({ scope, command: grant })),
		);
		expect(results.filter((result) => result.admitted)).toHaveLength(1);
		expect(storage.values.size).toBe(1);
		const [stored] = [...storage.values.values()];
		const admitted = results.find((result) => result.admitted);
		expect(stored).toBe(serializeIntentRecord(admitted?.record as IntentRecord));
	});

	test("a retried callback that finds a peer's identical bytes is not an admission", async () => {
		// The bytes a peer with the same key and clock writes, learned from a throwaway store.
		const probe = await createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "same-key",
			now: fixedClock,
		}).begin({ scope, command: grant });
		const peer = serializeIntentRecord(probe.record);
		// The first run saw absence, but its write lost a conflict to that peer; the retry sees it.
		const { store, values } = retryingStore((map) => map.set(probe.record.intentId, peer));
		const result = await createIntentRegistry({
			store,
			newKey: () => "same-key",
			now: fixedClock,
		}).begin({ scope, command: grant });
		expect(result.admitted).toBe(false);
		expect(values.get(probe.record.intentId)).toBe(peer);
		expect(serializeIntentRecord(result.record)).toBe(peer);
	});

	test("a retried callback that finds absence on its committed run admits", async () => {
		const other = createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "peer-key",
			now: fixedClock,
		});
		const peer = await other.begin({ scope, command: grant });
		const { store, values } = retryingStore((map) => map.delete(peer.record.intentId));
		// The first run sees the peer's record; the peer's record is then settled (deleted).
		values.set(peer.record.intentId, serializeIntentRecord(peer.record));
		const result = await createIntentRegistry({
			store,
			newKey: () => "own-key",
			now: fixedClock,
		}).begin({ scope, command: grant });
		expect(result.admitted).toBe(true);
		expect(result.record.idempotencyKey).toBe("own-key");
		expect(values.get(peer.record.intentId)).toBe(serializeIntentRecord(result.record));
	});

	test("a store that reports creation but persisted other bytes admits nobody", async () => {
		const values = new Map<string, string>();
		let foreign: string | undefined;
		const lossy: IntentStore = {
			durability: "durable",
			async update(id, change) {
				const next = change(values.get(id) ?? null);
				// The write is acknowledged, but a non-cooperating writer's record is what persisted.
				if (typeof next === "string") values.set(id, foreign ?? next);
				return values.get(id) ?? null;
			},
			async read(id) {
				return values.get(id) ?? null;
			},
			async entries() {
				return [...values];
			},
		};
		const probe = await createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "foreign-key",
			now: fixedClock,
		}).begin({ scope, command: grant });
		foreign = serializeIntentRecord(probe.record);
		const result = await createIntentRegistry({
			store: lossy,
			newKey: () => "own-key",
			now: fixedClock,
		}).begin({ scope, command: grant });
		expect(result.admitted).toBe(false);
		expect(result.record.idempotencyKey).toBe("foreign-key");
	});

	test("transition reports `changed` from the committed run only", async () => {
		const seed = await createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "k",
			now: fixedClock,
		}).begin({ scope, command: grant });
		const id = seed.record.intentId;
		const bumped = serializeIntentRecord({ ...seed.record, attempts: 2 });
		const { store, values } = retryingStore((map) => map.set(id, bumped));
		values.set(id, serializeIntentRecord(seed.record));
		const registry = createIntentRegistry({ store, now: fixedClock });
		const result = await registry.transition(id, "k", (current) =>
			current.attempts === 1 ? null : undefined,
		);
		// The first run would have deleted; the committed run saw another attempt and kept it.
		expect(result.changed).toBe(false);
		expect(result.record?.attempts).toBe(2);
		expect(values.get(id)).toBe(bumped);
	});
});

describe("a retry window that the admission hook makes stricter", () => {
	const command = invite;
	const at = 1_000_000;
	const registryOver = (store: IntentStore) =>
		createIntentRegistry({
			store,
			now: () => at,
			newKey: () => "one-key",
			retryWindow: { serverRetentionMs: 5_000 },
		});
	const stricter = { sentAt: at - 1_000, retentionMs: 4_000 };

	test("is what is stored, compared and answered", async () => {
		const store = createMemoryIntentStore();
		const begun = await registryOver(store).begin(
			withAdmissionHook({ scope, command }, (_id, creating, _key, _existing, candidate) =>
				creating && candidate !== undefined ? { ...candidate, ...stricter } : undefined,
			),
		);
		expect(begun).toMatchObject({
			admitted: true,
			record: { ...stricter, status: "pending", createdAt: at, updatedAt: at, attempts: 1 },
		});
		expect(await store.read(begun.record.intentId)).toBe(serializeIntentRecord(begun.record));
	});

	test("counts only for the last run of the store callback", async () => {
		const inner = createMemoryIntentStore();
		// An optimistic store, whose first write loses.
		const store: IntentStore = {
			...inner,
			update: async (id, change) => {
				change(await inner.read(id));
				return inner.update(id, change);
			},
		};
		let runs = 0;
		const begun = await registryOver(store).begin(
			withAdmissionHook({ scope, command }, (_id, _creating, _key, _existing, candidate) => {
				runs += 1;
				return runs === 1 && candidate !== undefined ? { ...candidate, ...stricter } : undefined;
			}),
		);
		expect(runs).toBe(2);
		expect(begun).toMatchObject({ admitted: true, record: { sentAt: at, retentionMs: 5_000 } });
	});

	test("changes nothing of a record that is there already", async () => {
		const store = createMemoryIntentStore();
		const first = await registryOver(store).begin({ scope, command });
		const again = await registryOver(store).begin(
			withAdmissionHook({ scope, command }, () => ({ ...first.record, ...stricter })),
		);
		expect(again).toMatchObject({ admitted: false, record: { sentAt: at, retentionMs: 5_000 } });
		expect(await store.read(first.record.intentId)).toBe(serializeIntentRecord(first.record));
	});
});

describe("abandon applies only to the intent it was asked about", () => {
	/** One update's interleavings: on arrival, before `change` runs, between two runs, after commit. */
	interface Interleaving {
		arrived?: () => Promise<void>;
		before?: () => void;
		between?: () => void;
		committed?: () => Promise<void>;
		/** Report what is stored after `committed`, not what this update wrote. */
		readBack?: boolean;
	}

	/** A runner with one unresolved intent, over an optimistic store whose next update can be raced. */
	async function unresolvedIntent(
		laterAnswers: Parameters<typeof scriptedClient>[0] = [],
		retryCommands?: RetryCommandStore,
	) {
		const values = new Map<string, string>();
		let race: Interleaving = {};
		const store: IntentStore = {
			durability: "durable",
			async update(id, change) {
				const { arrived, before, between, committed, readBack } = race;
				race = {};
				if (arrived !== undefined) await arrived();
				before?.();
				if (between !== undefined) {
					change(values.get(id) ?? null);
					between();
				}
				const next = change(values.get(id) ?? null);
				if (next === null) values.delete(id);
				else if (next !== undefined) values.set(id, next);
				const stored = values.get(id) ?? null;
				await committed?.();
				return readBack ? (values.get(id) ?? null) : stored;
			},
			async read(id) {
				return values.get(id) ?? null;
			},
			async entries() {
				return [...values];
			},
		};
		const client = scriptedClient([httpError(0, "TIMEOUT"), ...laterAnswers]);
		const now = () => 1_700_000_000_000;
		let n = 0;
		const registry = createIntentRegistry({
			store,
			newKey: () => `key-${++n}`,
			now,
			retryWindow: { serverRetentionMs: 86_400_000 },
		});
		/** Another page over the same storage, holding no command yet. */
		const openTab = (extra: Partial<SharingMutationRunnerOptions> = {}) =>
			createSharingMutationRunner({
				client,
				registry,
				now,
				acknowledgeDuplicateRisk: () => true,
				...(retryCommands === undefined ? {} : { retryCommands }),
				...extra,
			});
		const runner = openTab();
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "unknown" });
		const [original] = await registry.list(scope, project);
		if (original === undefined) throw new Error("expected an unresolved intent");
		return {
			client,
			openTab,
			original,
			registry,
			runner,
			values,
			/** Race the next update, whichever call makes it. */
			raceNext(next: Interleaving) {
				race = next;
			},
			abandonDuring(next: Interleaving) {
				race = next;
				return runner.abandon(scope, project, original.intentId);
			},
			/**
			 * Submit again, or run `call`, holding its first update's answer back once committed, or
			 * holding that update back when it arrives.
			 */
			async holdAnswer(
				call = () => runner.submit(scope, grant),
				phase: "arrived" | "committed" = "committed",
			) {
				const observed = Promise.withResolvers<undefined>();
				const held = Promise.withResolvers<undefined>();
				race = {
					[phase]: () => {
						observed.resolve(undefined);
						return held.promise;
					},
				};
				const outcome = call();
				await observed.promise;
				return {
					resume() {
						held.resolve(undefined);
						return outcome;
					},
				};
			},
			/** A peer releases the abandoned intent and admits the same command; returns the new key. */
			async replaceFromPeer() {
				const released = await registry.transition(
					original.intentId,
					original.idempotencyKey,
					(current) => (current.status === "abandoned" ? null : undefined),
				);
				expect(released.changed).toBe(true);
				const peer = await registry.begin({ scope, command: grant });
				expect(peer.admitted).toBe(true);
				expect(peer.record.idempotencyKey).not.toBe(original.idempotencyKey);
				return peer.record.idempotencyKey;
			},
		};
	}

	for (const phase of ["before", "between"] as const) {
		const when = phase === "before" ? "before the update" : "between two runs of the update";

		test(`a replacement written ${when} is NOT_FOUND and stays retryable`, async () => {
			const { abandonDuring, client, original, runner, values } = await unresolvedIntent();
			const replacement = serializeIntentRecord({
				...original,
				idempotencyKey: "replacement-key",
				status: "pending",
			});
			const outcome = await abandonDuring({
				[phase]: () => values.set(original.intentId, replacement),
			});
			// Exact: nothing about the replacement is reported.
			expect(outcome).toEqual({ status: "blocked", reason: "NOT_FOUND" });
			expect(values.get(original.intentId)).toBe(replacement);
			// No command is supplied, so this needs the one the page still holds.
			expect(await runner.retry(scope, project, original.intentId)).toMatchObject({
				status: "applied",
			});
			expect(client.sent).toHaveLength(2);
			expect(client.sent[1]).toMatchObject({ idempotencyKey: "replacement-key" });
		});

		test(`an intent settled ${when} is NOT_FOUND`, async () => {
			const { abandonDuring, original, values } = await unresolvedIntent();
			const outcome = await abandonDuring({ [phase]: () => values.delete(original.intentId) });
			expect(outcome).toEqual({ status: "blocked", reason: "NOT_FOUND" });
			expect(values.size).toBe(0);
		});

		test(`the same key changed ${when} is still abandoned`, async () => {
			const { abandonDuring, original, registry, values } = await unresolvedIntent();
			const outcome = await abandonDuring({
				[phase]: () =>
					values.set(original.intentId, serializeIntentRecord({ ...original, attempts: 2 })),
			});
			expect(outcome).toEqual({
				status: "abandoned",
				kind: "grantRole",
				intentId: original.intentId,
			});
			expect(await registry.get(original.intentId)).toMatchObject({
				idempotencyKey: original.idempotencyKey,
				status: "abandoned",
				attempts: 2,
			});
		});
	}

	test("a replacement admitted here after the commit keeps its command", async () => {
		const { abandonDuring, client, original, runner, values } = await unresolvedIntent([
			httpError(0, "TIMEOUT"),
		]);
		const outcome = await abandonDuring({
			committed: async () => {
				// Another tab releases the abandoned intent; this page submits the command again.
				values.delete(original.intentId);
				expect(await runner.submit(scope, grant)).toMatchObject({ status: "unknown" });
			},
		});
		expect(outcome).toMatchObject({ status: "abandoned" });
		expect(await runner.retry(scope, project, original.intentId)).toMatchObject({
			status: "applied",
		});
		expect(client.sent).toHaveLength(3);
		expect(client.sent[2]).toMatchObject({ idempotencyKey: "key-2" });
	});

	test("a replacement admitted by a peer and submitted again here keeps its command", async () => {
		const { abandonDuring, client, original, registry, runner } = await unresolvedIntent();
		const outcome = await abandonDuring({
			committed: async () => {
				// A peer releases the abandoned intent and admits the same command under a new key.
				const released = await registry.transition(
					original.intentId,
					original.idempotencyKey,
					(current) => (current.status === "abandoned" ? null : undefined),
				);
				expect(released.changed).toBe(true);
				const peer = await registry.begin({ scope, command: grant });
				expect(peer).toMatchObject({ admitted: true, record: { idempotencyKey: "key-2" } });
				// This page submits the command again before `abandon` returns.
				expect(await runner.submit(scope, grant)).toMatchObject({
					status: "blocked",
					reason: "UNRESOLVED_INTENT",
				});
			},
		});
		expect(outcome).toMatchObject({ status: "abandoned" });
		expect(await registry.get(original.intentId)).toMatchObject({ idempotencyKey: "key-2" });
		expect(await runner.retry(scope, project, original.intentId)).toMatchObject({
			status: "applied",
		});
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toMatchObject({ idempotencyKey: "key-2" });
	});

	for (const observed of ["abandoned", "pending"] as const) {
		test(`a delayed submission that saw the original ${observed} leaves the replacement its command`, async () => {
			const intent = await unresolvedIntent();
			const { client, original, registry, runner, values } = intent;
			let delayed: Awaited<ReturnType<typeof intent.holdAnswer>> | undefined;
			if (observed === "pending") {
				values.set(original.intentId, serializeIntentRecord({ ...original, status: "pending" }));
				delayed = await intent.holdAnswer();
			}
			let replacementKey: string | undefined;
			const outcome = await intent.abandonDuring({
				committed: async () => {
					expect(await registry.get(original.intentId)).toMatchObject({
						idempotencyKey: original.idempotencyKey,
						status: "abandoned",
					});
					delayed ??= await intent.holdAnswer();
					replacementKey = await intent.replaceFromPeer();
					// This submission sees the replacement and is answered first.
					expect(await runner.submit(scope, grant)).toMatchObject({
						status: "blocked",
						reason: "UNRESOLVED_INTENT",
					});
					// The older submission is answered next, about the original; `abandon` returns last.
					expect(await delayed.resume()).toMatchObject({
						status: "blocked",
						reason: observed === "abandoned" ? "ABANDONED_NEEDS_RESOLUTION" : "UNRESOLVED_INTENT",
					});
				},
			});
			expect(outcome).toMatchObject({ status: "abandoned" });
			expect(await runner.retry(scope, project, original.intentId)).toMatchObject({
				status: "applied",
			});
			expect(client.sent).toHaveLength(2);
			expect(client.sent[1]).toMatchObject({ idempotencyKey: replacementKey });
		});
	}

	/** An application retry store, with the entries it holds. */
	function retryStore() {
		const entries = new Map<string, ProjectedCommand>();
		const store: RetryCommandStore = {
			save: (id, command) => void entries.set(id, command),
			load: (id) => structuredClone(entries.get(id)),
			delete: (id) => void entries.delete(id),
		};
		return { entries, store };
	}

	for (const stored of [false, true]) {
		const where = stored ? "in page and in the retry store" : "in page";

		test(`a delayed release leaves the replacement its command ${where}`, async () => {
			const { entries, store } = retryStore();
			const intent = await unresolvedIntent([], stored ? store : undefined);
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			expect(await runner.abandon(scope, project, intentId)).toMatchObject({
				status: "abandoned",
			});
			const release = await intent.holdAnswer(() => runner.release(scope, project, intentId));
			// The release is committed but not yet answered: a peer admits the command again.
			const peer = await registry.begin({ scope, command: grant });
			expect(peer.admitted).toBe(true);
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await release.resume()).toMatchObject({ status: "released" });
			expect(entries.has(intentId)).toBe(stored);
			expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
			expect(client.sent).toHaveLength(2);
			expect(client.sent[1]).toMatchObject({ idempotencyKey: peer.record.idempotencyKey });
		});
	}

	test("a delayed submission answered after abandon does not hold the abandoned key", async () => {
		const intent = await unresolvedIntent();
		const { client, original, registry, runner } = intent;
		const { intentId } = original;
		const replace = async (key: string) => {
			const released = await registry.transition(intentId, key, () => null);
			expect(released.changed).toBe(true);
			const peer = await registry.begin({ scope, command: grant });
			expect(peer.admitted).toBe(true);
			return peer.record.idempotencyKey;
		};
		const delayed = await intent.holdAnswer();
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		// The replacement is submitted and abandoned here, so no key is left to hold the command for.
		const second = await replace(original.idempotencyKey);
		expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		await replace(second);
		expect(await runner.retry(scope, project, intentId)).toMatchObject({
			status: "blocked",
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(1);
	});

	for (const resubmitted of [true, false]) {
		const how = resubmitted ? "submitted again here" : "held only in the retry store";

		test(`a late settlement leaves a replacement ${how} its command`, async () => {
			const { entries, store } = retryStore();
			const answer = deferred<typeof ALREADY>();
			const intent = await unresolvedIntent([answer.promise], store);
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			const late = runner.retry(scope, project, intentId);
			while (client.sent.length < 2) await Bun.sleep(0);
			// A peer settles the original and admits the command again before the answer arrives.
			const settled = await registry.transition(intentId, original.idempotencyKey, () => null);
			expect(settled.changed).toBe(true);
			const peer = await registry.begin({ scope, command: grant });
			expect(peer.admitted).toBe(true);
			if (resubmitted) {
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "IN_FLIGHT" });
			}
			answer.resolve(ALREADY);
			expect(await late).toMatchObject({ status: "applied", code: "ALREADY_APPLIED" });
			expect(entries.has(intentId)).toBe(true);
			// Without the stored copy, only the command held in the page is left to send.
			if (resubmitted) entries.clear();
			expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
			expect(client.sent).toHaveLength(3);
			expect(client.sent[2]).toMatchObject({ idempotencyKey: peer.record.idempotencyKey });
		});
	}

	test("a key settled by a peer does not outlive the replacement submitted here", async () => {
		const { entries, store } = retryStore();
		const { client, original, registry, runner } = await unresolvedIntent([], store);
		const { intentId } = original;
		expect(entries.has(intentId)).toBe(true);
		// A peer settles the original directly in storage; this runner never retires its key.
		const settled = await registry.transition(intentId, original.idempotencyKey, () => null);
		expect(settled.changed).toBe(true);
		// The command is admitted here under a new key, applied and settled.
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied", code: "APPLIED" });
		expect(client.sent[1]).toMatchObject({ idempotencyKey: "key-2" });
		expect(entries.has(intentId)).toBe(false);
		// Nothing is held for an intent only a peer admitted.
		const peer = await registry.begin({ scope, command: grant });
		expect(peer).toMatchObject({ admitted: true, record: { idempotencyKey: "key-3" } });
		expect(await runner.retry(scope, project, intentId)).toMatchObject({
			status: "blocked",
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(2);
	});

	test("a delayed release keeps the command of the same key restored meanwhile", async () => {
		const { entries, store } = retryStore();
		const intent = await unresolvedIntent([ALREADY], store);
		const { client, original, registry, runner } = intent;
		const { intentId } = original;
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		const release = await intent.holdAnswer(() => runner.release(scope, project, intentId));
		// The release is committed but not yet answered: another tab's request under the same key times
		// out and restores it, and the command is submitted again here.
		expect(await registry.preserve(original, original.updatedAt)).toMatchObject({
			record: { idempotencyKey: original.idempotencyKey, status: "unknown" },
		});
		expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await release.resume()).toMatchObject({ status: "released" });
		expect(entries.has(intentId)).toBe(true);
		// Without the stored copy, only the command held in the page is left to send.
		entries.clear();
		expect(await runner.retry(scope, project, intentId)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toMatchObject({ idempotencyKey: original.idempotencyKey });
	});

	for (const answered of ["before", "after"] as const) {
		test(`a submission older than the release and answered ${answered} it holds nothing`, async () => {
			const { entries, store } = retryStore();
			const intent = await unresolvedIntent([], store);
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			const delayed = await intent.holdAnswer();
			// A peer abandons the intent, so only the release here can retire its key.
			const abandoned = await registry.transition(intentId, original.idempotencyKey, (current) => ({
				...current,
				status: "abandoned",
			}));
			expect(abandoned.changed).toBe(true);
			const release = await intent.holdAnswer(() => runner.release(scope, project, intentId));
			if (answered === "before") {
				expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect(await release.resume()).toMatchObject({ status: "released" });
			if (answered === "after") {
				expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect(entries.has(intentId)).toBe(false);
			expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
			expect(await runner.retry(scope, project, intentId)).toMatchObject({
				status: "blocked",
				reason: "RETRY_COMMAND_UNAVAILABLE",
			});
			expect(client.sent).toHaveLength(1);
		});
	}

	for (const { name, heldHere, admittedHere } of [
		{ name: "held here, after a replacement admitted here", heldHere: true, admittedHere: true },
		{ name: "only a peer held, after one admitted here", heldHere: false, admittedHere: true },
		{ name: "only a peer held, after one a peer admitted", heldHere: false, admittedHere: false },
	]) {
		test(`a delayed submission does not bring back a key ${name} settles`, async () => {
			const { entries, store } = retryStore();
			const intent = await unresolvedIntent([], store);
			const { client, original, registry } = intent;
			const { intentId } = original;
			const tab = heldHere ? intent.runner : intent.openTab();
			const delayed = await intent.holdAnswer(() => tab.submit(scope, grant));
			// A peer settles the original; its replacement is then settled by this page.
			const settled = await registry.transition(intentId, original.idempotencyKey, () => null);
			expect(settled.changed).toBe(true);
			if (admittedHere) {
				expect(await tab.submit(scope, grant)).toMatchObject({ status: "applied" });
			} else {
				expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
				expect(await tab.retry(scope, project, intentId, { command: grant })).toMatchObject({
					status: "applied",
				});
			}
			const { idempotencyKey: replacementKey } = client.sent[1] as { idempotencyKey: string };
			expect(replacementKey).not.toBe(original.idempotencyKey);
			expect(entries.has(intentId)).toBe(false);
			expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			const peer = await registry.begin({ scope, command: grant });
			expect(peer.admitted).toBe(true);
			expect([original.idempotencyKey, replacementKey]).not.toContain(peer.record.idempotencyKey);
			expect(await tab.retry(scope, project, intentId)).toMatchObject({
				status: "blocked",
				reason: "RETRY_COMMAND_UNAVAILABLE",
			});
			expect(client.sent).toHaveLength(2);
		});
	}

	/** A peer settles `key` directly in storage and admits the command again; returns its record. */
	async function readmitFromPeer(
		registry: ReturnType<typeof createIntentRegistry>,
		{ intentId, idempotencyKey }: IntentRecord,
	) {
		const settled = await registry.transition(intentId, idempotencyKey, () => null);
		expect(settled.changed).toBe(true);
		const peer = await registry.begin({ scope, command: grant });
		expect(peer.admitted).toBe(true);
		return peer.record;
	}

	for (const stored of [false, true]) {
		const where = stored ? "with a retry store" : "in page only";

		test(`a delayed release of a replacement keeps the restored original, ${where}`, async () => {
			const { store } = retryStore();
			const intent = await unresolvedIntent([ALREADY], stored ? store : undefined);
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			// The page holds the original; a peer settles it, then admits and abandons a replacement.
			const second = await readmitFromPeer(registry, original);
			const abandoned = await registry.transition(intentId, second.idempotencyKey, (current) => ({
				...current,
				status: "abandoned",
			}));
			expect(abandoned.changed).toBe(true);
			const release = await intent.holdAnswer(() => runner.release(scope, project, intentId));
			// The release is committed but not yet answered: another tab's timeout restores the
			// original, and a submission that sees it is not answered yet either.
			expect(await registry.preserve(original, original.updatedAt)).toMatchObject({
				fence: "restored",
			});
			const submission = await intent.holdAnswer();
			expect(await release.resume()).toMatchObject({ status: "released" });
			expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await runner.retry(scope, project, intentId)).toMatchObject({
				status: "applied",
				code: "ALREADY_APPLIED",
			});
			expect(client.sent).toHaveLength(2);
			expect(client.sent[1]).toMatchObject({ idempotencyKey: original.idempotencyKey });
		});
	}

	test("a release answered with the restored record keeps its command", async () => {
		const { entries, store } = retryStore();
		const intent = await unresolvedIntent([ALREADY], store);
		const { client, original, registry, runner } = intent;
		const { intentId } = original;
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		intent.raceNext({
			committed: async () => {
				await registry.preserve(original, original.updatedAt);
				expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			},
			readBack: true,
		});
		expect(await runner.release(scope, project, intentId)).toMatchObject({ status: "released" });
		expect(entries.has(intentId)).toBe(true);
		// Without the stored copy, only the command held in the page is left to send.
		entries.clear();
		expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
		expect(client.sent[1]).toMatchObject({ idempotencyKey: original.idempotencyKey });
	});

	for (const ending of ["settlement", "release"] as const) {
		for (const heldHere of [true, false]) {
			const holder = heldHere ? "held here" : "only a peer held";

			test(`a submission older than a ${ending} and answered before it drops a key ${holder}`, async () => {
				const { entries, store } = retryStore();
				const answer = deferred<typeof ALREADY>();
				const intent = await unresolvedIntent([answer.promise], store);
				const { client, original, registry } = intent;
				const { intentId } = original;
				const tab = heldHere ? intent.runner : intent.openTab();
				const delayed = await intent.holdAnswer(() => tab.submit(scope, grant));
				const second = await readmitFromPeer(registry, original);
				let call: () => ReturnType<typeof tab.release>;
				if (ending === "settlement") {
					const late = tab.retry(scope, project, intentId, { command: grant });
					while (client.sent.length < 2) await Bun.sleep(0);
					call = () => {
						answer.resolve(ALREADY);
						return late;
					};
				} else {
					await registry.transition(intentId, second.idempotencyKey, (current) => ({
						...current,
						status: "abandoned",
					}));
					call = () => tab.release(scope, project, intentId);
				}
				const ended = await intent.holdAnswer(call);
				expect(await delayed.resume()).toMatchObject({
					reason: ending === "settlement" ? "IN_FLIGHT" : "UNRESOLVED_INTENT",
				});
				expect(await ended.resume()).toMatchObject({
					status: ending === "settlement" ? "applied" : "released",
				});
				expect(entries.has(intentId)).toBe(false);
				expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
				expect(await tab.retry(scope, project, intentId)).toMatchObject({
					status: "blocked",
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
			});
		}
	}

	test("a key admitted here while an older settlement is answered keeps its command", async () => {
		const { entries, store } = retryStore();
		const answer = deferred<typeof ALREADY>();
		const intent = await unresolvedIntent([answer.promise, httpError(0, "TIMEOUT")], store);
		const { client, original, registry, runner } = intent;
		const { intentId } = original;
		const second = await readmitFromPeer(registry, original);
		const late = runner.retry(scope, project, intentId);
		while (client.sent.length < 2) await Bun.sleep(0);
		expect(client.sent[1]).toMatchObject({ idempotencyKey: second.idempotencyKey });
		// The submission starts before the settlement, and is admitted before that is answered.
		const submission = await intent.holdAnswer(undefined, "arrived");
		const settlement = await intent.holdAnswer(() => {
			answer.resolve(ALREADY);
			return late;
		});
		expect(await submission.resume()).toMatchObject({ status: "unknown" });
		expect(await settlement.resume()).toMatchObject({ status: "applied" });
		expect(entries.has(intentId)).toBe(true);
		// Without the stored copy, only the command held in the page is left to send.
		entries.clear();
		expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(4);
		const { idempotencyKey } = client.sent[2] as { idempotencyKey: string };
		expect([original.idempotencyKey, second.idempotencyKey]).not.toContain(idempotencyKey);
		expect(client.sent[3]).toMatchObject({ idempotencyKey });
	});

	for (const heldHere of [true, false]) {
		const what = heldHere
			? "drops a key held here"
			: "suppresses a delayed submission that saw a key only a peer held";

		test(`a settlement that finds the record already deleted ${what}`, async () => {
			const { entries, store } = retryStore();
			const answer = deferred<typeof ALREADY>();
			const intent = await unresolvedIntent([answer.promise], store);
			const { client, original, registry } = intent;
			const { intentId } = original;
			const tab = heldHere ? intent.runner : intent.openTab();
			const delayed = heldHere
				? undefined
				: await intent.holdAnswer(() => tab.submit(scope, grant));
			const second = await readmitFromPeer(registry, original);
			const late = tab.retry(scope, project, intentId, { command: grant });
			while (client.sent.length < 2) await Bun.sleep(0);
			// A peer settles the replacement first, so the settlement here changes nothing.
			const settled = await registry.transition(intentId, second.idempotencyKey, () => null);
			expect(settled.changed).toBe(true);
			answer.resolve(ALREADY);
			expect(await late).toMatchObject({ status: "applied", code: "ALREADY_APPLIED" });
			expect(entries.has(intentId)).toBe(false);
			if (delayed !== undefined) {
				expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
			expect(await tab.retry(scope, project, intentId)).toMatchObject({
				status: "blocked",
				reason: "RETRY_COMMAND_UNAVAILABLE",
			});
			expect(client.sent).toHaveLength(2);
		});
	}

	test("a faulted intent resolved with nothing stored suppresses an older submission", async () => {
		const { entries, store } = retryStore();
		const answer = deferred<never>();
		const intent = await unresolvedIntent([answer.promise], store);
		const { client, original, registry } = intent;
		const { intentId } = original;
		const tab = intent.openTab({ resolveOutcome: () => "applied" });
		const unavailable = () => {
			throw new Error("storage unavailable");
		};
		const delayed = await intent.holdAnswer(() => tab.submit(scope, grant));
		await registry.transition(intentId, original.idempotencyKey, () => null);
		// The replacement is admitted here, times out, and cannot be preserved.
		const submission = tab.submit(scope, grant);
		while (client.sent.length < 2) await Bun.sleep(0);
		intent.raceNext({ before: unavailable });
		answer.reject(httpError(0, "TIMEOUT"));
		expect(await submission).toMatchObject({ status: "storage_fault" });
		const { idempotencyKey } = client.sent[1] as { idempotencyKey: string };
		expect((await registry.transition(intentId, idempotencyKey, () => null)).changed).toBe(true);
		// Restoring it fails once more, so the resolver answers about the faulted record.
		intent.raceNext({ before: unavailable });
		const outcome = await tab.reconcile(scope, project, intentId);
		expect(outcome).toMatchObject({ status: "applied", code: "RESOLVED_APPLIED" });
		expect(outcome).not.toHaveProperty("recordRetained");
		expect(entries.has(intentId)).toBe(false);
		expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
		expect(await tab.retry(scope, project, intentId)).toMatchObject({
			status: "blocked",
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(2);
	});

	test("a submission admitted after a settlement that started later keeps its command", async () => {
		const intent = await unresolvedIntent([ALREADY, httpError(0, "TIMEOUT")]);
		const { client, original, runner } = intent;
		const { intentId } = original;
		// The submission starts first, but reaches the store only once the original is settled here.
		const delayed = await intent.holdAnswer(undefined, "arrived");
		expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
		expect(await delayed.resume()).toMatchObject({ status: "unknown" });
		expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(4);
		expect(client.sent[3]).toMatchObject({ idempotencyKey: "key-2" });
	});

	/** The parameterless retry has no command left, once a peer has admitted a replacement. */
	async function expectNothingHeld(
		tab: ReturnType<typeof createSharingMutationRunner>,
		intentId: string,
	) {
		expect(await tab.retry(scope, project, intentId)).toMatchObject({
			status: "blocked",
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
	}

	for (const { name, releaseDelayed, submissionDelayed } of [
		{
			name: "after the release and the submission",
			releaseDelayed: false,
			submissionDelayed: false,
		},
		{
			name: "between the release and the submission",
			releaseDelayed: false,
			submissionDelayed: true,
		},
		{ name: "before the release", releaseDelayed: true, submissionDelayed: false },
	]) {
		test(`an abandon answered ${name} keeps the restored key`, async () => {
			const intent = await unresolvedIntent([ALREADY]);
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			const abandon = await intent.holdAnswer(() => runner.abandon(scope, project, intentId));
			const release = await intent.holdAnswer(() => runner.release(scope, project, intentId));
			if (!releaseDelayed) expect(await release.resume()).toMatchObject({ status: "released" });
			// Another tab's request under the same key times out and restores it.
			expect(await registry.preserve(original, original.updatedAt)).toMatchObject({
				fence: "restored",
			});
			const submission = await intent.holdAnswer();
			if (!submissionDelayed) {
				expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect(await abandon.resume()).toMatchObject({ status: "abandoned" });
			if (submissionDelayed) {
				expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			if (releaseDelayed) expect(await release.resume()).toMatchObject({ status: "released" });
			expect(await runner.retry(scope, project, intentId)).toMatchObject({
				status: "applied",
				code: "ALREADY_APPLIED",
			});
			expect(client.sent).toHaveLength(2);
			expect(client.sent[1]).toMatchObject({ idempotencyKey: original.idempotencyKey });
		});
	}

	test("a release acknowledged only after the key was restored leaves the restored key held", async () => {
		const acknowledgments: PromiseWithResolvers<boolean>[] = [];
		const intent = await unresolvedIntent([ALREADY]);
		const { client, original, registry } = intent;
		const { intentId } = original;
		const tab = intent.openTab({
			acknowledgeDuplicateRisk() {
				const acknowledgment = Promise.withResolvers<boolean>();
				acknowledgments.push(acknowledgment);
				return acknowledgment.promise;
			},
		});
		const abandon = await intent.holdAnswer(() => tab.abandon(scope, project, intentId));
		// Both releases read the key as abandoned before either is acknowledged.
		const first = tab.release(scope, project, intentId);
		const second = tab.release(scope, project, intentId);
		while (acknowledgments.length < 2) await Bun.sleep(0);
		acknowledgments[0]?.resolve(true);
		expect(await Promise.race([first, second])).toMatchObject({ status: "released" });
		// Another tab's request under the same key times out and restores it.
		expect(await registry.preserve(original, original.updatedAt)).toMatchObject({
			fence: "restored",
		});
		expect(await tab.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		acknowledgments[1]?.resolve(true);
		const outcomes = await Promise.all([first, second]);
		expect(outcomes.filter(({ status }) => status === "released")).toHaveLength(1);
		expect(outcomes.find(({ status }) => status !== "released")).toMatchObject({
			status: "blocked",
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await abandon.resume()).toMatchObject({ status: "abandoned" });
		expect(await tab.retry(scope, project, intentId)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toMatchObject({ idempotencyKey: original.idempotencyKey });
	});

	for (const heldHere of [true, false]) {
		const holder = heldHere ? "held here" : "only a peer held";

		test(`a release that finds the record already deleted does not bring back a key ${holder}`, async () => {
			const { entries, store } = retryStore();
			const intent = await unresolvedIntent([], store);
			const { client, original, registry, values } = intent;
			const { intentId } = original;
			const tab = heldHere ? intent.runner : intent.openTab();
			const delayed = await intent.holdAnswer(() => tab.submit(scope, grant));
			const second = await readmitFromPeer(registry, original);
			const abandoned = await registry.transition(intentId, second.idempotencyKey, (current) => ({
				...current,
				status: "abandoned",
			}));
			expect(abandoned.changed).toBe(true);
			// A peer deletes the abandoned replacement after the release has read it.
			intent.raceNext({ before: () => values.clear() });
			expect(await tab.release(scope, project, intentId)).toMatchObject({
				status: "blocked",
				reason: "ACKNOWLEDGEMENT_REQUIRED",
			});
			expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			// A blocked release leaves the stored copy; without it, only the page could hold a command.
			expect(entries.has(intentId)).toBe(true);
			entries.clear();
			expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
			await expectNothingHeld(tab, intentId);
			expect(client.sent).toHaveLength(1);
		});
	}

	for (const released of [false, true]) {
		const when = released ? "with a release started since" : "without a release";

		test(`a delayed abandon ${when} drops a key seen before it was abandoned`, async () => {
			const intent = await unresolvedIntent();
			const { client, original, registry, runner } = intent;
			const { intentId } = original;
			const submission = await intent.holdAnswer();
			const abandon = await intent.holdAnswer(() => runner.abandon(scope, project, intentId));
			const release = released
				? await intent.holdAnswer(() => runner.release(scope, project, intentId))
				: undefined;
			expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			expect(await abandon.resume()).toMatchObject({ status: "abandoned" });
			if (release === undefined) {
				await intent.replaceFromPeer();
			} else {
				// Checked before the release is answered, so only `abandon` can have dropped the key.
				expect((await registry.begin({ scope, command: grant })).admitted).toBe(true);
			}
			await expectNothingHeld(runner, intentId);
			await release?.resume();
			expect(client.sent).toHaveLength(1);
		});
	}

	test("a second abandon after a release and a restore drops the key", async () => {
		const intent = await unresolvedIntent();
		const { client, original, registry, runner } = intent;
		const { intentId } = original;
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		expect(await runner.release(scope, project, intentId)).toMatchObject({ status: "released" });
		expect(await registry.preserve(original, original.updatedAt)).toMatchObject({
			fence: "restored",
		});
		expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await runner.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		await intent.replaceFromPeer();
		await expectNothingHeld(runner, intentId);
		expect(client.sent).toHaveLength(1);
	});

	for (const answered of ["before", "after"] as const) {
		test(`a key only a peer held, answered ${answered} its replacement is abandoned, is not held`, async () => {
			const intent = await unresolvedIntent();
			const { client, original, registry } = intent;
			const { intentId } = original;
			const tab = intent.openTab();
			const delayed = await intent.holdAnswer(() => tab.submit(scope, grant));
			const second = await readmitFromPeer(registry, original);
			const abandon = await intent.holdAnswer(() => tab.abandon(scope, project, intentId));
			if (answered === "before") {
				expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect(await abandon.resume()).toMatchObject({ status: "abandoned" });
			if (answered === "after") {
				expect(await delayed.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			const third = await readmitFromPeer(registry, second);
			expect([original.idempotencyKey, second.idempotencyKey]).not.toContain(third.idempotencyKey);
			await expectNothingHeld(tab, intentId);
			expect(client.sent).toHaveLength(1);
		});
	}

	test("a submission older than an abandon keeps the key it admits afterwards", async () => {
		const intent = await unresolvedIntent([httpError(0, "TIMEOUT")]);
		const { client, original, registry } = intent;
		const { intentId } = original;
		const tab = intent.openTab();
		const second = await readmitFromPeer(registry, original);
		const delayed = await intent.holdAnswer(() => tab.submit(scope, grant), "arrived");
		expect(await tab.abandon(scope, project, intentId)).toMatchObject({ status: "abandoned" });
		const released = await registry.transition(intentId, second.idempotencyKey, () => null);
		expect(released.changed).toBe(true);
		expect(await delayed.resume()).toMatchObject({ status: "unknown" });
		expect(await tab.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(3);
		const { idempotencyKey } = client.sent[1] as { idempotencyKey: string };
		expect([original.idempotencyKey, second.idempotencyKey]).not.toContain(idempotencyKey);
		expect(client.sent[2]).toMatchObject({ idempotencyKey });
	});

	for (const answered of ["before", "after"] as const) {
		for (const stored of [false, true]) {
			// The answer that told of the replacement is then newer than the abandonment, so the page keeps it.
			const held = answered === "before";
			const what = stored
				? "is retried from the retry store"
				: held
					? "is retried with the command that the page holds"
					: "needs the command again before a retry";

			test(`a peer's replacement seen by an older submission answered ${answered} abandon ${what}`, async () => {
				const { store } = retryStore();
				const intent = await unresolvedIntent([], stored ? store : undefined);
				const { client, original, runner } = intent;
				const { intentId } = original;
				// The submission starts before `abandon`, and reaches the store after the replacement.
				const submission = await intent.holdAnswer(undefined, "arrived");
				const abandon = await intent.holdAnswer(() => runner.abandon(scope, project, intentId));
				const idempotencyKey = await intent.replaceFromPeer();
				if (answered === "before") {
					expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				}
				expect(await abandon.resume()).toMatchObject({ status: "abandoned" });
				if (answered === "after") {
					expect(await submission.resume()).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				}
				if (!stored && !held) {
					await expectNothingHeld(runner, intentId);
					expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
				}
				expect(await runner.retry(scope, project, intentId)).toMatchObject({ status: "applied" });
				expect(client.sent).toHaveLength(2);
				expect(client.sent[1]).toMatchObject({ idempotencyKey });
			});
		}
	}

	test("a committed change reported with another key's record is NOT_FOUND", async () => {
		const { abandonDuring, client, original, runner, values } = await unresolvedIntent();
		const replacement = { ...original, idempotencyKey: "replacement-key" };
		const outcome = await abandonDuring({
			committed: async () => {
				// Also abandoned, so only the key tells it apart from the original.
				values.set(
					original.intentId,
					serializeIntentRecord({ ...replacement, status: "abandoned" }),
				);
			},
			readBack: true,
		});
		expect(outcome).toEqual({ status: "blocked", reason: "NOT_FOUND" });
		// Once the replacement can be retried, the page still holds the command for it.
		values.set(original.intentId, serializeIntentRecord({ ...replacement, status: "pending" }));
		expect(await runner.retry(scope, project, original.intentId)).toMatchObject({
			status: "applied",
		});
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toMatchObject({ idempotencyKey: "replacement-key" });
	});
});

describe("unavailable before anything could be sent", () => {
	test("Web Storage without Web Locks refuses: no non-atomic get/new-key/set", async () => {
		const registry = createIntentRegistry({
			store: createWebStorageIntentStore({ storage: mapStorage(), locks: undefined }),
		});
		expect(await rejection(registry.begin({ scope, command: grant }))).toBe(
			"ATOMICITY_UNAVAILABLE",
		);
	});

	test("no storage, a failing write, and a write that does not stick are all STORAGE_UNAVAILABLE", async () => {
		const locks = sharedLocks();
		const none = createIntentRegistry({
			store: createWebStorageIntentStore({ storage: undefined, locks }),
		});
		expect(await rejection(none.begin({ scope, command: grant }))).toBe("STORAGE_UNAVAILABLE");
		const quota = mapStorage();
		quota.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		const full = createIntentRegistry({
			store: createWebStorageIntentStore({ storage: quota, locks }),
		});
		expect(await rejection(full.begin({ scope, command: grant }))).toBe("STORAGE_UNAVAILABLE");
		const lossy = mapStorage();
		lossy.setItem = () => undefined;
		const dropped = createIntentRegistry({
			store: createWebStorageIntentStore({ storage: lossy, locks }),
		});
		expect(await rejection(dropped.begin({ scope, command: grant }))).toBe("STORAGE_UNAVAILABLE");
	});

	test("the default store outside a browser refuses; there is no memory fallback", async () => {
		await withoutGlobal("localStorage", async () => {
			const registry = createIntentRegistry();
			expect(await rejection(registry.begin({ scope, command: grant }))).toBe(
				"STORAGE_UNAVAILABLE",
			);
		});
	});

	test("missing Web Crypto is CRYPTO_UNAVAILABLE", async () => {
		const registry = createIntentRegistry({ store: createMemoryIntentStore() });
		await withoutGlobal("crypto", async () => {
			expect(await rejection(registry.begin({ scope, command: grant }))).toBe("CRYPTO_UNAVAILABLE");
		});
	});

	test("a 129-character key is refused; 128 is accepted", async () => {
		const long = createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "k".repeat(129),
		});
		expect(await rejection(long.begin({ scope, command: grant }))).toBe("IDEMPOTENCY_KEY_INVALID");
		const ok = createIntentRegistry({
			store: createMemoryIntentStore(),
			newKey: () => "k".repeat(128),
		});
		expect((await ok.begin({ scope, command: grant })).admitted).toBe(true);
	});

	test("an unreadable record fails closed instead of minting a second key", async () => {
		const store = createMemoryIntentStore();
		const registry = createIntentRegistry({ store, newKey: () => "k1" });
		const first = await registry.begin({ scope, command: grant });
		await store.update(first.record.intentId, () => '{"v":1,"key":"k1"}');
		expect(await rejection(registry.begin({ scope, command: grant }))).toBe("STORAGE_UNAVAILABLE");
	});
});

describe("secret-minimal durable record", () => {
	test("stores only digests, kind, key, status, times and window", async () => {
		const { storage, a } = twoTabs();
		// A fixed clock and fixed keys: a real timestamp or a random key can contain one of the
		// short needles below ("2030", "p1") by chance.
		let n = 0;
		const registry = createIntentRegistry({
			store: a,
			retryWindow: { serverRetentionMs: 86_400_000 },
			now: () => 1_700_000_000_000,
			newKey: () => `key-${++n}`,
		});
		await registry.begin({ scope, command: invite });
		await registry.begin({ scope, command: grant });
		const text = [...storage.values.entries()].flat().join("\n");
		for (const secret of [
			"secret.person",
			"example.test",
			"viewer",
			"editor",
			"project_1",
			"tenant_a",
			"user:owner",
			"p1",
			"2030",
		]) {
			expect(text.includes(secret)).toBe(false);
		}
		for (const value of storage.values.values()) {
			expect(Object.keys(JSON.parse(value)).sort()).toEqual([
				"attempts",
				"createdAt",
				"key",
				"kind",
				"resource",
				"retentionMs",
				"sentAt",
				"status",
				"updatedAt",
				"v",
			]);
		}
	});
});

describe("retry window", () => {
	const record: IntentRecord = {
		intentId: "a".repeat(64),
		resourceDigest: "b".repeat(64),
		kind: "grantRole",
		idempotencyKey: "k",
		status: "unknown",
		createdAt: 1_000,
		sentAt: 1_000,
		updatedAt: 1_000,
		retentionMs: 10_000,
		attempts: 1,
	};
	test("open strictly inside the declared retention, closed at the boundary", () => {
		const window = { serverRetentionMs: 10_000 };
		expect(retryBlock(record, 10_999, window)).toBeUndefined();
		expect(retryBlock(record, 11_000, window)).toBe("RETRY_WINDOW_EXPIRED");
		// The smaller of the recorded and the configured window applies.
		expect(retryBlock(record, 6_000, { serverRetentionMs: 5_000 })).toBe("RETRY_WINDOW_EXPIRED");
		expect(retryBlock({ ...record, retentionMs: 2_000 }, 3_500, window)).toBe(
			"RETRY_WINDOW_EXPIRED",
		);
	});
	test("undeclared window and a clock earlier than the record block", () => {
		expect(retryBlock(record, 2_000, undefined)).toBe("RETRY_WINDOW_UNDECLARED");
		expect(retryBlock({ ...record, retentionMs: null }, 2_000, { serverRetentionMs: 10_000 })).toBe(
			"RETRY_WINDOW_UNDECLARED",
		);
		expect(retryBlock(record, 999, { serverRetentionMs: 10_000 })).toBe("CLOCK_ROLLBACK");
		expect(retryBlock({ ...record, updatedAt: 5_000 }, 4_000, { serverRetentionMs: 10_000 })).toBe(
			"CLOCK_ROLLBACK",
		);
	});

	for (const [declared, retentions, retentionMs] of [
		["the same retention", [10_000, 10_000], 10_000],
		["a longer retention", [10_000, 20_000], 10_000],
		["a shorter retention", [20_000, 10_000], 10_000],
		["no retention", [10_000, undefined], null],
	] as const) {
		for (const status of ["pending", "unknown"] as const)
			test(`a sent attempt preserved in a later ${status} record with its key and ${declared} keeps the earlier window`, async () => {
				const inner = createMemoryIntentStore();
				let writes = 0;
				const store: IntentStore = {
					...inner,
					update: (id, change) =>
						inner.update(id, (current) => {
							const next = change(current);
							if (next !== undefined) writes += 1;
							return next;
						}),
				};
				const clock = { now: 1_000 };
				const admit = async (serverRetentionMs: number | undefined) => {
					const registry = createIntentRegistry({
						store,
						now: () => clock.now,
						newKey: () => "one-key",
						...(serverRetentionMs === undefined ? {} : { retryWindow: { serverRetentionMs } }),
					});
					const { admitted, record } = await registry.begin({ scope, command: grant });
					expect(admitted).toBe(true);
					return { registry, record };
				};
				const earlier = await admit(retentions[0]);
				await store.update(earlier.record.intentId, () => null);
				clock.now = 5_000;
				const later = await admit(retentions[1]);
				// The later attempt may be preserved first.
				if (status === "unknown") await later.registry.preserve(later.record, 5_000);
				const sent = { ...earlier.record, attempts: 2, updatedAt: 6_000 };
				const { fence, record } = await later.registry.preserve(sent, 5_500);
				expect(fence).toBe("same_key");
				expect(record).toEqual({
					...later.record,
					status: "unknown",
					createdAt: 1_000,
					sentAt: 1_000,
					updatedAt: 6_000,
					retentionMs,
					attempts: 2,
				});
				// Nothing is left to tighten, so nothing is written, whichever is preserved again.
				const before = writes;
				for (const again of [sent, later.record]) {
					expect(await later.registry.preserve(again, 9_000)).toEqual({
						fence: "same_key",
						record,
					});
				}
				expect(writes).toBe(before);
				const window = { serverRetentionMs: 20_000 };
				// Between the end of the earlier window and that of the later one.
				const expired = retentionMs === null ? "RETRY_WINDOW_UNDECLARED" : "RETRY_WINDOW_EXPIRED";
				expect(retryBlock(record, 1_000 + 10_000, window)).toBe(expired);
				expect(retryBlock(record, 1_000 + 9_999, window)).toBe(
					retentionMs === null ? "RETRY_WINDOW_UNDECLARED" : undefined,
				);
			});
	}
});

test("an attempt updated before the clock was set back stays a rollback for an unknown record with its key and window", async () => {
	const inner = createMemoryIntentStore();
	let writes = 0;
	const store: IntentStore = {
		...inner,
		update: (id, change) =>
			inner.update(id, (current) => {
				const next = change(current);
				if (next !== undefined) writes += 1;
				return next;
			}),
	};
	const registry = createIntentRegistry({
		store,
		now: () => 1_000,
		newKey: () => "one-key",
		retryWindow: { serverRetentionMs: 10_000 },
	});
	const { record } = await registry.begin({ scope, command: grant });
	await registry.preserve(record, 1_200);
	const { fence, record: kept } = await registry.preserve({ ...record, updatedAt: 1_900 }, 1_200);
	expect(fence).toBe("same_key");
	expect(kept).toEqual({ ...record, status: "unknown", updatedAt: 1_900 });
	expect(await registry.get(record.intentId)).toEqual(kept);
	expect(retryBlock(kept, 1_899, { serverRetentionMs: 10_000 })).toBe("CLOCK_ROLLBACK");
	// Nothing is written for one that was updated earlier, however late it is preserved.
	const before = writes;
	expect(await registry.preserve(record, 5_000)).toEqual({ fence: "same_key", record: kept });
	const same = { ...record, updatedAt: 1_900 };
	expect(await registry.preserve(same, 5_000)).toEqual({ fence: "same_key", record: kept });
	expect(writes).toBe(before);
});

for (const [which, existingAt, recordAt] of [
	["the record that was found", 1_900, 1_000],
	["the attempt that is preserved", 1_000, 1_900],
] as const) {
	test(`a store that answers with an unknown record of the same window, updated earlier than ${which}, does not confirm it`, async () => {
		const inner = createMemoryIntentStore();
		let answer: string | undefined;
		const registry = createIntentRegistry({
			store: {
				...inner,
				update: async (id, change) => {
					const stored = await inner.update(id, change);
					return answer ?? stored;
				},
			},
			now: () => 1_000,
			newKey: () => "one-key",
			retryWindow: { serverRetentionMs: 10_000 },
		});
		const { record } = await registry.begin({ scope, command: grant });
		const updated = (updatedAt: number) =>
			serializeIntentRecord({ ...record, status: "unknown", updatedAt });
		await inner.update(record.intentId, () => updated(existingAt));
		answer = updated(1_500);
		const sent = { ...record, updatedAt: recordAt };
		const error = await registry.preserve(sent, 1_200).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(SharingKitUnavailableError);
		expect(error).toMatchObject({
			code: "STORAGE_UNAVAILABLE",
			message: "Intent storage did not keep the update time",
		});
		expect(requiredHorizonFrom(error)).toEqual({
			...record,
			status: "unknown",
			updatedAt: 1_900,
		});
		// The later one of the two is enough, also when it is preserved only after that.
		answer = updated(1_900);
		expect(await registry.preserve(sent, 5_000)).toMatchObject({
			fence: "same_key",
			record: { updatedAt: 1_900 },
		});
	});
}

test("a store that answers with an unknown record updated earlier than the abandoned one that was found does not confirm it", async () => {
	const inner = createMemoryIntentStore();
	let answer: string | undefined;
	let writes = 0;
	const registry = createIntentRegistry({
		store: {
			...inner,
			update: async (id, change) => {
				const stored = await inner.update(id, (current) => {
					const next = change(current);
					if (next !== undefined) writes += 1;
					return next;
				});
				return answer ?? stored;
			},
		},
		now: () => 1_000,
		newKey: () => "one-key",
		retryWindow: { serverRetentionMs: 10_000 },
	});
	const { record } = await registry.begin({ scope, command: grant });
	const abandoned = { ...record, status: "abandoned" as const, updatedAt: 1_900 };
	await inner.update(record.intentId, () => serializeIntentRecord(abandoned));
	writes = 0;
	// What is abandoned stays so, and nothing is written.
	expect(await registry.preserve(record, 1_200)).toEqual({ fence: "same_key", record: abandoned });
	const unknown = (updatedAt: number, key = "one-key") =>
		serializeIntentRecord({ ...record, status: "unknown", updatedAt, idempotencyKey: key });
	// A peer puts an unknown one in its place before the store reads it back.
	answer = unknown(1_500);
	const error = await registry.preserve(record, 1_200).then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(SharingKitUnavailableError);
	expect(error).toMatchObject({
		code: "STORAGE_UNAVAILABLE",
		message: "Intent storage did not keep the update time",
	});
	expect(requiredHorizonFrom(error)).toEqual({ ...record, updatedAt: 1_900 });
	answer = unknown(1_500, "peer-key");
	const other = await registry.preserve(record, 1_200);
	expect(other).toMatchObject({ fence: "other_key" });
	expect(requiredHorizonFrom(other)).toEqual({ ...record, updatedAt: 1_900 });
	answer = unknown(1_900);
	expect(await registry.preserve(record, 1_200)).toMatchObject({
		fence: "same_key",
		record: { status: "unknown", updatedAt: 1_900 },
	});
	expect(writes).toBe(0);
	expect(await inner.read(record.intentId)).toBe(serializeIntentRecord(abandoned));
});

describe("a store that rejects every call with one error object", () => {
	for (const order of ["one after the other", "at the same time"] as const) {
		test(`each preservation that fails ${order} keeps its own retry window`, async () => {
			const inner = createMemoryIntentStore();
			const down = new SharingKitUnavailableError("ATOMICITY_UNAVAILABLE", "one error for all");
			const keys = ["one-key", "one-key", "other-key"];
			let failing = false;
			const store: IntentStore = {
				...inner,
				update: async (id, change) => {
					const stored = await inner.update(id, (current) => {
						const next = change(current);
						return failing ? undefined : next;
					});
					if (failing) throw down;
					return stored;
				},
			};
			const registry = createIntentRegistry({
				store,
				now: () => 5_000,
				newKey: () => keys.shift() ?? "late-key",
			});
			const records: IntentRecord[] = [];
			// Two intents repeat one key, and a third has its own.
			for (const role of ["viewer", "editor", "owner"]) {
				const { record } = await registry.begin({ scope, command: { ...grant, role } });
				const earlier = 1_000 + records.length;
				records.push(record);
				await inner.update(record.intentId, () =>
					serializeIntentRecord({ ...record, createdAt: earlier, sentAt: earlier }),
				);
			}
			failing = true;
			const attempt = (record: IntentRecord) =>
				registry.preserve(record, 6_000).then(
					() => undefined,
					(error: unknown) => error,
				);
			const errors: unknown[] = [];
			if (order === "at the same time") errors.push(...(await Promise.all(records.map(attempt))));
			else for (const record of records) errors.push(await attempt(record));
			expect(new Set(errors).size).toBe(3);
			for (const [index, error] of errors.entries()) {
				expect(error).toBeInstanceOf(SharingKitUnavailableError);
				expect(error).toMatchObject({ code: down.code, message: down.message });
				expect(requiredHorizonFrom(error)).toMatchObject({
					intentId: records[index]?.intentId as string,
					idempotencyKey: records[index]?.idempotencyKey as string,
					sentAt: 1_000 + index,
				});
			}
			expect(requiredHorizonFrom(down)).toBeUndefined();
		});
	}
});

describe("a preservation that its caller may defer", () => {
	/** A record of a page that is gone, removed again, and a store that runs each callback twice. */
	async function twice() {
		const inner = createMemoryIntentStore();
		const { record } = await createIntentRegistry({ store: inner }).begin({
			scope,
			command: grant,
		});
		const { intentId } = record;
		await inner.update(intentId, () => null);
		const registry = createIntentRegistry({
			store: {
				...inner,
				async update(id, change) {
					// An optimistic store, whose first write loses.
					change(await inner.read(id));
					return inner.update(id, change);
				},
			},
		});
		return { inner, record, intentId, registry };
	}

	for (const found of ["nothing", "a pending record", "another key"] as const) {
		test(`leaves the store as it is when it finds ${found}`, async () => {
			const { inner, record, intentId, registry } = await twice();
			const stored =
				found === "nothing"
					? null
					: serializeIntentRecord(
							found === "another key" ? { ...record, idempotencyKey: "other-key" } : record,
						);
			await inner.update(intentId, () => stored);
			const kept = await registry.preserve(
				withPreserveGuard(record, () => true),
				record.sentAt,
			);
			expect(kept).toEqual({ fence: "same_key", record });
			expect(await inner.read(intentId)).toBe(stored);
		});
	}

	test("asks again whenever the store runs it again, and only the last answer counts", async () => {
		for (const last of [true, false]) {
			const { inner, record, intentId, registry } = await twice();
			const answers = [!last, last];
			const guarded = withPreserveGuard(record, () => answers.shift() === true);
			const kept = await registry.preserve(guarded, record.sentAt);
			expect(answers).toEqual([]);
			expect(kept.fence).toBe(last ? "same_key" : "restored");
			expect((await inner.read(intentId)) === null).toBe(last);
		}
	});

	test("does not trust a record the store cannot parse only when it was not deferred", async () => {
		const { inner, record, intentId, registry } = await twice();
		await inner.update(intentId, () => "not a record");
		let defer = true;
		const guarded = withPreserveGuard(record, () => defer);
		expect(await registry.preserve(guarded, record.sentAt)).toMatchObject({ fence: "same_key" });
		defer = false;
		expect(await rejection(registry.preserve(guarded, record.sentAt))).toBe("STORAGE_UNAVAILABLE");
	});

	test("a copy of the record is not guarded", async () => {
		const { record, registry } = await twice();
		const guarded = withPreserveGuard(record, () => true);
		expect(guarded).toEqual(record);
		expect(await registry.preserve({ ...guarded }, record.sentAt)).toMatchObject({
			fence: "restored",
		});
	});
});
