import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useInsertionEffect,
	useMemo,
	useRef,
} from "react";
import {
	createSharingAccessStore,
	type SharingAccessStore,
	type SharingActionMap,
	withAccessVisibility,
} from "../core/access.js";
import type { SharingKitClient } from "../core/client.js";
import type { IntentStore } from "../core/intent-store.js";
import { createIntentRegistry, type RetryWindow } from "../core/intents.js";
import {
	createMessageFormatter,
	DEFAULT_MESSAGES,
	interpolate,
	type SharingMessageFormatter,
	type SharingMessageKey,
	type SharingMessageParams,
	type SharingMessages,
} from "../core/messages.js";
import {
	createSharingMutationRunner,
	type DuplicateRiskAcknowledger,
	type InvitationIssuedCallback,
	type KeyedRetryCommandStore,
	type OutcomeResolver,
	type RetryCommandStore,
	type SharingMutationRunner,
	type SharingMutationRunnerOptions,
	withActivityEpoch,
	withKeyedRetryCommands,
} from "../core/mutations.js";
import {
	baseScopeKey,
	normalizeScope,
	scopeKey,
	type SharingResource,
	type SharingScope,
	type SubjectRef,
} from "../core/scope.js";
import { useIsomorphicLayoutEffect } from "./a11y.js";
import { createUnresolvedStore, type UnresolvedStore } from "./unresolved.js";

/** One person or group the application's directory offers. The label is shown as given. */
export interface DirectoryEntry {
	readonly subject: SubjectRef;
	readonly label: string;
	readonly detail?: string;
}

/**
 * The application's directory search. The kit has no directory: it never lists users or tenant
 * members itself. Results are choices for the user; the server still decides eligibility.
 */
export type DirectorySearch = (
	query: string,
	context: {
		readonly resource: SharingResource;
		readonly purpose: "invite" | "transfer";
		readonly signal: AbortSignal;
	},
) => Promise<readonly DirectoryEntry[]>;

export interface SharingProviderProps {
	/** A `SharingClient` from `@rolebook/client`, or anything with its four read/execute methods. */
	readonly client: SharingKitClient;
	/** Actor, tenant, policy and context labels the application trusts. See `SharingScope`. */
	readonly scope: SharingScope;
	/** Action labels that stand for management capabilities. Unmapped ones are `no_hint`. */
	readonly actions?: SharingActionMap;
	/**
	 * Show management controls when there is no hint (`no_hint`), and let the server decide.
	 * Default `false`: only an `allowed` hint shows a control. `not_allowed` never does.
	 */
	readonly offerWithoutHint?: boolean;
	/** Default: `localStorage` serialized by `navigator.locks`, resolved on first mutation. */
	readonly intentStore?: IntentStore;
	/** The declared server idempotency retention. Without it, no retry is ever sent. */
	readonly retryWindow?: RetryWindow;
	readonly retryCommands?: RetryCommandStore;
	readonly resolveOutcome?: OutcomeResolver;
	readonly acknowledgeDuplicateRisk?: DuplicateRiskAcknowledger;
	/** The one place an invitation token is handed over. Without it, invitations are unavailable. */
	readonly onInvitationIssued?: InvitationIssuedCallback;
	readonly searchDirectory?: DirectorySearch;
	/** How a subject is named on screen. Default `type:id`. */
	readonly describeSubject?: (subject: SubjectRef) => string;
	readonly messages?: Partial<SharingMessages>;
	readonly formatMessage?: SharingMessageFormatter;
	/** How long hints stay usable, in ms. Default 30 000. */
	readonly freshForMs?: number;
	readonly now?: () => number;
	readonly newKey?: () => string;
	readonly children?: ReactNode;
}

export interface SharingContextValue {
	readonly scope: SharingScope;
	readonly access: SharingAccessStore;
	readonly runner: SharingMutationRunner;
	readonly client: SharingKitClient;
	readonly offerWithoutHint: boolean;
	readonly searchDirectory: DirectorySearch | undefined;
	readonly describeSubject: (subject: SubjectRef) => string;
	readonly t: (key: SharingMessageKey, params?: SharingMessageParams) => string;
	readonly now: () => number;
}

const SharingContext = createContext<SharingContextValue | undefined>(undefined);
// Internal: the provider's shared unresolved-intent listings, one per runner.
const UnresolvedContext = createContext<UnresolvedStore | undefined>(undefined);

