import {
	useCallback,
	useEffect,
	useInsertionEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { ACCESS_LOADING, type SharingAccessState, type SharingHint } from "../core/access.js";
import { AUDIT_LOADING, readAuditPage, type SharingAuditState } from "../core/audit.js";
import type { SharingKitUnavailableCode } from "../core/errors.js";
import type { SharingMutationOutcome, UnresolvedIntent } from "../core/mutations.js";
import type { SharingKitCommand } from "../core/projection.js";
import {
	normalizeResource,
	type SharingResource,
	type SharingScope,
	scopeKey,
} from "../core/scope.js";
import { useIsomorphicLayoutEffect } from "./a11y.js";
import { useSharingContext, useUnresolvedStore } from "./context.js";
import { NO_UNRESOLVED } from "./unresolved.js";

function useResource(resource: SharingResource): SharingResource {
	return useMemo(() => normalizeResource(resource), [resource.type, resource.id]);
}

/** Reset before children see another view's state. Only a commit retires the old callbacks. */
function useViewState<T>(
	owner: object,
	scope: SharingScope,
	resource: SharingResource,
	initial: T,
	pageSize?: number,
) {
	// Each visit has its own identity, even when navigating from A to B and back to A.
	const view = useMemo(
		() => ({ owner, scope, resource, pageSize }),
		[owner, scope, resource, pageSize],
	);
	const [snapshot, setSnapshot] = useState({ view, value: initial });
	if (snapshot.view !== view) setSnapshot({ view, value: initial });
	// Publish only committed identities, before a child's layout effect can submit.
	const active = useRef<typeof view | undefined>(undefined);
	useInsertionEffect(() => {
		active.current = view;
		return () => {
			active.current = undefined;
		};
	}, [view]);
	// Suspense disconnects layout effects but leaves insertion effects connected.
	// Keep visibility independent of a resource switch in a still-visible tree.
	const visible = useRef(true);
	useIsomorphicLayoutEffect(() => {
		visible.current = true;
		return () => {
			visible.current = false;
		};
	}, []);
	const current = useCallback(() => visible.current && active.current === view, [view]);
	const update = useCallback(
		(change: (value: T) => T) => {
			setSnapshot((previous) =>
				previous.view === view ? { view, value: change(previous.value) } : previous,
			);
		},
		[view],
	);
	return [snapshot.view === view ? snapshot.value : initial, update, current] as const;
}

/** The cached access description of one resource in the provider's scope. Loads on mount. */
export function useSharingAccess(resourceInput: SharingResource): {
	readonly state: SharingAccessState;
	readonly reload: () => void;
} {
	const { access, scope } = useSharingContext();
	const resource = useResource(resourceInput);
	const key = useMemo(() => scopeKey(scope, resource), [scope, resource]);
	const subscribe = useCallback(
		(listener: () => void) => access.subscribe(key, listener),
		[access, key],
	);
	const state = useSyncExternalStore(
		subscribe,
		() => access.get(key),
		() => ACCESS_LOADING,
	);
	useEffect(() => {
		// Children's effects run before the provider's: make the current scope the store's only
		// readable scope before reading (an earlier scope's late reads stay fenced out).
		access.retain(scope);
		void access.load(scope, resource);
	}, [access, scope, resource]);
	const reload = useCallback(() => {
		void access.load(scope, resource, { force: true });
	}, [access, scope, resource]);
	return { state, reload };
}

/** Whether a control backed by `hint` is offered. `not_allowed` never is. */
export function useOffered(hint: SharingHint): boolean {
	const { offerWithoutHint } = useSharingContext();
	return hint === "allowed" || (hint === "no_hint" && offerWithoutHint);
}

export interface SharingMutations {
	/** A request of this hook is outstanding. For display only: admission is what prevents duplicates. */
	readonly busy: boolean;
	readonly outcome: SharingMutationOutcome | undefined;
	readonly unresolved: readonly UnresolvedIntent[];
	/** Unresolved intents could not be listed (the intent store is unusable). */
	readonly unresolvedError: SharingKitUnavailableCode | undefined;
	readonly capabilities: {
		readonly retry: boolean;
		readonly resolve: boolean;
		readonly release: boolean;
	};
	submit(command: SharingKitCommand): Promise<SharingMutationOutcome>;
	retry(intentId: string, command?: SharingKitCommand): Promise<SharingMutationOutcome>;
	reconcile(intentId: string): Promise<SharingMutationOutcome>;
	abandon(intentId: string): Promise<SharingMutationOutcome>;
	release(intentId: string): Promise<SharingMutationOutcome>;
	refresh(): void;
	clearOutcome(): void;
}

/**
 * Mutations of one resource in the provider's scope. Results that arrive after the scope or the
 * resource changed are dropped, so one actor's outcome is never shown to another.
 */
export function useSharingMutations(resourceInput: SharingResource): SharingMutations {
	const { runner, scope } = useSharingContext();
	const intents = useUnresolvedStore();
	const resource = useResource(resourceInput);
	const [{ busyCount, outcome }, update, current] = useViewState<{
		busyCount: number;
		outcome: SharingMutationOutcome | undefined;
	}>(runner, scope, resource, { busyCount: 0, outcome: undefined });
	// The unresolved list is shared by every panel of this provider on the same scope and resource,
	// so a change made through one panel shows in its siblings at once.
	const key = useMemo(() => scopeKey(scope, resource), [scope, resource]);
	const subscribe = useCallback(
		(listener: () => void) => intents.subscribe(key, listener),
		[intents, key],
	);
	const listed = useSyncExternalStore(
		subscribe,
		() => intents.get(key),
		() => NO_UNRESOLVED,
	);

	const refresh = useCallback(() => {
		intents.refresh(scope, resource);
	}, [intents, scope, resource]);

	useEffect(() => {
		refresh();
		return intents.watchStorage(scope, resource);
	}, [refresh, intents, scope, resource]);

	const run = useCallback(
		async (operation: () => Promise<SharingMutationOutcome>): Promise<SharingMutationOutcome> => {
			if (!current()) return { status: "blocked", reason: "RESOURCE_UNAVAILABLE" };
			update((state) => ({ ...state, busyCount: state.busyCount + 1 }));
			try {
				const result = await operation();
				// Suspense disconnects layout effects while hidden. The updater still checks
				// the view, so a completion can settle safely before that same view reappears.
				update((state) => ({ ...state, outcome: result }));
				return result;
			} finally {
				// A temporarily hidden view can be shown again. Settle its count even while its
				// effects are disconnected. The update checks the view it belongs to.
				update((state) => ({ ...state, busyCount: state.busyCount - 1 }));
				// Always re-list: sibling panels on this resource share the list, even when this one
				// has gone. The listing is keyed by this hook's scope, so no other view reads it.
				refresh();
			}
		},
		[refresh, update, current],
	);

	return {
		busy: busyCount > 0,
		outcome,
		unresolved: listed.unresolved,
		unresolvedError: listed.error,
		capabilities: runner.capabilities,
		submit: (command) => run(() => runner.submit(scope, command, resource)),
		retry: (intentId, command) =>
			run(() => runner.retry(scope, resource, intentId, command === undefined ? {} : { command })),
		reconcile: (intentId) => run(() => runner.reconcile(scope, resource, intentId)),
		abandon: (intentId) => run(() => runner.abandon(scope, resource, intentId)),
		release: (intentId) => run(() => runner.release(scope, resource, intentId)),
		refresh,
		clearOutcome: () => update((state) => ({ ...state, outcome: undefined })),
	};
}

/** Audit history of one resource, newest first, read page by page. */
export function useAuditLog(
	resourceInput: SharingResource,
	pageSize = 20,
): {
	readonly state: SharingAuditState;
	readonly loadMore: () => void;
	readonly reload: () => void;
} {
	const { client, scope } = useSharingContext();
	const resource = useResource(resourceInput);
	const [state, update, current] = useViewState(client, scope, resource, AUDIT_LOADING, pageSize);
	// Each request owns a distinct pending state. Only the latest ready page can be extended,
	// even if a caller holds on to loadMore across a reload of the same view.
	const latest = useRef<SharingAuditState | undefined>(undefined);
	const read = useCallback(
		(page?: Extract<SharingAuditState, { status: "ready" }>) => {
			if (!current() || (page !== undefined && latest.current !== page)) return;
			const pending: SharingAuditState =
				page === undefined ? { status: "loading" } : { ...page, loadingMore: true };
			latest.current = pending;
			update(() => pending);
			void readAuditPage(client, resource, pageSize, page?.events ?? [], page?.nextCursor).then(
				(next) => {
					if (latest.current !== pending) return;
					latest.current = next;
					update(() => next);
				},
			);
		},
		[client, resource, pageSize, current, update],
	);
	const reload = useCallback(() => read(), [read]);

	useEffect(() => {
		reload();
		return () => {
			latest.current = undefined;
		};
	}, [reload]);

	const loadMore = useCallback(() => {
		if (state.status === "ready" && state.nextCursor !== undefined && !state.loadingMore)
			read(state);
	}, [read, state]);

	return { state, loadMore, reload };
}

/** The provider's message formatter. */
export function useSharingMessages() {
	return useSharingContext().t;
}
