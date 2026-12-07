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
	useState,
	useSyncExternalStore,
} from "react";
import {
	createScopeController,
	INERT,
	type ReadyScope,
	type ScopeState,
} from "../client/controller.js";
import type { RolebookActions } from "../client/transport.js";
import { ScopeEnvironmentContext } from "./environment.js";
import { ScopedSharing } from "./scoped-sharing.js";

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

/** Cancel an activation inside the retained previous view before any of its handlers runs. */
function fence(event: SyntheticEvent): void {
	event.preventDefault();
	event.stopPropagation();
}

function fenceKey(event: KeyboardEvent): void {
	if (ACTIVATION_KEYS.has(event.key)) fence(event);
}

/**
 * Binds the React sharing kit to the Better Auth session. The server-derived actor, organization
 * and policy come only from `GET /rolebook/scope`; `scopeContext` adds application view identity.
 * Any change of either remounts the kit view. While a scope is re-read the previous view stays
 * mounted but hidden and `aria-busy`, and a capture-phase fence cancels every click, submit and
 * activation key inside it before its own handlers run, so none of its controls can start an
 * operation. Terminal states unmount it. Operations already in flight (a durable `execute`) are not
 * cancelled.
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
	const [controller] = useState(() =>
		createScopeController({
			rolebook: authClient.rolebook,
			...(environment === undefined ? {} : { env: environment }),
		}),
	);
	const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, serverINERT);
	useEffect(() => {
		controller.start();
		return () => controller.stop();
	}, [controller]);

	let body: ReactNode;
	const ready: ReadyScope | undefined =
		state.status === "ready" ? state : state.status === "verifying" ? state.previous : undefined;
	if (ready !== undefined) {
		let composed: SharingScope | undefined;
		try {
			composed = normalizeScope({
				...ready.server,
				...(scopeContext === undefined ? {} : { context: scopeContext }),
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
					onClickCapture={verifying ? fence : undefined}
					onSubmitCapture={verifying ? fence : undefined}
					onKeyDownCapture={verifying ? fenceKey : undefined}
					onKeyUpCapture={verifying ? fenceKey : undefined}
				>
					<ScopedSharing
						key={baseScopeKey(composed)}
						composed={composed}
						serverClient={ready.client}
						kitProps={kitProps}
					/>
				</div>
			);
		}
	} else if (state.status === "signed_out") body = signedOut;
	else if (state.status === "no_active_organization") body = noActiveOrganization;
	else if (state.status === "unavailable")
		body = unavailable ? unavailable(state.code, controller.retry) : null;
	else body = fallback;

	return <ScopeStateContext.Provider value={state}>{body}</ScopeStateContext.Provider>;
}
