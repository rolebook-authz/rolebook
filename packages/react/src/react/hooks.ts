import {
	useCallback,
	useEffect,
	useInsertionEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	useTransition,
} from "react";
import { ACCESS_LOADING, type SharingAccessState, type SharingHint } from "../core/access.js";
import { AUDIT_LOADING, readAuditPage, type SharingAuditState } from "../core/audit.js";
import type { SharingKitUnavailableCode } from "../core/errors.js";
import type { SharingMutationOutcome, UnresolvedIntent } from "../core/mutations.js";
import {
	commandInputFromProjection,
	projectCommand,
	type SharingKitCommand,
} from "../core/projection.js";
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

/**
 * Whether the calling component is on screen: `false` until its layout effects first run, because an
 * `<Activity>` may mount it hidden, and while a `<Suspense>` fallback or an `<Activity>` hides it.
 * Hiding ends its layout effects but not its insertion effects, and React 18 also never ends the
 * insertion effects of a component it unmounts while hidden, so only this stops a callback kept from one.
 */
function useVisible(): { readonly current: boolean } {
	const visible = useRef(false);
	useIsomorphicLayoutEffect(() => {
		visible.current = true;
		return () => {
			visible.current = false;
		};
	}, []);
	return visible;
}

// A hidden Activity can render without connecting layout effects. Only calls
// from this commit may wait for a parent layout effect to confirm visibility.
function connectingLayout() {
	const layout = { visible: false, connecting: true };
	queueMicrotask(() => {
		layout.connecting = false;
	});
	return layout;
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
	// Only a committed view can start work. A child layout effect runs before this
	// hook's layout effect, including on Suspense reveal and Strict Mode replay.
	const active = useRef<typeof view | undefined>(undefined);
	const visibility = useRef({ visible: false, connecting: false });
	useInsertionEffect(() => {
		active.current = view;
		if (!visibility.current.visible) visibility.current = connectingLayout();
		return () => {
			active.current = undefined;
		};
	});
	useIsomorphicLayoutEffect(() => {
		visibility.current.visible = true;
		return () => {
			if (!active.current) return;
			// Strict Mode can replay layout effects immediately without another render.
			visibility.current = connectingLayout();
			// Suspense may otherwise reuse a memoized subtree without rendering the
			// hook. Give the reveal its own insertion phase, even with stable props.
			setSnapshot((previous) => ({ ...previous }));
		};
	}, []);
	const current = useCallback(
		() => (active.current === view ? visibility.current : undefined),
		[view],
	);
	const update = useCallback(
		(change: (value: T) => T) => {
			setSnapshot((previous) => {
				if (previous.view !== view) return previous;
				const value = change(previous.value);
				// Nothing renders again for a value that is shown already, such as `loading` on mount.
				return Object.is(value, previous.value) ? previous : { view, value };
			});
		},
		[view],
	);
	return [snapshot.view === view ? snapshot.value : initial, update, current, view] as const;
}

/**
 * The cached access description of one resource in the provider's scope. Loads on mount. A `reload`
 * kept from an earlier scope, resource or client, or from a component that has unmounted or is hidden,
 * does nothing.
 */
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
	const view = useMemo(() => ({ access, scope, resource }), [access, scope, resource]);
	/** The view on screen, while mounted. */
	const liveView = useRef<typeof view | undefined>(undefined);
	useInsertionEffect(() => {
		liveView.current = view;
		return () => {
			if (liveView.current === view) liveView.current = undefined;
		};
	}, [view]);
	const visible = useVisible();
	const reload = useCallback(() => {
		if (liveView.current !== view || !visible.current) return;
		void view.access.load(view.scope, view.resource, { force: true });
	}, [view, visible]);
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

const MUTATION_VIEW = Symbol("mutationView");

/**
 * What identifies the view `mutations` belongs to: another value after any change of scope, resource or
 * runner. Compare it by identity only. `undefined` for an object `useSharingMutations` did not return.
 *
 * @internal
 */
export function mutationViewOf(mutations: SharingMutations): unknown {
	return (mutations as { readonly [MUTATION_VIEW]?: unknown })[MUTATION_VIEW];
}

// A transition may suspend a render after a request has already started. Track
// work outside the render lanes so its settlement cannot overtake its start.
function createPendingRequests() {
	const requests = new Set<symbol>();
	const listeners = new Set<() => void>();
	function notify() {
		for (const listener of listeners) listener();
	}
	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		busy: () => requests.size > 0,
		start() {
			const request = Symbol();
			requests.add(request);
			if (requests.size === 1) notify();
			return () => {
				requests.delete(request);
				if (requests.size === 0) notify();
			};
		},
	};
}

/**
 * Mutations of one resource in the provider's scope. Results that arrive after the scope or the
 * resource changed are dropped, and the first render after such a change already starts empty, so
 * one actor's outcome is never shown to another. A method kept from before the change, or from a
 * component that has unmounted or is hidden, does nothing and answers `blocked` with
 * `RESOURCE_UNAVAILABLE`.
 */