export function useSharingContext(): SharingContextValue {
	const value = useContext(SharingContext);
	if (value === undefined)
		throw new Error("Rolebook sharing components must be inside <SharingProvider>");
	return value;
}

/** The provider's shared unresolved-intent listings. Internal to the kit. */
export function useUnresolvedStore(): UnresolvedStore {
	const value = useContext(UnresolvedContext);
	if (value === undefined)
		throw new Error("Rolebook sharing components must be inside <SharingProvider>");
	return value;
}

/**
 * A number for each intent store the application gave, so that what is remembered about an admission
 * never keeps the store it is recorded in alive.
 */
const backendIds = new WeakMap<IntentStore, number>();
/** The default intent store, used when the application gave none. */
const DEFAULT_BACKEND_ID = 0;
let nextBackendId = 0;

function backendIdOf(store: IntentStore | undefined): number {
	// Also `null`, which an untyped caller may pass.
	if (store == null) return DEFAULT_BACKEND_ID;
	const known = backendIds.get(store);
	if (known !== undefined) return known;
	const id = ++nextBackendId;
	backendIds.set(store, id);
	return id;
}

/**
 * Identifies one admission. Idempotency keys are unique within one intent store only, and there within
 * one intent only, because a custom `newKey` may repeat one. Two admissions never share a value: a backend
 * id has no ":", and an idempotency key no NUL.
 */
const admissionKey = (backendId: number, intentId: string, idempotencyKey: string): string =>
	`${backendId}:${intentId}\u0000${idempotencyKey}`;

/** That one admission saved its command in a store, and still needs it there. */
interface NeededCommand {
	readonly backendId: number;
	/** `nextSaveSeq` of the save. */
	readonly seq: number;
	/** While the save is queued: what earlier admissions with the same key had saved here. */
	previous?: NeededCommand | undefined;
}

/** A queued or running save, so another provider does not wait on a retired owner's hung store. */
interface PendingSave {
	readonly owner: CallbackOwner;
	readonly mayAct: () => boolean;
}

/**
 * What providers know together about one intent id in one `RetryCommandStore`. The store holds one
 * command per intent, while several admissions may need it: of a provider remounted under a new `key`,
 * of an actor who returned, or of another intent store.
 */
interface StoreSlot {
	/** The admissions that saved a command here and still need it, by `admissionKey`. */
	readonly keys: Map<string, NeededCommand>;
	/** Saves queued or running in this slot. */
	readonly pendingSaves: Set<PendingSave>;
	/** Resolves once every call queued so far has ended. Never rejects. */
	tail: Promise<void>;
	/** The calls queued or running. */
	pending: number;
}

/**
 * Kept per store object the application passes, and collected with it. It holds idempotency keys and
 * numbers, never a command or an intent store, and providers with different store objects share nothing.
 */
const storeSlots = new WeakMap<RetryCommandStore, Map<string, StoreSlot>>();
/** The number of the latest save by any provider of this module. Never decreases. */
let nextSaveSeq = 0;

function getSlot(store: RetryCommandStore, id: string): StoreSlot | undefined {
	return storeSlots.get(store)?.get(id);
}

function slotFor(store: RetryCommandStore, id: string): StoreSlot {
	const slots = storeSlots.get(store) ?? new Map<string, StoreSlot>();
	storeSlots.set(store, slots);
	const slot = slots.get(id) ?? {
		keys: new Map(),
		pendingSaves: new Set(),
		tail: Promise.resolve(),
		pending: 0,
	};
	slots.set(id, slot);
	return slot;
}

/** Forget a slot nothing uses, so that slots do not accumulate. */
function pruneSlot(store: RetryCommandStore, id: string): void {
	const slot = getSlot(store, id);
	if (slot?.pending === 0 && slot.keys.size === 0 && slot.pendingSaves.size === 0)
		storeSlots.get(store)?.delete(id);
}

/** What was saved for one admission, latest first: a custom `newKey` may repeat its key. */
interface SaveChain<T> {
	previous?: T | undefined;
}

