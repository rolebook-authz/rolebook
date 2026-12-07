import type { RolebookActions, RolebookSharingClient, ServerScope } from "./transport.js";

export interface ReadyScope {
	readonly status: "ready";
	readonly server: ServerScope;
	readonly client: RolebookSharingClient;
	readonly epoch: number;
}

/**
 * - `inert`: nothing read yet (also every server render).
 * - `verifying`: a scope read is in flight. `previous` is kept for display identity only: the
 *   provider hides it and nothing in it is interactive.
 * - `ready`: the server's current actor, organization and policy, with a client bound to them.
 * - `signed_out`, `no_active_organization`, `unavailable`: terminal until a trigger reads again.
 */
export type ScopeState =
	| { readonly status: "inert" }
	| { readonly status: "verifying"; readonly previous?: ReadyScope; readonly epoch: number }
	| ReadyScope
	| { readonly status: "signed_out" }
	| { readonly status: "no_active_organization" }
	| { readonly status: "unavailable"; readonly code: string };

export interface ScopeController {
	getSnapshot(): ScopeState;
	subscribe(listener: () => void): () => void;
	/** Attach focus, visibility and channel listeners, register for local changes, and read. */
	start(): void;
	/** Detach everything and discard any read in flight. Idempotent. */
	stop(): void;
	/** This client changed the session or organization, or a Sharing call answered 401. */
	localChange(): void;
	retry(): void;
}

interface ChannelLike {
	postMessage(message: unknown): void;
	close(): void;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
}

interface EventTargetLike {
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

/** The globals the controller uses, injectable for tests. Read only by `start()`. */
export interface ScopeEnvironment {
	readonly window?: EventTargetLike;
	readonly document?: EventTargetLike & { readonly visibilityState?: string };
	readonly BroadcastChannel?: new (name: string) => ChannelLike;
}

export interface ScopeControllerOptions {
	readonly rolebook: RolebookActions;
	readonly channelName?: string;
	readonly env?: ScopeEnvironment;
	readonly timeoutMs?: number;
}

export const SCOPE_CHANGED_MESSAGE = Object.freeze({ v: 1, type: "scope-changed" });
export const INERT: ScopeState = Object.freeze({ status: "inert" });

function isScopeChanged(data: unknown): boolean {
	if (typeof data !== "object" || data === null) return false;
	const record = data as Record<string, unknown>;
	return Object.keys(record).length === 2 && record.v === 1 && record.type === "scope-changed";
}

function sameScope(a: ServerScope, b: ServerScope): boolean {
	return a.actor === b.actor && a.tenant === b.tenant && a.policy === b.policy;
}

/**
 * The non-React scope controller. The constructor reads no global and does no I/O. Every
 * trigger publishes `verifying` synchronously, before it starts the read; a result from an older
 * epoch is discarded; a failure never restores the previous scope; terminal states do not retry on
 * their own.
 */
export function createScopeController(options: ScopeControllerOptions): ScopeController {
	const rolebook = options.rolebook;
	const channelName = options.channelName ?? "rolebook.scope.v1";
	const timeoutMs = options.timeoutMs ?? 10_000;
	let state: ScopeState = INERT;
	let epoch = 0;
	let started = false;
	let inflight: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let channel: ChannelLike | undefined;
	let unregister: (() => void) | undefined;
	let detach: (() => void) | undefined;
	const listeners = new Set<() => void>();

	function publish(next: ScopeState): void {
		state = next;
		for (const listener of Array.from(listeners)) listener();
	}

	function post(): void {
		try {
			channel?.postMessage(SCOPE_CHANGED_MESSAGE);
		} catch {
			// A closed or failing channel only loses the courtesy signal; focus still covers it.
		}
	}

	function previousOf(current: ScopeState): ReadyScope | undefined {
		if (current.status === "ready") return current;
		if (current.status === "verifying") return current.previous;
		return undefined;
	}

	function cancel(): void {
		inflight?.abort();
		inflight = undefined;
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	function beginVerify(): void {
		if (!started) return;
		cancel();
		const mine = ++epoch;
		const previous = previousOf(state);
		publish(
			Object.freeze(
				previous === undefined
					? { status: "verifying" as const, epoch: mine }
					: { status: "verifying" as const, previous, epoch: mine },
			),
		);
		const abort = new AbortController();
		inflight = abort;
		timer = setTimeout(() => abort.abort(), timeoutMs);
		let read: ReturnType<RolebookActions["fetchScope"]>;
		try {
			read = rolebook.fetchScope(abort.signal);
		} catch {
			read = Promise.resolve({ kind: "unavailable", code: "NETWORK" });
		}
		read.then(
			(result) => settle(mine, previous, result),
			() => settle(mine, previous, { kind: "unavailable", code: "NETWORK" }),
		);
	}

	function settle(
		mine: number,
		previous: ReadyScope | undefined,
		result: Awaited<ReturnType<RolebookActions["fetchScope"]>>,
	): void {
		if (!started || mine !== epoch) return;
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		inflight = undefined;
		if (result.kind === "ready") {
			if (previous !== undefined && sameScope(previous.server, result.scope)) {
				publish(
					Object.freeze({
						status: "ready",
						server: previous.server,
						client: previous.client,
						epoch: mine,
					}),
				);
				return;
			}
			let client: RolebookSharingClient;
			try {
				client = rolebook.sharingClientFor(result.scope, result.sharingBase, () =>
					controller.localChange(),
				);
			} catch {
				publish(Object.freeze({ status: "unavailable", code: "CLIENT_UNAVAILABLE" }));
				if (previous !== undefined) post();
				return;
			}
			publish(Object.freeze({ status: "ready", server: result.scope, client, epoch: mine }));
			if (previous !== undefined) post();
			return;
		}
		publish(
			Object.freeze(
				result.kind === "unavailable"
					? { status: "unavailable" as const, code: result.code }
					: { status: result.kind },
			),
		);
		if (previous !== undefined) post();
	}

	const controller: ScopeController = {
		getSnapshot: () => state,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		start() {
			if (started) return;
			started = true;
			const env = options.env ?? (globalThis as unknown as ScopeEnvironment);
			const onFocus = () => beginVerify();
			const onVisibility = () => {
				if (env.document?.visibilityState === "visible") beginVerify();
			};
			env.window?.addEventListener("focus", onFocus);
			env.document?.addEventListener("visibilitychange", onVisibility);
			if (typeof env.BroadcastChannel === "function") {
				try {
					channel = new env.BroadcastChannel(channelName);
					channel.onmessage = (event) => {
						if (isScopeChanged(event.data)) beginVerify();
					};
				} catch {
					channel = undefined;
				}
			}
			detach = () => {
				env.window?.removeEventListener("focus", onFocus);
				env.document?.removeEventListener("visibilitychange", onVisibility);
			};
			unregister = rolebook.register(controller);
			beginVerify();
		},
		stop() {
			if (!started) return;
			started = false;
			epoch += 1;
			cancel();
			detach?.();
			detach = undefined;
			if (channel !== undefined) {
				channel.onmessage = null;
				try {
					channel.close();
				} catch {
					// Already closed.
				}
				channel = undefined;
			}
			unregister?.();
			unregister = undefined;
		},
		localChange: () => beginVerify(),
		retry: () => beginVerify(),
	};
	return controller;
}
