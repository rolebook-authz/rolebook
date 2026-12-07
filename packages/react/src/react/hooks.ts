import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ACCESS_LOADING, type SharingAccessState, type SharingHint } from "../core/access.js";
import { AUDIT_LOADING, readAuditPage, type SharingAuditState } from "../core/audit.js";
import type { SharingKitUnavailableCode } from "../core/errors.js";
import type { SharingMutationOutcome, UnresolvedIntent } from "../core/mutations.js";
import type { SharingKitCommand } from "../core/projection.js";
import { normalizeResource, type SharingResource, scopeKey } from "../core/scope.js";
import { useSharingContext, useUnresolvedStore } from "./context.js";
import { NO_UNRESOLVED } from "./unresolved.js";

function useResource(resource: SharingResource): SharingResource {
	return useMemo(() => normalizeResource(resource), [resource.type, resource.id]);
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
	const [busyCount, setBusyCount] = useState(0);
	const [outcome, setOutcome] = useState<SharingMutationOutcome | undefined>(undefined);
	const generation = useRef(0);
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
		generation.current += 1;
		setOutcome(undefined);
		setBusyCount(0);
		refresh();
		const onStorage = () => refresh();
		const target = typeof window === "undefined" ? undefined : window;
		target?.addEventListener("storage", onStorage);
		return () => {
			generation.current += 1;
			target?.removeEventListener("storage", onStorage);
		};
	}, [refresh]);

	const run = useCallback(
		async (operation: () => Promise<SharingMutationOutcome>) => {
			const current = generation.current;
			setBusyCount((count) => count + 1);
			try {
				const result = await operation();
				if (generation.current === current) setOutcome(result);
				return result;
			} finally {
				if (generation.current === current) setBusyCount((count) => Math.max(0, count - 1));
				// Always re-list: sibling panels on this resource share the list, even when this one
				// has gone. The listing is keyed by this hook's scope, so no other view reads it.
				refresh();
			}
		},
		[refresh],
	);

	return {
		busy: busyCount > 0,
		outcome,
		unresolved: listed.unresolved,
		unresolvedError: listed.error,
		capabilities: runner.capabilities,
		submit: (command) => run(() => runner.submit(scope, command)),
		retry: (intentId, command) =>
			run(() => runner.retry(scope, resource, intentId, command === undefined ? {} : { command })),
		reconcile: (intentId) => run(() => runner.reconcile(scope, resource, intentId)),
		abandon: (intentId) => run(() => runner.abandon(scope, resource, intentId)),
		release: (intentId) => run(() => runner.release(scope, resource, intentId)),
		refresh,
		clearOutcome: () => setOutcome(undefined),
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
	const [state, setState] = useState<SharingAuditState>(AUDIT_LOADING);
	const generation = useRef(0);

	const reload = useCallback(() => {
		const current = ++generation.current;
		setState(AUDIT_LOADING);
		void readAuditPage(client, resource, pageSize, []).then((next) => {
			if (generation.current === current) setState(next);
		});
	}, [client, resource, pageSize]);

	useEffect(() => {
		reload();
		return () => {
			generation.current += 1;
		};
		// The scope is part of the identity: another actor or tenant reads from the start.
	}, [reload, scope]);

	const loadMore = useCallback(() => {
		if (state.status !== "ready" || state.nextCursor === undefined || state.loadingMore) return;
		const current = generation.current;
		const previous = state.events;
		setState({ ...state, loadingMore: true });
		void readAuditPage(client, resource, pageSize, previous, state.nextCursor).then((next) => {
			if (generation.current === current) setState(next);
		});
	}, [client, resource, pageSize, state]);

	return { state, loadMore, reload };
}

/** The provider's message formatter. */
export function useSharingMessages() {
	return useSharingContext().t;
}
