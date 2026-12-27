/**
 * The one way the browser changes who it is acting as: sign in, sign out, switch organization, or
 * find out that the server no longer agrees with the page.
 */
import type { QueryClient } from "@tanstack/react-query";

/** The two router methods used here. */
export interface RouterCache {
	clearCache(): void;
	invalidate(options: { readonly forcePending: true }): Promise<void>;
}

export interface ScopeSession {
	/** True from before the change until the page has loaded again as the new scope. */
	readonly isChanging: () => boolean;
	readonly subscribe: (listener: () => void) => () => void;
	/**
	 * Hides the page, drops everything cached, runs `action`, and loads the page again, also when
	 * `action` fails: the server then says who is signed in. The failure is thrown after that. A
	 * change asked for while another is running is ignored.
	 */
	readonly change: (action?: () => Promise<unknown>) => Promise<void>;
}

export function createScopeSession(queryClient: QueryClient, router: RouterCache): ScopeSession {
	let changing = false;
	const listeners = new Set<() => void>();
	const set = (value: boolean) => {
		changing = value;
		for (const listener of listeners) listener();
	};
	const drop = async () => {
		// Cancelling first aborts the requests. `clear()` then forgets the queries, so an answer
		// that arrives anyway belongs to an entry that nothing can read.
		await queryClient.cancelQueries();
		queryClient.clear();
		router.clearCache();
	};
	return {
		isChanging: () => changing,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async change(action = async () => {}) {
			if (changing) return;
			set(true);
			try {
				await drop();
				await action();
			} finally {
				// Again, for anything that was read or written while the action ran.
				await drop();
				try {
					// `forcePending` waits for the new load. Without it the router first shows its old
					// matches again, and keeps them cached if the load ends in a redirect.
					await router.invalidate({ forcePending: true });
				} finally {
					set(false);
				}
			}
		},
	};
}
