import { describe, expect, spyOn, test } from "bun:test";
import { SharingKitUnavailableError } from "../src/core/errors.js";
import { createMemoryIntentStore, type IntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry, serializeIntentRecord } from "../src/core/intents.js";
import {
	createSharingMutationRunner,
	type SharingMutationRunner,
	type UnresolvedIntent,
} from "../src/core/mutations.js";
import { resourceDigestFor } from "../src/core/projection.js";
import { scopeKey } from "../src/core/scope.js";
import {
	createUnresolvedStore,
	NO_UNRESOLVED,
	type UnresolvedStore,
} from "../src/react/unresolved.js";
import { type Deferred, deferred, httpError, project, scope, scriptedClient } from "./helpers.js";

const second = { type: "project", id: "project_2" };
const key = scopeKey(scope, project);
const secondKey = scopeKey(scope, second);

/** Awaited, lets every microtask queued so far run: a queued listing starts, a held one answers. */
const checkpoint = () => Promise.resolve();

/** Resolves when `store` next tells the subscribers of `at` about a snapshot. */
const published = (store: UnresolvedStore, at: string) =>
	new Promise<void>((resolve) => {
		const stop = store.subscribe(at, () => {
			stop();
			resolve();
		});
	});

/** A real runner over 1,000 stored intents: 3 of `project`, 2 of `second`, the rest elsewhere. */
async function populated() {
	const memory = createMemoryIntentStore();
	const resources = [project, project, project, second, second];
	const elsewhere = await resourceDigestFor(scope, { type: "project", id: "elsewhere" });
	for (let index = 0; index < 1_000; index += 1) {
		const resource = resources[index];
		const intentId = index.toString(16).padStart(64, "0");
		const text = serializeIntentRecord({
			intentId,
			resourceDigest: resource === undefined ? elsewhere : await resourceDigestFor(scope, resource),
			kind: "grantRole",
			idempotencyKey: `key-${index}`,
			status: "unknown",
			createdAt: index,
			sentAt: index,
			updatedAt: index,
			retentionMs: null,
			attempts: 1,
		});
		await memory.update(intentId, () => text);
	}
	const store = { ...memory };
	const entries = spyOn(store, "entries");
	const runner = {
		...createSharingMutationRunner({
			client: scriptedClient(),
			registry: createIntentRegistry({ store }),
		}),
	};
	return { runner, entries, listing: spyOn(runner, "unresolved") };
}

/** A runner whose listings are answered by the test, in any order. */
function held() {
	const listings: Deferred<readonly UnresolvedIntent[]>[] = [];
	const runner = {
		unresolved: () => {
			const listing = deferred<readonly UnresolvedIntent[]>();
			listings.push(listing);
			return listing.promise;
		},
	} as unknown as SharingMutationRunner;
	return { listings, store: createUnresolvedStore(runner) };
}

const answer = (intentId: string) => [{ intentId }] as unknown as readonly UnresolvedIntent[];

describe("same-turn refreshes share one listing", () => {
	test("20 refreshes of one key read the store once and publish one frozen snapshot", async () => {
		const { runner, entries, listing } = await populated();
		const store = createUnresolvedStore(runner);
		const seen: unknown[] = [[], []];
		const unsubscribe = [0, 1].map((panel) =>
			store.subscribe(key, () => (seen[panel] as unknown[]).push(store.get(key))),
		);
		const first = published(store, key);
		for (let index = 0; index < 20; index += 1) store.refresh({ ...scope }, { ...project });
		await first;
		expect(listing).toHaveBeenCalledTimes(1);
		expect(entries).toHaveBeenCalledTimes(1);
		const snapshot = store.get(key);
		expect(snapshot.unresolved.map(({ intentId }) => Number.parseInt(intentId, 16))).toEqual([
			0, 1, 2,
		]);
		expect(snapshot.error).toBeUndefined();
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.unresolved)).toBe(true);
		// Every panel was told once, of the same object.
		expect(seen).toEqual([[snapshot], [snapshot]]);
		for (const [shown] of seen as unknown[][]) expect(shown).toBe(snapshot);
		// The next turn lists again.
		const next = published(store, key);
		store.refresh(scope, project);
		await next;
		expect(entries).toHaveBeenCalledTimes(2);
		for (const stop of unsubscribe) stop();
	});

	test("each key has its own listing, and a key nobody watches has none", async () => {
		const { runner, listing } = await populated();
		const store = createUnresolvedStore(runner);
		store.subscribe(key, () => {});
		store.subscribe(secondKey, () => {});
		const both = Promise.all([published(store, key), published(store, secondKey)]);
		for (let index = 0; index < 20; index += 1) {
			store.refresh(scope, project);
			store.refresh(scope, second);
			store.refresh({ ...scope, actor: "user:other" }, project);
		}
		await both;
		expect(listing.mock.calls.map(([, resource]) => resource)).toEqual([project, second]);
		expect(store.get(key).unresolved).toHaveLength(3);
		expect(store.get(secondKey).unresolved).toHaveLength(2);
	});
});