/** Take what `matches` out of the chain that starts at `latest`. What is `kept` stays linked, in order. */
function splitChain<T extends SaveChain<T>>(
	latest: T,
	matches: (save: T) => boolean,
): { readonly kept: T | undefined; readonly removed: readonly T[] } {
	const removed: T[] = [];
	let kept: T | undefined;
	let last: T | undefined;
	for (let save: T | undefined = latest; save !== undefined; save = save.previous) {
		if (matches(save)) {
			removed.push(save);
			continue;
		}
		if (last === undefined) kept = save;
		else last.previous = save;
		last = save;
	}
	if (last !== undefined) last.previous = undefined;
	return { kept, removed };
}

/** `splitChain` for `admission` in `saves`, which keeps the rest. Returns what was taken out. */
function takeOut<T extends SaveChain<T>>(
	saves: Map<string, T>,
	admission: string,
	matches: (save: T) => boolean,
): readonly T[] {
	const latest = saves.get(admission);
	if (latest === undefined) return [];
	const { kept, removed } = splitChain(latest, matches);
	if (kept === undefined) saves.delete(admission);
	else saves.set(admission, kept);
	return removed;
}

/**
 * Take back `skipped`, whose queued save never ran: what was saved for `admission` before it, if
 * anything, counts again. False, and nothing changes, once a delete has forgotten it.
 */
function takeBack<T extends SaveChain<T>>(
	saves: Map<string, T>,
	admission: string,
	skipped: T,
): boolean {
	// Not only the latest: a later save of the same admission may still be queued, and be skipped too.
	return takeOut(saves, admission, (save) => save === skipped).length > 0;
}

/**
 * Run `task` once every earlier save and delete of `id` in `store` has ended, however it ended. When
 * there is none, `task` starts before this returns.
 */
function enqueue<T>(
	store: RetryCommandStore,
	id: string,
	task: (slot: StoreSlot) => Promise<T>,
): Promise<T> {
	const slot = slotFor(store, id);
	const previous = slot.pending === 0 ? undefined : slot.tail;
	slot.pending += 1;
	const current = (async () => {
		try {
			if (previous !== undefined) await previous;
			return await task(slot);
		} finally {
			slot.pending -= 1;
			pruneSlot(store, id);
		}
	})();
	slot.tail = current.then(
		() => undefined,
		() => undefined,
	);
	return current;
}

/**
 * The application callbacks of one actor in one tenant. A runner reads them only through its own
 * owner, so a mutation that finishes after a switch never reaches the next identity's callbacks.
 */
interface CallbackOwner {
	/** The latest props committed for this identity (until its first commit, those first rendered). */
	props: SharingProviderProps;
	/**
	 * Where each admission's command was saved, by intent id and then `admissionKey`. It belongs to
	 * the identity, not to a runner, so a runner made for another `client` still finds it.
	 */
	readonly savedStores: Map<string, Map<string, SavedCommand>>;
	/**
	 * The admissions whose command no store received, by `admissionKey`, until storage confirms that one
	 * is gone. There is no limit: forgetting one would let its settlement delete from a store given since,
	 * which never received the command.
	 */
	readonly activeUnsaved: Set<string>;
	/**
	 * By `admissionKey`: the store callbacks that created a record whose command is not saved yet, each
	 * with a token of its own. The runner of a later `client` may settle such a record before the one that
	 * created it hears whether it was kept.
	 */
	readonly provisionalUnsaved: Map<string, Set<symbol>>;
	/** The store whose queued save was skipped, for some of those: it holds no command to load. */
	readonly skippedStores: Map<string, RetryCommandStore>;
	/**
	 * The last `MAX_RETIRED_ADMISSIONS` admissions whose command was deleted from its store, or never
	 * saved and is no longer needed, oldest first. The runner of an earlier `client` and the present one
	 * may both settle the same admission, in either order: the second one must ask no store given since.
	 */
	readonly retiredAdmissions: Set<string>;
	/** Another actor or tenant has replaced this identity. Never undone. */
	replaced: boolean;
}

/** How many retired admissions one identity remembers. Beyond it, the oldest goes. */
const MAX_RETIRED_ADMISSIONS = 4096;

function markOwnerRetired(owner: CallbackOwner, admission: string): void {
	const { retiredAdmissions } = owner;
	// Deleted first, so an admission added again becomes the newest.
	retiredAdmissions.delete(admission);
	retiredAdmissions.add(admission);
	if (retiredAdmissions.size > MAX_RETIRED_ADMISSIONS) {
		const oldest = retiredAdmissions.values().next().value;
		if (oldest !== undefined) retiredAdmissions.delete(oldest);
	}
}

