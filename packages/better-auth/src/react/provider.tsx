import {
	baseScopeKey,
	normalizeScope,
	type SharingProviderProps,
	type SharingScope,
} from "@rolebook/react";
import {
	createContext,
	type KeyboardEvent,
	type ReactNode,
	type SyntheticEvent,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	createScopeController,
	INERT,
	type ReadyScope,
	type ScopeController,
	type ScopeEnvironment,
	type ScopeState,
} from "../client/controller.js";
import { actionsIdentity } from "../client/tenancy-client.js";
import type { RolebookActions, RolebookSharingClient, ServerScope } from "../client/transport.js";
import { ScopeEnvironmentContext, transportKey } from "./environment.js";
import { ScopedSharing } from "./scoped-sharing.js";
import type { ProviderWrites } from "./shared-permissions.js";

export type RolebookSharingProviderProps = Omit<SharingProviderProps, "client" | "scope"> & {
	/** The Better Auth client created with `rolebookClient()`. */
	readonly authClient: { readonly rolebook: RolebookActions };
	/**
	 * Application context for view and cache identity only (an MFA level, an impersonation
	 * session). It is never sent to the server and never authorizes anything.
	 */
	readonly scopeContext?: SharingScope["context"];
	/** Shown before the first scope read completes, and on the server. */
	readonly fallback?: ReactNode;
	readonly signedOut?: ReactNode;
	readonly noActiveOrganization?: ReactNode;
	readonly unavailable?: (code: string, retry: () => void) => ReactNode;
};

const ScopeStateContext = createContext<ScopeState>(INERT);

/** The provider's current scope state (`inert` outside a provider and on the server). */
export function useRolebookScope(): ScopeState {
	return useContext(ScopeStateContext);
}

function serverINERT(): ScopeState {
	return INERT;
}

/** Keys that activate a focused control. */
const ACTIVATION_KEYS: ReadonlySet<string> = new Set(["Enter", " ", "Spacebar"]);

/** Cancel an activation inside the view before any of its handlers runs. */
function fence(event: SyntheticEvent): void {
	event.preventDefault();
	event.stopPropagation();
}

/**
 * A predicate that is true only while `controller` shows exactly the ready scope `client` and
 * `server` belong to. It reads the controller's live snapshot, never the rendered one, so it turns
 * false synchronously when a read starts or the scope changes, before React commits anything.
 */
function liveReady(
	controller: ScopeController,
	client: RolebookSharingClient | undefined,
	server: ServerScope | undefined,
): () => boolean {
	return () => {
		if (client === undefined || server === undefined) return false;
		const live = controller.getSnapshot();
		return (
			live.status === "ready" &&
			live.client === client &&
			live.server.actor === server.actor &&
			live.server.tenant === server.tenant &&
			live.server.policy === server.policy
		);
	};
}

/** The ready scope and scope context the last committed ready view was composed with. */
interface Committed {
	readonly client: RolebookSharingClient;
	readonly server: ServerScope;
	readonly scopeContext: SharingScope["context"] | undefined;
}

function sameScope(a: ServerScope, b: ServerScope): boolean {
	return a.actor === b.actor && a.tenant === b.tenant && a.policy === b.policy;
}

/**
 * Records the ready view the provider last committed, in a layout effect so it is in place before
 * anything else runs. It is rendered only while there is a ready scope: on the server the store
 * snapshot is always `inert`, so this component, and its layout effect, never renders there, and
 * React 18 has no layout effect to warn about whether or not `document` exists. Unmounting it, when
 * the scope stops being ready or retained, clears the record; `ready -> verifying -> ready` keeps
 * it mounted.
 */
function CommitRecorder({
	committed,
	state,
	scopeContext,
}: {
	readonly committed: { current: Committed | undefined };
	readonly state: ScopeState;
	readonly scopeContext: SharingScope["context"] | undefined;
}): null {
	useLayoutEffect(() => {
		if (state.status === "ready")
			committed.current = { client: state.client, server: state.server, scopeContext };
	}, [committed, state, scopeContext]);
	useLayoutEffect(
		() => () => {
			committed.current = undefined;
		},
		[committed],
	);
	return null;
}

/** One controller and the identity of the auth client actions it was built for. */
interface Binding {
	readonly identity: object;
	readonly controller: ScopeController;
}

function bind(rolebook: RolebookActions, environment: ScopeEnvironment | undefined): Binding {
	// Construction is inert: no global, no listener, no read until the effect starts it.
	return {
		identity: actionsIdentity(rolebook),
		controller: createScopeController({
			rolebook,
			...(environment === undefined ? {} : { env: environment }),
		}),
	};
}

/**
 * The controller for the current auth client. A different `authClient.rolebook` (another auth
 * client) replaces it during this same render, before any child renders, so the
 * new controller's `inert` snapshot is what this render shows: no ready view of the previous
 * client is ever rendered for the new one. The effect then stops the old controller and starts
 * the new one. The environment is read when a controller is built, as before; a new context
 * value alone does not rebuild it.
 */