export function useSharingMutations(resourceInput: SharingResource): SharingMutations {
	const { runner, scope } = useSharingContext();
	const intents = useUnresolvedStore();
	const resource = useResource(resourceInput);
	const [outcome, update, current, view] = useViewState<SharingMutationOutcome | undefined>(
		runner,
		scope,
		resource,
		undefined,
	);
	const [, confirmLayout] = useTransition();
	const pending = useMemo(createPendingRequests, [runner, scope, resource]);
	const busy = useSyncExternalStore(pending.subscribe, pending.busy, pending.busy);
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
		async (
			operation: (captured: unknown) => Promise<SharingMutationOutcome>,
			command?: SharingKitCommand,
		): Promise<SharingMutationOutcome> => {
			const layout = current();
			if (!layout || (!layout.visible && !layout.connecting))
				return { status: "blocked", reason: "RESOURCE_UNAVAILABLE" };
			let captured: unknown = command;
			if (!layout.visible) {
				// Give the parent layout effect this turn to reconnect. Capture the caller's
				// input synchronously, just as the runner does on the normal visible path.
				if (command !== undefined) {
					try {
						captured = commandInputFromProjection(projectCommand(command));
					} catch {
						// Keep invalid input distinct from an omitted retry command.
						captured = null;
					}
				}
				// Give this check pending state of its own. If an Activity is still hidden,
				// React must revisit even a memoized consumer on synchronous reveal, so
				// the hidden call cannot use the reveal's layout token.
				const connected = await new Promise<boolean>((resolve) => {
					confirmLayout(() => {
						queueMicrotask(() => resolve(layout.visible));
					});
				});
				if (!connected || !current()?.visible)
					return { status: "blocked", reason: "RESOURCE_UNAVAILABLE" };
			}
			const finish = pending.start();
			try {
				const result = await operation(captured);
				// Suspense disconnects layout effects while hidden. The updater still checks
				// the view, so a completion can settle safely before that same view reappears.
				update(() => result);
				return result;
			} finally {
				finish();
				// Always re-list: sibling panels on this resource share the list, even when this one
				// has gone. The listing is keyed by this hook's scope, so no other view reads it.
				refresh();
			}
		},
		[refresh, update, current, pending, confirmLayout],
	);

	const result: SharingMutations = {
		busy,
		outcome,
		unresolved: listed.unresolved,
		unresolvedError: listed.error,
		capabilities: runner.capabilities,
		submit: (command) => run((captured) => runner.submit(scope, captured, resource), command),
		retry: (intentId, command) =>
			run(
				(captured) =>
					runner.retry(
						scope,
						resource,
						intentId,
						captured === undefined ? {} : { command: captured },
					),
				command,
			),
		reconcile: (intentId) => run(() => runner.reconcile(scope, resource, intentId)),
		abandon: (intentId) => run(() => runner.abandon(scope, resource, intentId)),
		release: (intentId) => run(() => runner.release(scope, resource, intentId)),
		refresh,
		clearOutcome: () => update(() => undefined),
	};
	// Not enumerable, so that an application that logs, compares or serializes the result never sees it.
	return Object.defineProperty(result, MUTATION_VIEW, { value: view });
}

/**
 * Audit history of one resource, newest first, read page by page. Changing the scope, resource,
 * client or page size starts again at `loading`, from the first render after the change.
 */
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
	// Each older-page request owns a distinct pending state. Only the latest ready page can be extended,
	// even if a caller holds on to loadMore across a reload of the same view.
	type Page = Extract<SharingAuditState, { status: "ready" }>;
	type Request = { view: typeof current; state: SharingAuditState };
	type Reveal = { layout: ReturnType<typeof connectingLayout>; page: Page | undefined };
	const latest = useRef<Request | undefined>(undefined);
	const reveal = useRef<Reveal | undefined>(undefined);
	const start = useCallback(
		(page?: Page) => {
			const pending: SharingAuditState =
				page === undefined ? AUDIT_LOADING : { ...page, loadingMore: true };
			const request: Request = { view: current, state: pending };
			latest.current = request;
			update(() => pending);
			void readAuditPage(client, resource, pageSize, page?.events ?? [], page?.nextCursor).then(
				(next) => {
					if (latest.current !== request) return;
					request.state = next;
					update(() => next);
				},
			);
		},
		[client, resource, pageSize, current, update],
	);
	const read = useCallback(
		(page?: Page) => {
			const layout = current();
			if (!layout || (page !== undefined && latest.current?.state !== page)) return;
			const request = latest.current;
			if (layout.connecting && request?.view === current) {
				// On reveal, a child or this hook's owner can request a read before
				// an ancestor provider reopens. Wait for all layout effects, keeping
				// a reload ahead of pagination and only for the same live request.
				if (page !== undefined && reveal.current?.layout === layout) return;
				const queued = { layout, page };
				reveal.current = queued;
				queueMicrotask(() => {
					if (reveal.current !== queued) return;
					reveal.current = undefined;
					if (current() === layout && layout.visible && latest.current === request)
						start(queued.page);
				});
			} else if (layout.visible) start(page);
		},
		[current, start],
	);
	const reload = useCallback(() => read(), [read]);

	useEffect(() => {
		reload();
		return () => {
			latest.current = undefined;
			reveal.current = undefined;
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