/** A custom `newKey` may repeat the key of a retired admission, which then counts anew. */
function markOwnerUnsaved(owner: CallbackOwner, admission: string): void {
	owner.retiredAdmissions.delete(admission);
	owner.activeUnsaved.add(admission);
}

/** Where one admission's command was saved: a later `retryCommands` never received it. */
interface SavedCommand {
	readonly store: RetryCommandStore;
	readonly backendId: number;
	/** `nextSaveSeq` of the save. */
	readonly seq: number;
	/**
	 * As in `NeededCommand`. What is in another store stays linked also once this save ran, because that
	 * store still holds it.
	 */
	previous?: SavedCommand | undefined;
}

/**
 * The `retryCommands` of one identity, which the application may replace or remove at any time, for a
 * runner whose intents are recorded in the store `backendId` stands for. Each command is loaded and
 * deleted where it was saved. The application's stores hold one command per intent, so a store is asked
 * to delete only once no other admission needs its command there, whichever provider or intent store it
 * belongs to. Saves and deletes of one intent in one store run one after the other, in the order they
 * were asked for.
 *
 * Deleting is best effort. An admission is forgotten before its store is asked, so a store that fails
 * neither stops the others from being asked nor keeps the entry forever, and does not stand in the way
 * of deleting what a later admission saves. What it failed to delete stays in the application's store
 * until the same intent is saved there and settled again.
 */
