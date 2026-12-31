/**
 * What the connector reports to the host. Events carry codes and counts only: no tenant, subject,
 * resource or command identifier, and never a key, token or signature.
 */
export type ConsoleConnectorEvent =
	| { readonly type: "connected"; readonly primary: boolean }
	| {
			readonly type: "disconnected";
			readonly code: number;
			/** Milliseconds until the next attempt; absent when the connector will not reconnect. */
			readonly retryInMs?: number;
	  }
	| {
			/** The connector stopped reconnecting: authentication, environment or version refusal. */
			readonly type: "halted";
			readonly code: number;
	  }
	| {
			readonly type: "command";
			readonly name: string;
			readonly outcome: "applied" | "already_applied" | "answered" | "refused" | "failed";
			readonly code?: string;
	  }
	| {
			readonly type: "audit";
			readonly sent: number;
			readonly acknowledged: boolean;
			/** Why the console refused the batch; absent when it was acknowledged. */
			readonly reason?: "not_primary" | "invalid";
	  }
	| {
			/** An `audit.list` page that could not be read, by fixed reason. */
			readonly type: "audit_read";
			readonly reason:
				| "invalid_audit_row"
				| "reader_contract"
				| "unsupported_database"
				| "read_failed";
	  }
	| { readonly type: "frame_rejected"; readonly reason: "malformed" | "oversized" | "overloaded" };

export type ConsoleConnectorEventType = ConsoleConnectorEvent["type"];

export interface ConsoleConnectorEvents {
	/** Subscribe; returns the unsubscribe function. Listener failures are swallowed. */
	on<T extends ConsoleConnectorEventType>(
		type: T,
		listener: (event: Extract<ConsoleConnectorEvent, { type: T }>) => void,
	): () => void;
}

export function createEventHub(): ConsoleConnectorEvents & {
	emit(event: ConsoleConnectorEvent): void;
} {
	const listeners = new Map<string, Set<(event: never) => void>>();
	return {
		on(type, listener) {
			if (typeof listener !== "function") throw new TypeError("Invalid listener");
			let set = listeners.get(type);
			if (!set) listeners.set(type, (set = new Set()));
			const entry = listener as (event: never) => void;
			set.add(entry);
			return () => {
				set.delete(entry);
			};
		},
		emit(event) {
			for (const listener of listeners.get(event.type) ?? []) {
				try {
					const returned = (listener as (event: ConsoleConnectorEvent) => unknown)(event);
					void Promise.resolve(returned).catch(ignore);
				} catch {
					// A host listener cannot change connector behaviour.
				}
			}
		},
	};
}

/** A rejection or event deliberately left unobserved. */
export const ignore = (): undefined => undefined;
