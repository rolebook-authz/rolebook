import { actionsIdentity } from "./tenancy-client.js";
import type {
	RolebookActions,
	RolebookSharingClient,
	ScopeRead,
	ServerScope,
} from "./transport.js";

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
 * What a ready scope's Sharing client was built from, kept off the public snapshot. A client is
 * reused only for the same server scope, the same resolved Sharing base URL and the same actions
 * object (one auth client): never across base URLs or auth clients.
 */
interface Transport {
	readonly sharingBase: string;
	/** `actionsIdentity` of the auth client actions that built the client. */
	readonly client: object;
}

const transports = new WeakMap<ReadyScope, Transport>();

function reusable(
	previous: ReadyScope,
	scope: ServerScope,
	sharingBase: string,
	client: object,
): boolean {
	const transport = transports.get(previous);
	return (
		transport !== undefined &&
		transport.sharingBase === sharingBase &&
		transport.client === client &&
		sameScope(previous.server, scope)
	);
}

/**
 * The non-React scope controller. The constructor reads no global and does no I/O. Every
 * trigger publishes `verifying` synchronously, before it starts the read; a result from an older
 * epoch is discarded; a failure never restores the previous scope; terminal states do not retry on
 * their own.
 *
 * Cross-tab signalling separates origins. A local change (`localChange()`: this auth client's own
 * session or organization calls, `refreshScope()`, a Sharing 401) is announced exactly once, when
 * the read it caused settles, however many triggers it coalesced with. Any other read (start,
 * focus, visibility, a received message, retry) never forwards what it received: it posts only
 * when the server's answer replaced a ready scope this controller had shown with another scope,
 * `signed_out` or `no_active_organization`. A transient failure (`unavailable`) is never such a
 * change, so tabs whose reads fail alternately do not keep each other reading. With an unchanging
 * server every tab posts at most once per change and the exchange always ends. The read timeout
 * settles the attempt by itself, even when the transport ignores its abort signal.
 */
export function createScopeController(options: ScopeControllerOptions): ScopeController {
	const rolebook = options.rolebook;
	const identity = actionsIdentity(rolebook);
	const channelName = options.channelName ?? "rolebook.scope.v1";
	const timeoutMs = options.timeoutMs ?? 10_000;
	let state: ScopeState = INERT;
	let epoch = 0;
	let started = false;
	/** Incremented by every `start()`: a settlement from an earlier run never carries into this one. */
	let run = 0;
	/** A local change is waiting for its read to settle, to be announced once. */
	let announce = false;
	let inflight: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let channel: ChannelLike | undefined;
	let unregister: (() => void) | undefined;
	let detach: (() => void) | undefined;
	const listeners = new Set<() => void>();

	function publish(next: ScopeState): void {
		state = next;
		for (const listener of Array.from(listeners)) {
			// A throwing subscriber neither skips the others nor aborts the transition that published:
			// `beginVerify()` still arms its timeout and starts its read, `settle()` and `stop()` finish.
			try {
				listener();
			} catch {
				// The subscriber's own failure is its own; the controller's state is already published.
			}
		}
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

	function beginVerify(local = false): void {
		if (!started) return;
		if (local) announce = true;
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
		// A subscriber may have stopped the controller or started a newer read synchronously: this
		// attempt is then obsolete and must not open a timer or a request of its own.
		if (!started || mine !== epoch) return;
		const abort = new AbortController();
		inflight = abort;
		/** This attempt settles once: the timeout, an answer or a failure, whichever is first. */
		let attemptSettled = false;
		const finish = (result: ScopeRead): void => {
			if (attemptSettled) return;
			attemptSettled = true;
			settle(mine, previous, result);
		};
		// The timeout settles the attempt itself, so a transport that ignores the abort signal
		// cannot hold `verifying` open; whatever it answers later is discarded.
		timer = setTimeout(() => {
			abort.abort();
			finish({ kind: "unavailable", code: "NETWORK" });
		}, timeoutMs);
		let read: Promise<ScopeRead>;
		try {
			read = rolebook.fetchScope(abort.signal);
		} catch {
			read = Promise.resolve({ kind: "unavailable", code: "NETWORK" });
		}
		read.then(finish, () => finish({ kind: "unavailable", code: "NETWORK" }));
	}

	/**
	 * Publish the result of the current attempt. The pending local announcement is taken before
	 * publishing, so a subscriber that triggers a newer read synchronously starts from a clean
	 * slate; if this attempt is superseded that way, its announcement is handed to the newer read
	 * instead of being posted for a scope nobody shows. An operational failure (`unavailable`,
	 * including a client that cannot be built) is posted only to announce a local change: the
	 * server did not tell this tab anything new, so it never tells the others.
	 */
	function settle(mine: number, previous: ReadyScope | undefined, result: ScopeRead): void {
		if (!started || mine !== epoch) return;
		const myRun = run;
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		inflight = undefined;
		const shouldAnnounce = announce;
		announce = false;
		let next: ScopeState;
		let transition = false;
		if (result.kind === "ready") {
			if (
				previous !== undefined &&
				reusable(previous, result.scope, result.sharingBase, identity)
			) {
				next = Object.freeze({
					status: "ready",
					server: previous.server,
					client: previous.client,
					epoch: mine,
				});
				transports.set(next, { sharingBase: result.sharingBase, client: identity });
			} else {
				let client: RolebookSharingClient | undefined;
				try {
					client = rolebook.sharingClientFor(result.scope, result.sharingBase, () =>
						controller.localChange(),
					);
				} catch {
					client = undefined;
				}
				if (client === undefined) {
					next = Object.freeze({ status: "unavailable", code: "CLIENT_UNAVAILABLE" });
				} else {
					next = Object.freeze({ status: "ready", server: result.scope, client, epoch: mine });
					transports.set(next, { sharingBase: result.sharingBase, client: identity });
					// The same scope through a new transport (another base URL) is not a scope change.
					transition = previous !== undefined && !sameScope(previous.server, result.scope);
				}
			}
		} else if (result.kind === "unavailable") {
			next = Object.freeze({ status: "unavailable", code: result.code });
		} else {
			next = Object.freeze({ status: result.kind });
			transition = previous !== undefined;
		}
		publish(next);
		if (!started || mine !== epoch) {
			// Hand the announcement to the newer read only within this run: a subscriber that
			// called `stop(); start()` began a new run that owes nobody this local change.
			if (shouldAnnounce && started && myRun === run) announce = true;
			return;
		}
		if (shouldAnnounce || transition) post();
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
			run += 1;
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
			announce = false;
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
		localChange: () => beginVerify(true),
		retry: () => beginVerify(),
	};
	return controller;
}