function ownedRetryCommands(
	owner: CallbackOwner,
	mayAct: () => boolean,
	backendId: number,
	activeEpoch: () => number,
): KeyedRetryCommandStore {
	/**
	 * Where the command was saved, else the store given now, unless its save there was skipped or another
	 * runner has settled the admission since: a store given later never received that command.
	 */
	const loadStore = (id: string, key: string): RetryCommandStore | undefined => {
		const admission = admissionKey(backendId, id, key);
		const entry = owner.savedStores.get(id)?.get(admission);
		if (entry !== undefined) return entry.store;
		if (owner.retiredAdmissions.has(admission)) return undefined;
		const current = owner.props.retryCommands;
		return owner.skippedStores.get(admission) === current ? undefined : current;
	};
	const isSaved = (id: string, key: string): boolean =>
		owner.savedStores.get(id)?.has(admissionKey(backendId, id, key)) === true;
	return {
		hasSaved: isSaved,
		hasSaveStore: () => owner.props.retryCommands !== undefined,
		hasLoadStore: (id, key) => loadStore(id, key) !== undefined,
		hasDeleteStore: (id) => owner.savedStores.has(id) || owner.props.retryCommands !== undefined,
		mark: () => nextSaveSeq,
		save: (id, key, command) => {
			const store = owner.props.retryCommands;
			const admission = admissionKey(backendId, id, key);
			if (!mayAct() || store === undefined) {
				if (!isSaved(id, key)) markOwnerUnsaved(owner, admission);
				return false;
			}
			// A custom `newKey` may repeat a key that was never saved before.
			owner.activeUnsaved.delete(admission);
			owner.provisionalUnsaved.delete(admission);
			owner.skippedStores.delete(admission);
			owner.retiredAdmissions.delete(admission);
			// A pause since now ends the attempt for good, also when the runner may act again by then.
			const startEpoch = activeEpoch();
			// Recorded before the save is queued, so that no delete asked for from now on removes it, and
			// also when it fails: a save that fails may still have stored the command.
			const seq = ++nextSaveSeq;
			// A custom `newKey` may repeat the key of an admission whose command is still saved. That one
			// counts again when this save is skipped.
			const keys = owner.savedStores.get(id) ?? new Map<string, SavedCommand>();
			owner.savedStores.set(id, keys);
			const entry: SavedCommand = { store, backendId, seq, previous: keys.get(admission) };
			keys.set(admission, entry);
			const slotKeys = slotFor(store, id).keys;
			const needed: NeededCommand = { backendId, seq, previous: slotKeys.get(admission) };
			slotKeys.set(admission, needed);
			const pendingSave: PendingSave = { owner, mayAct };
			slotFor(store, id).pendingSaves.add(pendingSave);
			return enqueue(store, id, async (slot) => {
				try {
					if (!mayAct() || activeEpoch() !== startEpoch) {
						// The store never receives the command, so nothing is loaded or deleted there for it.
						const current = owner.savedStores.get(id);
						const tookBack = current !== undefined && takeBack(current, admission, entry);
						if (current?.size === 0) owner.savedStores.delete(id);
						takeBack(slot.keys, admission, needed);
						// Once a delete has forgotten the admission it is retired, and stays so.
						if (tookBack && !isSaved(id, key)) {
							markOwnerUnsaved(owner, admission);
							owner.skippedStores.set(admission, store);
						}
						return false;
					}
					// From here on this command is what the store holds, also when the save fails.
					splitChain(entry, (save) => save !== entry && save.store === store);
					needed.previous = undefined;
					await store.save(id, command);
					return true;
				} finally {
					slot.pendingSaves.delete(pendingSave);
				}
			});
		},
		// A custom `newKey` may repeat the key of an admission whose command is still saved.
		recordUnsaved: (id, key) => {
			if (!isSaved(id, key)) markOwnerUnsaved(owner, admissionKey(backendId, id, key));
		},
		beginUnsaved: (id, key) => {
			if (isSaved(id, key)) return () => undefined;
			const admission = admissionKey(backendId, id, key);
			const { provisionalUnsaved } = owner;
			const token = Symbol();
			const tokens = provisionalUnsaved.get(admission) ?? new Set<symbol>();
			provisionalUnsaved.set(admission, tokens);
			tokens.add(token);
			return (mayHaveCommitted) => {
				// Saved or settled since, by whichever runner, or ended before: nothing is left to remember.
				if (provisionalUnsaved.get(admission) !== tokens || !tokens.delete(token)) return;
				if (tokens.size === 0) provisionalUnsaved.delete(admission);
				if (mayHaveCommitted && !isSaved(id, key)) markOwnerUnsaved(owner, admission);
			};
		},
		retireAdmission: (id, key) => {
			const admission = admissionKey(backendId, id, key);
			const wasUnsaved = owner.activeUnsaved.delete(admission);
			const wasProvisional = owner.provisionalUnsaved.delete(admission);
			const wasSkipped = owner.skippedStores.delete(admission);
			if (wasUnsaved || wasProvisional || wasSkipped) markOwnerRetired(owner, admission);
		},
		load: (id, key) => {
			if (!mayAct()) return undefined;
			return loadStore(id, key)?.load(id);
		},
		// Also once replaced or unmounted: a settled command is still removed from its own store.
		delete: async (id, key, clearedBeforeMark, ownBeforeMark) => {
			const admission = admissionKey(backendId, id, key);
			type Save = { readonly backendId: number; readonly seq: number };
			/** Saved for this backend before a transition that confirmed it holds nothing for the intent. */
			const cleared = (save: Save) =>
				clearedBeforeMark !== undefined &&
				save.backendId === backendId &&
				save.seq <= clearedBeforeMark;
			const ownMark = ownBeforeMark ?? clearedBeforeMark;
			/** Saved for the admission that ended, not for a later one that repeats its key. */
			const matchesOwn = (save: Save) =>
				ownMark === undefined || (save.backendId === backendId && save.seq <= ownMark);
			const stores = new Set<RetryCommandStore>();
			const keys = owner.savedStores.get(id);
			/** Forget what `matches` of one admission, in every store that holds some of it. */
			const forget = (
				saves: Map<string, SavedCommand>,
				saved: string,
				matches: (save: Save) => boolean,
			) => {
				const removed = takeOut(saves, saved, matches);
				for (const { store } of removed) {
					const needed = getSlot(store, id)?.keys;
					if (needed !== undefined) takeOut(needed, saved, matches);
					pruneSlot(store, id);
					stores.add(store);
				}
				if (removed.length > 0 && !saves.has(saved)) markOwnerRetired(owner, saved);
			};
			if (keys?.has(admission) === true) {
				forget(keys, admission, matchesOwn);
			} else if (owner.activeUnsaved.has(admission) || owner.retiredAdmissions.has(admission)) {
				// No store holds its command, or the one that did was asked already by another runner that
				// settled the same admission. A store given since never received it.
			} else if (owner.provisionalUnsaved.delete(admission)) {
				// Its runner has not saved it yet, or never will: no store holds its command.
				markOwnerRetired(owner, admission);
			} else if (owner.props.retryCommands !== undefined) {
				stores.add(owner.props.retryCommands);
				markOwnerRetired(owner, admission);
			}
			if (keys !== undefined) {
				for (const saved of keys.keys()) if (saved !== admission) forget(keys, saved, cleared);
				if (keys.size === 0) owner.savedStores.delete(id);
			}
			const deletes: Promise<void>[] = [];
			for (const store of stores) {
				// Also what another provider saved here: it may be unmounted and never settle its own.
				const slot = getSlot(store, id);
				if (slot !== undefined) {
					for (const saved of slot.keys.keys())
						takeOut(slot.keys, saved, saved === admission ? matchesOwn : cleared);
					pruneSlot(store, id);
					if (slot.keys.size > 0) continue;
				}
				const pending = getSlot(store, id)?.pendingSaves;
				const blockedByRetired =
					pending !== undefined &&
					[...pending].some((entry) => entry.owner !== owner && !entry.mayAct());
				const queued = enqueue(store, id, async ({ keys: needed }) => {
					// Another admission may have saved while this waited.
					if (needed.size > 0) return;
					try {
						await store.delete(id);
					} catch {
						// Best effort, see above.
					}
				});
				if (!blockedByRetired) deletes.push(queued);
			}
			await Promise.all(deletes);
		},
	};
}