function useBinding(rolebook: RolebookActions, environment: ScopeEnvironment | undefined): Binding {
	const [binding, setBinding] = useState(() => bind(rolebook, environment));
	// `authClient.rolebook` is a fresh proxy on every read: compare the stable identity instead.
	if (binding.identity === actionsIdentity(rolebook)) return binding;
	const next = bind(rolebook, environment);
	setBinding(next);
	return next;
}

/**
 * Binds the React sharing kit to the Better Auth session. The server-derived actor, organization
 * and policy come only from `GET /rolebook/scope`; `scopeContext` adds application view identity.
 * Any change of either, or of the Sharing client serving them, remounts the kit view. A different
 * `authClient` replaces the scope controller and shows `fallback` until the new client's scope is
 * read. While a scope is re-read the previous view stays
 * mounted (with the `scopeContext` it was committed with) but hidden and `aria-busy`, and a
 * capture-phase fence cancels every click, submit and activation key inside it before its own
 * handlers run, so none of its controls can start an operation. The fence and the view's reads
 * and invitation delivery consult the controller's live state, so they close the moment a read
 * starts, before React re-renders. Terminal states unmount it. Operations already in flight (a
 * durable `execute`) are not cancelled, but their invitation tokens reach no closed view.
 */
export function RolebookSharingProvider(props: RolebookSharingProviderProps): ReactNode {
	const {
		authClient,
		scopeContext,
		fallback = null,
		signedOut = null,
		noActiveOrganization = null,
		unavailable,
		...kitProps
	} = props;
	const environment = useContext(ScopeEnvironmentContext);
	const [writes] = useState<ProviderWrites>(() => ({ running: 0, started: 0 }));
	const { controller } = useBinding(authClient.rolebook, environment);
	const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, serverINERT);
	useEffect(() => {
		controller.start();
		return () => controller.stop();
	}, [controller]);

	const ready: ReadyScope | undefined =
		state.status === "ready" ? state : state.status === "verifying" ? state.previous : undefined;
	// While a scope is verified the retained view keeps the context it was committed with: a new
	// `scopeContext` then would otherwise remount it against the previous scope's client. The
	// committed view is matched by its client and scope, not by object identity, so a read that
	// settles to the same scope and a second verification that starts before React commits that
	// `ready` still keep it.
	const committed = useRef<Committed | undefined>(undefined);
	const retained = committed.current;
	const viewContext =
		state.status === "verifying" &&
		state.previous !== undefined &&
		retained !== undefined &&
		retained.client === state.previous.client &&
		sameScope(retained.server, state.previous.server)
			? retained.scopeContext
			: scopeContext;
	const isLiveReady = useMemo(
		() => liveReady(controller, ready?.client, ready?.server),
		[controller, ready?.client, ready?.server],
	);
	// Always attached and decided live: a click, submit or activation key dispatched after the
	// scope was invalidated but before React re-rendered is cancelled too.
	const handlers = useMemo(
		() => ({
			onClickCapture: (event: SyntheticEvent) => {
				if (!isLiveReady()) fence(event);
			},
			onSubmitCapture: (event: SyntheticEvent) => {
				if (!isLiveReady()) fence(event);
			},
			onKeyDownCapture: (event: KeyboardEvent) => {
				if (ACTIVATION_KEYS.has(event.key) && !isLiveReady()) fence(event);
			},
			onKeyUpCapture: (event: KeyboardEvent) => {
				if (ACTIVATION_KEYS.has(event.key) && !isLiveReady()) fence(event);
			},
		}),
		[isLiveReady],
	);

	let body: ReactNode;
	if (ready !== undefined) {
		let composed: SharingScope | undefined;
		try {
			composed = normalizeScope({
				...ready.server,
				...(viewContext === undefined ? {} : { context: viewContext }),
			});
		} catch {
			composed = undefined;
		}
		if (composed === undefined) {
			body = unavailable ? unavailable("INVALID_SCOPE_CONTEXT", controller.retry) : null;
		} else {
			const verifying = state.status === "verifying";
			body = (
				<div
					hidden={verifying || undefined}
					aria-busy={verifying || undefined}
					data-rolebook-scope={state.status}
					{...handlers}
				>
					<ScopedSharing
						key={`${baseScopeKey(composed)}\u0000${transportKey(ready.client)}`}
						composed={composed}
						serverClient={ready.client}
						kitProps={kitProps}
						isLiveReady={isLiveReady}
						liveScope={controller.getSnapshot}
						writes={writes}
					/>
				</div>
			);
		}
	} else if (state.status === "signed_out") body = signedOut;
	else if (state.status === "no_active_organization") body = noActiveOrganization;
	else if (state.status === "unavailable")
		body = unavailable ? unavailable(state.code, controller.retry) : null;
	else body = fallback;

	return (
		<ScopeStateContext.Provider value={state}>
			{ready === undefined ? null : (
				<CommitRecorder committed={committed} state={state} scopeContext={scopeContext} />
			)}
			{body}
		</ScopeStateContext.Provider>
	);
}
