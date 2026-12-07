import { SharingKitUnavailableError } from "./errors.js";

/**
 * Durable storage for intent records, with one hard requirement: `update()` is atomic per record
 * id across every registry that shares the backend, including registries in other tabs. Between
 * the `change` callback reading `current` and the store writing its answer, no other `update()` of
 * the same id may write. A store that cannot promise that must reject with
 * `SharingKitUnavailableError` (`ATOMICITY_UNAVAILABLE`), and the kit then sends nothing.
 *
 * Values are the registry's own small JSON records (digests, a key, a status, times). The store
 * never sees a payload, an email address, a role, or an invitation token.
 *
 * Implementations: `createWebStorageIntentStore()` (Web Storage serialized by Web Locks),
 * `createMemoryIntentStore()` (one JavaScript realm only), or an application store over an
 * IndexedDB `readwrite` transaction or a server it trusts.
 */
export interface IntentStore {
	/**
	 * `durable` survives a reload and is shared by the page's tabs. `memory` lives as long as the
	 * object and is shared only by registries given the same object.
	 */
	readonly durability: "durable" | "memory";
	/**
	 * Atomically replace one record. `change` runs synchronously with the current value and returns
	 * the new value, `null` to delete, or `undefined` to keep it. Resolves to the value stored after
	 * the call.
	 */
	update(
		id: string,
		change: (current: string | null) => string | null | undefined,
	): Promise<string | null>;
	read(id: string): Promise<string | null>;
	/** Every record, as `[id, value]`. Reading never sends or changes anything. */
	entries(): Promise<readonly (readonly [string, string])[]>;
}

/**
 * Records in one JavaScript realm, shared by every registry given this object. `update()` runs its
 * read, `change`, and write with no `await` between them, so it is atomic for every caller in the
 * realm. It does not survive a reload and is not shared with other tabs: pass it explicitly (tests,
 * a worker that owns all mutations). The kit never falls back to it on its own.
 */
export function createMemoryIntentStore(): IntentStore {
	const values = new Map<string, string>();
	return Object.freeze({
		durability: "memory" as const,
		async update(id: string, change: (current: string | null) => string | null | undefined) {
			const next = change(values.get(id) ?? null);
			if (next === null) values.delete(id);
			else if (next !== undefined) values.set(id, next);
			return values.get(id) ?? null;
		},
		async read(id: string) {
			return values.get(id) ?? null;
		},
		async entries() {
			return Object.freeze([...values].map((entry) => Object.freeze(entry)));
		},
	});
}

/** The part of Web Storage the store uses. `window.localStorage` satisfies it. */
export interface IntentWebStorage {
	readonly length: number;
	key(index: number): string | null;
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** The part of the Web Locks API the store uses. `navigator.locks` satisfies it. */
export interface IntentLockManager {
	request<T>(
		name: string,
		options: { readonly mode: "exclusive" },
		callback: () => Promise<T> | T,
	): Promise<T>;
}

const DEFAULT_PREFIX = "rolebook.react.intent.v1:";

function unavailable(
	code: "STORAGE_UNAVAILABLE" | "ATOMICITY_UNAVAILABLE",
	message: string,
): never {
	throw new SharingKitUnavailableError(code, message);
}

/**
 * Web Storage serialized by Web Locks. Every `update()` holds an exclusive lock named after the
 * record for its read, `change`, write, and a read-back that verifies the write landed (a quota
 * failure, a storage cleared mid-write, or a non-cooperating writer is `STORAGE_UNAVAILABLE`).
 * Every tab of the origin that uses this store takes the same lock, so two tabs can never both
 * observe an absent record and both create one.
 *
 * Without a lock manager there is no safe compare-and-set on Web Storage: `update()` rejects with
 * `ATOMICITY_UNAVAILABLE` and nothing is sent.
 */
export function createWebStorageIntentStore(options: {
	readonly storage: IntentWebStorage | undefined;
	readonly locks: IntentLockManager | undefined;
	readonly prefix?: string;
}): IntentStore {
	const { storage, locks } = options;
	const prefix = options.prefix ?? DEFAULT_PREFIX;

	function get(id: string): string | null {
		if (storage === undefined) unavailable("STORAGE_UNAVAILABLE", "No Web Storage");
		try {
			return storage.getItem(prefix + id);
		} catch {
			return unavailable("STORAGE_UNAVAILABLE", "Intent storage could not be read");
		}
	}

	return Object.freeze({
		durability: "durable" as const,
		async update(id: string, change: (current: string | null) => string | null | undefined) {
			if (storage === undefined) unavailable("STORAGE_UNAVAILABLE", "No Web Storage");
			if (locks === undefined || typeof locks.request !== "function") {
				unavailable("ATOMICITY_UNAVAILABLE", "Web Locks are not available");
			}
			let request: Promise<string | null>;
			try {
				request = locks.request(`${prefix}${id}`, { mode: "exclusive" }, () => {
					const current = get(id);
					const next = change(current);
					if (next === undefined) return current;
					try {
						if (next === null) storage.removeItem(prefix + id);
						else storage.setItem(prefix + id, next);
					} catch {
						unavailable("STORAGE_UNAVAILABLE", "Intent storage could not be written");
					}
					// Compare and verify: the value read back under the lock must be the one written.
					if (get(id) !== next) {
						unavailable("STORAGE_UNAVAILABLE", "Intent storage did not keep the record");
					}
					return next;
				});
			} catch {
				return unavailable("ATOMICITY_UNAVAILABLE", "Web Locks refused the request");
			}
			try {
				return await request;
			} catch (error) {
				if (error instanceof SharingKitUnavailableError) throw error;
				return unavailable("ATOMICITY_UNAVAILABLE", "Web Locks request failed");
			}
		},
		async read(id: string) {
			return get(id);
		},
		async entries() {
			if (storage === undefined) unavailable("STORAGE_UNAVAILABLE", "No Web Storage");
			const found: (readonly [string, string])[] = [];
			try {
				for (let index = 0; index < storage.length; index += 1) {
					const key = storage.key(index);
					if (key === null || !key.startsWith(prefix)) continue;
					const value = storage.getItem(key);
					if (value !== null) found.push(Object.freeze([key.slice(prefix.length), value] as const));
				}
			} catch {
				unavailable("STORAGE_UNAVAILABLE", "Intent storage could not be read");
			}
			return Object.freeze(found);
		},
	});
}

/**
 * The page's own durable store: `localStorage` serialized by `navigator.locks`. Resolved when a
 * mutation is admitted, never when a module loads or a component renders, so server rendering
 * touches nothing. Outside a browser (or with storage disabled) the store rejects every update.
 */
export function createBrowserIntentStore(prefix?: string): IntentStore {
	let storage: IntentWebStorage | undefined;
	let locks: IntentLockManager | undefined;
	try {
		storage =
			(globalThis as { readonly localStorage?: IntentWebStorage }).localStorage ?? undefined;
	} catch {
		// Some browsers throw on access when storage is disabled.
		storage = undefined;
	}
	try {
		locks =
			(globalThis as { readonly navigator?: { readonly locks?: IntentLockManager } }).navigator
				?.locks ?? undefined;
	} catch {
		locks = undefined;
	}
	return createWebStorageIntentStore({
		storage,
		locks,
		...(prefix === undefined ? {} : { prefix }),
	});
}
