import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from "react";
import {
	createSharingAccessStore,
	type SharingAccessStore,
	type SharingActionMap,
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
	type OutcomeResolver,
	type RetryCommandStore,
	type SharingMutationRunner,
} from "../core/mutations.js";
import {
	baseScopeKey,
	normalizeScope,
	type SharingResource,
	type SharingScope,
	type SubjectRef,
} from "../core/scope.js";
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

function defaultDescribe(subject: SubjectRef): string {
	return `${subject.type}:${subject.id}`;
}

/**
 * Holds one access cache, one intent registry and one mutation runner for its subtree. Nothing is
 * shared between providers or kept at module level, so concurrent server renders and different
 * users never see each other's state. Changing the actor or tenant replaces the runner (and its
 * in-page commands); changing any scope part drops cached answers of the old scope, and the cache
 * then reads only the new scope.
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
	// Callbacks are read through a ref so a new function identity does not rebuild the runner.
	const latest = useRef(props);
	latest.current = props;
	// The scope this provider renders now, updated during render so that a mutation of an earlier
	// scope finishing later can never invalidate (and so re-read under the current credential) that
	// earlier scope's cache key.
	const currentScope = useRef(baseScopeKey(scope));
	currentScope.current = baseScopeKey(scope);

	const access = useMemo(
		() =>
			createSharingAccessStore({
				client: props.client,
				actions: props.actions ?? {},
				...(props.freshForMs === undefined ? {} : { freshForMs: props.freshForMs }),
				...(props.now === undefined ? {} : { now: props.now }),
			}),
		[
			props.client,
			props.actions?.members,
			props.actions?.invitations,
			props.actions?.ownership,
			props.actions?.audit,
			props.freshForMs,
		],
	);

	const hasInvitation = props.onInvitationIssued !== undefined;
	const hasResolver = props.resolveOutcome !== undefined;
	const hasRetryStore = props.retryCommands !== undefined;
	const hasAcknowledger = props.acknowledgeDuplicateRisk !== undefined;
	const retention = props.retryWindow?.serverRetentionMs;
	const runner = useMemo(() => {
		const now = () => (latest.current.now ?? Date.now)();
		const registry = createIntentRegistry({
			...(props.intentStore === undefined ? {} : { store: props.intentStore }),
			...(retention === undefined ? {} : { retryWindow: { serverRetentionMs: retention } }),
			...(props.newKey === undefined
				? {}
				: { newKey: () => (latest.current.newKey as () => string)() }),
			now,
		});
		return createSharingMutationRunner({
			client: props.client,
			registry,
			now,
			onChanged: (changedScope, resource) => {
				if (baseScopeKey(changedScope) !== currentScope.current) return;
				void access.invalidate(changedScope, resource);
			},
			...(hasInvitation
				? {
						onInvitationIssued: (issued) =>
							(latest.current.onInvitationIssued as InvitationIssuedCallback)(issued),
					}
				: {}),
			...(hasResolver
				? { resolveOutcome: (query) => (latest.current.resolveOutcome as OutcomeResolver)(query) }
				: {}),
			...(hasRetryStore
				? {
						retryCommands: {
							save: (id, command) =>
								(latest.current.retryCommands as RetryCommandStore).save(id, command),
							load: (id) => (latest.current.retryCommands as RetryCommandStore).load(id),
							delete: (id) => (latest.current.retryCommands as RetryCommandStore).delete(id),
						},
					}
				: {}),
			...(hasAcknowledger
				? {
						acknowledgeDuplicateRisk: (intent) =>
							(latest.current.acknowledgeDuplicateRisk as DuplicateRiskAcknowledger)(intent),
					}
				: {}),
		});
		// The credential (actor, tenant) is part of the identity of the runner's in-page commands.
	}, [
		props.client,
		props.intentStore,
		access,
		scope.actor,
		scope.tenant,
		retention,
		props.newKey !== undefined,
		hasInvitation,
		hasResolver,
		hasRetryStore,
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
			now: () => (latest.current.now ?? Date.now)(),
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
		],
	);
	return (
		<SharingContext.Provider value={value}>
			<UnresolvedContext.Provider value={unresolved}>{props.children}</UnresolvedContext.Provider>
		</SharingContext.Provider>
	);
}
