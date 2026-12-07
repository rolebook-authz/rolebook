import type { ScopeEnvironment } from "../src/client/controller.js";
import type {
	RolebookActions,
	RolebookSharingClient,
	ScopeRead,
	ServerScope,
} from "../src/client/transport.js";

export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((a, b) => {
		resolve = a;
		reject = b;
	});
	return { promise, resolve, reject };
}

/** An in-memory event target. */
export class Target {
	readonly listeners = new Map<string, Set<() => void>>();
	visibilityState = "visible";
	addEventListener(type: string, listener: () => void) {
		let set = this.listeners.get(type);
		if (!set) this.listeners.set(type, (set = new Set()));
		set.add(listener);
	}
	removeEventListener(type: string, listener: () => void) {
		this.listeners.get(type)?.delete(listener);
	}
	dispatch(type: string) {
		for (const listener of Array.from(this.listeners.get(type) ?? [])) listener();
	}
	count(): number {
		let total = 0;
		for (const set of this.listeners.values()) total += set.size;
		return total;
	}
}

/** A same-origin channel bus that, like BroadcastChannel, never delivers to the sender. */
export function channelBus() {
	const open = new Set<FakeChannel>();
	class FakeChannel {
		onmessage: ((event: { readonly data: unknown }) => void) | null = null;
		closed = false;
		constructor(readonly name: string) {
			open.add(this);
		}
		postMessage(data: unknown) {
			if (this.closed) throw new Error("closed");
			for (const other of Array.from(open))
				if (other !== this && other.name === this.name)
					queueMicrotask(() => other.onmessage?.({ data }));
		}
		close() {
			this.closed = true;
			open.delete(this);
		}
	}
	return { BroadcastChannel: FakeChannel, open };
}

export function environment(bus?: ReturnType<typeof channelBus>) {
	const window = new Target();
	const document = new Target();
	const env: ScopeEnvironment = {
		window,
		document,
		...(bus ? { BroadcastChannel: bus.BroadcastChannel as never } : {}),
	};
	return { env, window, document };
}

/** Programmable `RolebookActions`: each `fetchScope` returns the next queued deferred. */
export function fakeActions() {
	const reads: { signal: AbortSignal | undefined; answer: Deferred<ScopeRead> }[] = [];
	const clients: { server: ServerScope; client: RolebookSharingClient }[] = [];
	const registered = new Set<{ localChange(): void }>();
	const actions: RolebookActions = {
		fetchScope(signal) {
			const answer = deferred<ScopeRead>();
			reads.push({ signal, answer });
			return answer.promise;
		},
		sharingClientFor(server) {
			const client = { server } as unknown as RolebookSharingClient;
			clients.push({ server, client });
			return client;
		},
		register(controller) {
			registered.add(controller);
			return () => registered.delete(controller);
		},
	};
	return { actions, reads, clients, registered };
}

export const SCOPE_A: ServerScope = { actor: "alice", tenant: "acme", policy: "static:4.0.0" };
export const SCOPE_B: ServerScope = { actor: "alice", tenant: "bobco", policy: "static:4.0.0" };

export function ready(scope: ServerScope): ScopeRead {
	return { kind: "ready", scope, sharingBase: "http://app.test/api/auth/rolebook" };
}

export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