function defaultDescribe(subject: SubjectRef): string {
	return `${subject.type}:${subject.id}`;
}

/**
 * Tells the provider when React shows and hides it. Rendered before the provider's children and with no
 * output: React runs the layout effects of siblings in order, so on a mount, on a reveal and in Strict
 * Mode's second run `onShow` runs before any layout effect below the provider. The provider's own
 * layout effect would run after all of them.
 */
function VisibilityGate(props: {
	readonly onShow: () => void;
	readonly onHide: () => void;
}): ReactNode {
	const { onShow, onHide } = props;
	const latest = useRef({ onShow, onHide });
	useInsertionEffect(() => {
		latest.current = { onShow, onHide };
	}, [onShow, onHide]);
	useIsomorphicLayoutEffect(() => {
		latest.current.onShow();
		return () => latest.current.onHide();
	}, []);
	return null;
}

/**
 * Holds one access cache, one intent registry and one mutation runner for its subtree. Concurrent
 * server renders and different users never see each other's state: providers share only the order of
 * saves and deletes, and which of them are still needed, in one `retryCommands` object given to
 * several of them. Changing the actor or tenant replaces the runner (and its
 * in-page commands); changing any scope part drops cached answers of the old scope, and the cache
 * then reads only the new scope. The replaced runner sends nothing more (`SCOPE_CHANGED`), and a
 * mutation it already sent never reaches the new identity's callbacks: an invitation it issues is
 * reported with `delivery: "failed"` and its token is handed to nobody, unless its handoff had
 * already started. Unmounting the provider also stops its runner, but replaces nobody: a mutation
 * already sent is settled and still reaches the callbacks this provider was given. While a
 * `<Suspense>` fallback or an `<Activity>` hides the provider, its runner is stopped in the same way.
 * Access that a sent mutation changed meanwhile, or whose answer expired, is read again once the
 * provider is shown. A write that was waiting when the provider was hidden is not sent afterwards either.
 *
 * `scope` must describe the credential the `client` sends right now. The kit cannot check this:
 * no operation returns the authenticated actor. When the session changes (sign-out, account or
 * tenant switch, policy rollout, MFA step-up), including from another tab, the application must
 * pass the new scope before the client sends anything under the new credential. See DESIGN.md,
 * "Keeping the scope in step with the session".
 */
