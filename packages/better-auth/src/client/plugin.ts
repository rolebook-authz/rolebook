import type { BetterAuthClientPlugin } from "better-auth/client";
import { atom } from "nanostores";
import type { RolebookPlugin } from "../plugin.js";
import {
	type BetterAuthFetch,
	fetchScope,
	type RolebookActions,
	type ServerScope,
	sharingClientFor,
} from "./transport.js";

/**
 * Better Auth client paths after which the session's actor or active organization may have
 * changed. A successful call through this auth client re-reads the Rolebook scope.
 */
export function changesScope(path: string): boolean {
	return (
		/^\/organization\/(set-active|create|delete|leave|remove-member|accept-invitation)$/.test(
			path,
		) ||
		/^\/sign-(in|up)\//.test(path) ||
		path === "/sign-out" ||
		path === "/revoke-session" ||
		path === "/revoke-sessions" ||
		path === "/revoke-other-sessions" ||
		path === "/update-session" ||
		path === "/delete-user"
	);
}

type ClientOptions = {
	readonly fetchOptions?: {
		readonly customFetchImpl?: (
			input: string | URL | Request,
			init?: RequestInit,
		) => Promise<Response>;
	};
};

/**
 * The Better Auth client plugin. `authClient.rolebook` reads the session scope through Better
 * Auth's configured `$fetch` and builds the existing `@rolebook/client` POST client for it. The
 * server endpoints are not Better Auth actions, so they add no other client methods.
 */
export function rolebookClient() {
	const controllers = new Set<{ localChange(): void }>();
	const $rolebookScopeSignal = atom(false);
	return {
		id: "rolebook",
		$InferServerPlugin: {} as RolebookPlugin,
		getAtoms: () => ({ $rolebookScopeSignal }),
		atomListeners: [
			{
				signal: "$rolebookScopeSignal",
				matcher: changesScope,
				callback: () => {
					for (const controller of Array.from(controllers)) {
						try {
							controller.localChange();
						} catch {
							// One controller's failure does not stop the others.
						}
					}
				},
			},
		],
		getActions: ($fetch: unknown, _store: unknown, options: unknown) => {
			const customFetch = (options as ClientOptions | undefined)?.fetchOptions?.customFetchImpl;
			const actions: RolebookActions = Object.freeze({
				fetchScope: (signal?: AbortSignal) => fetchScope($fetch as BetterAuthFetch, signal),
				sharingClientFor: (
					server: ServerScope,
					sharingBase: string,
					onUnauthenticated: () => void,
				) =>
					sharingClientFor(
						server,
						sharingBase,
						onUnauthenticated,
						customFetch === undefined
							? undefined
							: (input: string, init: RequestInit) => customFetch(input, init),
					),
				register: (controller: { localChange(): void }) => {
					controllers.add(controller);
					return () => {
						controllers.delete(controller);
					};
				},
			});
			return { rolebook: actions };
		},
	} satisfies BetterAuthClientPlugin;
}