describe("the newest refresh wins", () => {
	test("a refresh after the listing started overtakes it, whatever the older one answers", async () => {
		for (const late of [
			(listing: Deferred<readonly UnresolvedIntent[]>) => listing.resolve(answer("old")),
			(listing: Deferred<readonly UnresolvedIntent[]>) => listing.reject(new Error("old")),
		]) {
			const { listings, store } = held();
			let notified = 0;
			store.subscribe(key, () => {
				notified += 1;
			});
			store.refresh(scope, project);
			await checkpoint();
			store.refresh(scope, project);
			await checkpoint();
			expect(listings).toHaveLength(2);
			listings[1]?.resolve(answer("new"));
			await checkpoint();
			const snapshot = store.get(key);
			expect(snapshot.unresolved).toEqual(answer("new"));
			late(listings[0] as Deferred<readonly UnresolvedIntent[]>);
			await checkpoint();
			expect(store.get(key)).toBe(snapshot);
			expect(notified).toBe(1);
		}
	});

	test("an older answer is dropped from the moment a newer refresh is queued", async () => {
		const { listings, store } = held();
		store.subscribe(key, () => {});
		store.refresh(scope, project);
		await checkpoint();
		listings[0]?.resolve(answer("old"));
		store.refresh(scope, project);
		await checkpoint();
		expect(store.get(key)).toBe(NO_UNRESOLVED);
		// The newer one fails: its error is what shows, by code when it has one.
		listings[1]?.reject(new SharingKitUnavailableError("CRYPTO_UNAVAILABLE", "no crypto"));
		await checkpoint();
		expect(store.get(key)).toEqual({ unresolved: [], error: "CRYPTO_UNAVAILABLE" });
		store.refresh(scope, project);
		await checkpoint();
		listings[2]?.reject(new Error("disk"));
		await checkpoint();
		expect(store.get(key)).toEqual({ unresolved: [], error: "STORAGE_UNAVAILABLE" });
		expect(Object.isFrozen(store.get(key))).toBe(true);
	});
});

describe("the last unsubscribe cancels", () => {
	test("a queued listing never starts, and one in flight never publishes", async () => {
		const { listings, store } = held();
		let notified = 0;
		const listener = () => {
			notified += 1;
		};
		store.subscribe(key, listener)();
		const queued = store.subscribe(key, listener);
		store.refresh(scope, project);
		queued();
		await checkpoint();
		expect(listings).toHaveLength(0);

		const inFlight = store.subscribe(key, listener);
		store.refresh(scope, project);
		await checkpoint();
		inFlight();
		// A new subscriber does not inherit the cancelled listing either.
		store.subscribe(key, listener);
		listings[0]?.resolve(answer("old"));
		await checkpoint();
		expect(notified).toBe(0);
		expect(store.get(key)).toBe(NO_UNRESOLVED);
	});

	test("subscribing again in the same turn does not revive a cancelled listing", async () => {
		const { listings, store } = held();
		const first = store.subscribe(key, () => {});
		store.refresh(scope, project);
		first();
		store.subscribe(key, () => {});
		await checkpoint();
		expect(listings).toHaveLength(0);
		expect(store.get(key)).toBe(NO_UNRESOLVED);
	});

	test("unsubscribing and subscribing again in one turn with a new refresh lists once", async () => {
		const { listings, store } = held();
		let notified = 0;
		const listener = () => {
			notified += 1;
		};
		const first = store.subscribe(key, listener);
		store.refresh(scope, project);
		first();
		store.subscribe(key, listener);
		store.refresh(scope, project);
		await checkpoint();
		expect(listings).toHaveLength(1);
		listings[0]?.resolve(answer("new"));
		await checkpoint();
		expect(store.get(key).unresolved).toEqual(answer("new"));
		expect(notified).toBe(1);
	});
});

describe("a listing digests the resource once unless this runner saw a storage fault", () => {
	const grant = {
		kind: "grantRole",
		resource: project,
		subject: { type: "user", id: "editor" },
		role: "viewer",
	} as const;

	test("one digest without a fault, a second one with it, and the faulted intent is merged", async () => {
		const memory = createMemoryIntentStore();
		let down = false;
		const store: IntentStore = {
			...memory,
			update: (id, change) =>
				down ? Promise.reject(new Error("storage is down")) : memory.update(id, change),
		};
		const client = scriptedClient([httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")]);
		const runner = createSharingMutationRunner({
			client: {
				...client,
				execute: (command) => {
					// The second command is admitted, then storage fails before its outcome is kept.
					if (client.sent.length === 1) down = true;
					return client.execute(command);
				},
			},
			registry: createIntentRegistry({ store }),
		});
		const digest = spyOn(crypto.subtle, "digest");
		try {
			const kept = await runner.submit(scope, grant);
			if (kept.status !== "unknown") throw new Error(`unexpected ${kept.status}`);
			digest.mockClear();
			expect(await runner.unresolved(scope, project)).toMatchObject([
				{ intentId: kept.intentId, status: "unknown" },
			]);
			expect(digest).toHaveBeenCalledTimes(1);

			const other = { ...grant, subject: { type: "user", id: "viewer" } };
			const lost = await runner.submit(scope, other);
			if (lost.status !== "storage_fault") throw new Error(`unexpected ${lost.status}`);
			// Another tab's store cleared the record: only this runner still knows of the intent.
			await memory.update(lost.intentId, () => null);
			digest.mockClear();
			const merged = await runner.unresolved(scope, project);
			expect(merged.map(({ intentId, storageFault }) => [intentId, storageFault])).toEqual([
				[lost.intentId, true],
				[kept.intentId, undefined],
			]);
			expect(digest).toHaveBeenCalledTimes(2);
			// The fault belongs to its own resource.
			expect(await runner.unresolved(scope, second)).toEqual([]);
		} finally {
			digest.mockRestore();
		}
	});
});