export function SharingProvider(props: SharingProviderProps): ReactNode {
	const scope = useMemo(
		() => normalizeScope(props.scope),
		[props.scope.actor, props.scope.tenant, props.scope.policy, props.scope.context],
	);
	// Callbacks are read through their owner so a new function identity does not rebuild the runner.
	// A new actor or tenant gets a new owner, and the old one keeps the callbacks it last had.
	const owner = useMemo<CallbackOwner>(
		() => ({
			props,
			savedStores: new Map(),
			activeUnsaved: new Set(),
			provisionalUnsaved: new Map(),
			skippedStores: new Map(),
			retiredAdmissions: new Set(),
			replaced: false,
		}),
		[scope.actor, scope.tenant],
	);
	const committedOwner = useRef(owner);
	// The scope on screen: a mutation of an earlier scope finishing later can never invalidate (and
	// so re-read under the current credential) that earlier scope's cache key.
	const scopeKeyNow = baseScopeKey(scope);
	const currentScope = useRef(scopeKeyNow);
	/** Resources out of date since this provider was hidden, read again once it is shown. */
	const pendingInvalidations = useRef(
		new Map<string, { readonly scope: SharingScope; readonly resource: SharingResource }>(),
	);
	// Published on commit, not during render: React may suspend or discard a render, and the identity
	// still on screen must keep its own callbacks and scope. An insertion effect runs within the
	// commit itself, before any layout effect, and does not warn in a React 18 server render as a
	// layout effect does. Unmounting replaces nobody.
	useInsertionEffect(() => {
		owner.props = props;
		if (committedOwner.current !== owner) committedOwner.current.replaced = true;
		committedOwner.current = owner;
		if (currentScope.current !== scopeKeyNow) pendingInvalidations.current.clear();
		currentScope.current = scopeKeyNow;
	}, [owner, props, scopeKeyNow]);
	/** Whether new work may start and unsent work may be sent. What was sent settles either way. */
	const mounted = useRef(true);
	useInsertionEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	// Hiding the provider behind a `<Suspense>` fallback, or in an `<Activity>`, ends its layout effects
	// but not its insertion effects, and React 18 never ends the latter when it then unmounts the hidden
	// tree. `false` until `VisibilityGate` first runs, because an `<Activity>` may mount it hidden.
	// Without a DOM no layout effect runs, so a server render counts as visible.
	const visible = useRef(typeof document === "undefined");
	/** How often this provider was hidden, so that a call waiting meanwhile can tell on reveal. */
	const visibilityEpoch = useRef(0);
	/** The committed access cache. */
	const currentAccess = useRef<SharingAccessStore | undefined>(undefined);
	/** Whether an answer of `store` for `forScope` is still on screen, or will be on reveal. */
	const isCurrent = (store: SharingAccessStore, forScope: SharingScope): boolean =>
		mounted.current &&
		store === currentAccess.current &&
		baseScopeKey(forScope) === currentScope.current;
	const deferRead = (staleScope: SharingScope, resource: SharingResource): void => {
		pendingInvalidations.current.set(scopeKey(staleScope, resource), {
			scope: staleScope,
			resource,
		});
	};

	const access = useMemo(() => {
		const store: SharingAccessStore = createSharingAccessStore(
			withAccessVisibility(
				{
					client: props.client,
					actions: props.actions ?? {},
					...(props.freshForMs === undefined ? {} : { freshForMs: props.freshForMs }),
					...(props.now === undefined ? {} : { now: props.now }),
				},
				{
					// Also asked for the scope: a new one is current from its commit, while the store keeps
					// the entries of the last until `retain()` runs in a passive effect.
					canRefresh: (forScope) => visible.current && isCurrent(store, forScope),
					onDeferredRefresh: (staleScope, resource) => {
						if (isCurrent(store, staleScope)) deferRead(staleScope, resource);
					},
				},
			),
		);
		return store;
	}, [
		props.client,
		props.actions?.members,
		props.actions?.invitations,
		props.actions?.ownership,
		props.actions?.audit,
		props.freshForMs,
	]);
	useInsertionEffect(() => {
		currentAccess.current = access;
		// Another cache, or none after an unmount, has nothing out of date to read again.
		return () => pendingInvalidations.current.clear();
	}, [access]);
	const onShow = useCallback(() => {
		visible.current = true;
		const pending = [...pendingInvalidations.current.values()];
		pendingInvalidations.current.clear();
		for (const { scope: staleScope, resource } of pending) {
			if (baseScopeKey(staleScope) === currentScope.current)
				void currentAccess.current?.invalidate(staleScope, resource);
		}
	}, []);
	const onHide = useCallback(() => {
		visible.current = false;
		visibilityEpoch.current += 1;
	}, []);

	const hasInvitation = props.onInvitationIssued !== undefined;
	const hasResolver = props.resolveOutcome !== undefined;
	const hasAcknowledger = props.acknowledgeDuplicateRisk !== undefined;
	const retention = props.retryWindow?.serverRetentionMs;
	const runner = useMemo(() => {
		const now = () => (owner.props.now ?? Date.now)();
		const isActive = () => !owner.replaced && mounted.current && visible.current;
		const registry = createIntentRegistry({
			...(props.intentStore === undefined ? {} : { store: props.intentStore }),
			...(retention === undefined ? {} : { retryWindow: { serverRetentionMs: retention } }),
			...(props.newKey === undefined
				? {}
				: { newKey: () => (owner.props.newKey as () => string)() }),
			now,
		});
		const options: SharingMutationRunnerOptions = {
			client: props.client,
			registry,
			now,
			isActive,
			onChanged: (changedScope, resource) => {
				// Nothing shows the cache this runner was made with once another one replaced it.
				if (!isCurrent(access, changedScope)) return;
				// Also while hidden: whoever follows the cache then knows at once that it is out of date, and does
				// not show the earlier answer on reveal. The store itself puts the read off until then.
				void access.invalidate(changedScope, resource);
			},
			...(hasInvitation
				? {
						onInvitationIssued: (issued) => {
							// The runner contains the throw and reports `delivery: "failed"`.
							if (owner.replaced) throw new Error("The actor or tenant changed");
							return (owner.props.onInvitationIssued as InvitationIssuedCallback)(issued);
						},
					}
				: {}),
			...(hasResolver
				? {
						resolveOutcome: async (query) => {
							if (owner.replaced) return "unknown";
							const answer = await (owner.props.resolveOutcome as OutcomeResolver)(query);
							return owner.replaced ? "unknown" : answer;
						},
					}
				: {}),
			...(hasAcknowledger
				? {
						acknowledgeDuplicateRisk: async (intent) => {
							if (owner.replaced) return false;
							const acknowledged = await (
								owner.props.acknowledgeDuplicateRisk as DuplicateRiskAcknowledger
							)(intent);
							return owner.replaced ? false : acknowledged;
						},
					}
				: {}),
		};
		return createSharingMutationRunner(
			withActivityEpoch(
				withKeyedRetryCommands(
					options,
					ownedRetryCommands(
						owner,
						isActive,
						backendIdOf(props.intentStore),
						() => visibilityEpoch.current,
					),
				),
				() => visibilityEpoch.current,
			),
		);
		// The owner stands for the credential (actor, tenant), which the in-page commands belong to.
	}, [
		props.client,
		props.intentStore,
		access,
		owner,
		retention,
		props.newKey !== undefined,
		hasInvitation,
		hasResolver,
		hasAcknowledger,
	]);

	// Shared by every panel of this provider, so sibling panels on one resource list the same
	// unresolved intents. A new runner (actor or tenant change) starts empty.
	const unresolved = useMemo(() => createUnresolvedStore(runner), [runner]);

	useEffect(() => {
		access.retain(scope);
	}, [access, scope]);
	useEffect(() => () => access.clear(), [access]);

	// Application formatting callbacks are contained: a throw falls back to the default text, so a
	// broken translation never takes the sharing UI down mid-render.
	const t = useMemo(() => {
		const format = createMessageFormatter(props.messages, props.formatMessage);
		return (key: SharingMessageKey, params: SharingMessageParams = {}) => {
			try {
				const text = format(key, params);
				if (typeof text === "string") return text;
			} catch {
				// fall through
			}
			return interpolate(DEFAULT_MESSAGES[key] ?? "", params);
		};
	}, [props.messages, props.formatMessage]);
	const describeSubject = useMemo(() => {
		const describe = props.describeSubject;
		if (describe === undefined) return defaultDescribe;
		return (subject: SubjectRef) => {
			try {
				const text = describe(subject);
				if (typeof text === "string" && text !== "") return text;
			} catch {
				// fall through
			}
			return defaultDescribe(subject);
		};
	}, [props.describeSubject]);

	// This render's clock, not the committed one: a component mounted in this very render reads it.
	const renderNow = props.now ?? Date.now;
	const value = useMemo<SharingContextValue>(
		() => ({
			scope,
			access,
			runner,
			client: props.client,
			offerWithoutHint: props.offerWithoutHint === true,
			searchDirectory: props.searchDirectory,
			describeSubject,
			t,
			now: renderNow,
		}),
		[
			scope,
			access,
			runner,
			props.client,
			props.offerWithoutHint,
			props.searchDirectory,
			describeSubject,
			t,
			renderNow,
		],
	);
	return (
		<SharingContext.Provider value={value}>
			<UnresolvedContext.Provider value={unresolved}>
				<VisibilityGate onShow={onShow} onHide={onHide} />
				{props.children}
			</UnresolvedContext.Provider>
		</SharingContext.Provider>
	);
}
