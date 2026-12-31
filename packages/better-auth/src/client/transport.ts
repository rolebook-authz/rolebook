import { createSharingClient, type SharingClient, SharingHttpError } from "@rolebook/client";
import type { SharingResourceConfigurations } from "@rolebook/sharing";

/** The actor, organization and policy label the server derived from the authoritative session. */
export interface ServerScope {
	readonly actor: string;
	readonly tenant: string;
	readonly policy: string;
}

/** One `GET /rolebook/scope` answer, strictly classified. */
export type ScopeRead =
	| { readonly kind: "ready"; readonly scope: ServerScope; readonly sharingBase: string }
	| { readonly kind: "no_active_organization" }
	| { readonly kind: "signed_out" }
	| { readonly kind: "unavailable"; readonly code: string };

/** The Sharing client the kit uses: the existing POST client, bound to one server scope. */
export type RolebookSharingClient = SharingClient<SharingResourceConfigurations>;

export interface RolebookActions {
	/** Read the session scope through Better Auth's configured `$fetch` (never ambient `fetch`). */
	fetchScope(signal?: AbortSignal): Promise<ScopeRead>;
	/**
	 * The existing `@rolebook/client` POST client for one server scope. It sends cookies and only
	 * the `x-rolebook-actor` / `x-rolebook-tenant` refusal headers. A 401 calls
	 * `onUnauthenticated()` and is rethrown unchanged.
	 */
	sharingClientFor(
		server: ServerScope,
		sharingBase: string,
		onUnauthenticated: () => void,
	): RolebookSharingClient;
	/** Receive this client's local session/organization changes; returns an unregister function. */
	register(controller: { localChange(): void }): () => void;
}

/** The `$fetch` Better Auth passes to `getActions`, as far as this module uses it. */
export type BetterAuthFetch = (
	path: string,
	options: {
		readonly method: "GET";
		readonly signal: AbortSignal;
		readonly throw: false;
		readonly headers: Record<string, string>;
		readonly onRequest: (context: { readonly url: URL | string }) => void;
	},
) => Promise<{ readonly data: unknown; readonly error: unknown }>;

export const SCOPE_TIMEOUT_MS = 10_000;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SCOPE_PATH = "/rolebook/scope";

/**
 * The values of exactly `keys`, when `value` is a plain object whose own enumerable keys are
 * exactly those and each is an own, enumerable data property; otherwise `undefined`. A
 * non-enumerable expected key cannot stand in for an extra enumerable one, and an enumerable
 * symbol key is extra too. Values are read from the property descriptors, so an accessor is
 * refused without ever being called.
 */
function exactValues(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const own = Object.keys(value);
	if (own.length !== keys.length) return undefined;
	if (
		Object.getOwnPropertySymbols(value).some((symbol) =>
			Object.prototype.propertyIsEnumerable.call(value, symbol),
		)
	)
		return undefined;
	const values: Record<string, unknown> = {};
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (
			descriptor === undefined ||
			descriptor.enumerable !== true ||
			!Object.hasOwn(descriptor, "value")
		)
			return undefined;
		values[key] = descriptor.value;
	}
	return values;
}

function label(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= max;
}

/** Strictly decode a scope body; anything else is `undefined`. */
export function decodeScope(
	body: unknown,
):
	| { readonly kind: "ready"; readonly scope: ServerScope }
	| { readonly kind: "no_active_organization" }
	| undefined {
	const terminal = exactValues(body, ["status"]);
	if (terminal !== undefined && terminal.status === "no_active_organization")
		return { kind: "no_active_organization" };
	const ready = exactValues(body, ["status", "scope"]);
	if (ready === undefined || ready.status !== "ready") return undefined;
	const scope = exactValues(ready.scope, ["actor", "tenant", "policy"]);
	if (scope === undefined) return undefined;
	const { actor, tenant, policy } = scope;
	if (!label(actor, 128) || !label(tenant, 128) || !label(policy, 512)) return undefined;
	return { kind: "ready", scope: Object.freeze({ actor, tenant, policy }) };
}

function errorDetails(error: unknown): {
	readonly status: number | undefined;
	readonly code: string | undefined;
} {
	if (typeof error !== "object" || error === null) return { status: undefined, code: undefined };
	const record = error as {
		readonly status?: unknown;
		readonly error?: unknown;
		readonly code?: unknown;
	};
	const status = typeof record.status === "number" ? record.status : undefined;
	const nested =
		typeof record.error === "object" && record.error !== null
			? (record.error as { readonly code?: unknown }).code
			: undefined;
	const code =
		typeof nested === "string" ? nested : typeof record.code === "string" ? record.code : undefined;
	return { status, code };
}

/** The Sharing base URL from the resolved scope URL: the same origin and path prefix. */
function sharingBaseFrom(resolved: string | undefined): string | undefined {
	if (resolved === undefined) return undefined;
	let url: URL;
	try {
		url = new URL(resolved);
	} catch {
		return undefined;
	}
	if (!url.pathname.endsWith(SCOPE_PATH)) return undefined;
	return `${url.origin}${url.pathname.slice(0, -"/scope".length)}`;
}

export async function fetchScope(
	$fetch: BetterAuthFetch,
	signal?: AbortSignal,
	timeoutMs = SCOPE_TIMEOUT_MS,
): Promise<ScopeRead> {
	const network = { kind: "unavailable", code: "NETWORK" } as const;
	if (signal?.aborted) return network;
	const controller = new AbortController();
	let stop: (reason: unknown) => void;
	const stopped = new Promise<undefined>((resolve) => {
		stop = (reason) => {
			resolve(undefined);
			controller.abort(reason);
		};
	});
	const onAbort = () => stop(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => stop(new Error("scope read timed out")), timeoutMs);
	let resolved: string | undefined;
	try {
		const request = $fetch(SCOPE_PATH, {
			method: "GET",
			signal: controller.signal,
			throw: false,
			headers: { accept: "application/json" },
			onRequest: (context) => {
				resolved = String(context.url);
			},
		});
		// A custom transport may ignore abort. The race also observes any late rejection.
		const result = await Promise.race([stopped, request]);
		if (result === undefined || controller.signal.aborted) return network;
		if (result.error !== null && result.error !== undefined) {
			const { status, code } = errorDetails(result.error);
			if (status === 401 && code === "UNAUTHENTICATED") return { kind: "signed_out" };
			if (code !== undefined && CODE.test(code)) return { kind: "unavailable", code };
			return { kind: "unavailable", code: status === undefined ? "NETWORK" : `HTTP_${status}` };
		}
		const decoded = decodeScope(result.data);
		if (decoded === undefined) return { kind: "unavailable", code: "UNEXPECTED_RESPONSE" };
		if (decoded.kind === "no_active_organization") return decoded;
		const sharingBase = sharingBaseFrom(resolved);
		if (sharingBase === undefined) return { kind: "unavailable", code: "UNEXPECTED_RESPONSE" };
		return { kind: "ready", scope: decoded.scope, sharingBase };
	} catch {
		return network;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

const METHODS = [
	"authorize",
	"permissions",
	"describeAccess",
	"describeInheritedAccess",
	"describeAccessDetails",
	"listAccessible",
	"auditHistory",
	"execute",
	"explain",
] as const;

const DELEGATED_METHODS = [
	"check",
	"issueRoot",
	"issueChild",
	"narrow",
	"revoke",
	"listGrants",
	"resolveOutcome",
] as const;

export function sharingClientFor(
	server: ServerScope,
	sharingBase: string,
	onUnauthenticated: () => void,
	customFetch?: (input: string, init: RequestInit) => Promise<Response>,
): RolebookSharingClient {
	const inner = createSharingClient<SharingResourceConfigurations>({
		baseUrl: sharingBase,
		credentials: "include",
		...(customFetch === undefined ? {} : { fetch: customFetch }),
		headers: { "x-rolebook-actor": server.actor, "x-rolebook-tenant": server.tenant },
	});
	/**
	 * Forward only the methods `source` actually offers (an older client has no inherited or
	 * details description, or no delegated namespace); an absent method stays absent.
	 */
	const wrap = (source: object, methods: readonly string[]): Record<string, unknown> => {
		const wrapped: Record<string, unknown> = {};
		for (const method of methods) {
			const candidate: unknown = (source as Record<string, unknown>)[method];
			if (typeof candidate !== "function") continue;
			const call = candidate as (input: unknown) => Promise<unknown>;
			wrapped[method] = async (input: unknown) => {
				try {
					return await call(input);
				} catch (error) {
					if (error instanceof SharingHttpError && error.status === 401) {
						try {
							onUnauthenticated();
						} catch {
							// A listener's failure never replaces the original error.
						}
					}
					throw error;
				}
			};
		}
		return wrapped;
	};
	const wrapped = wrap(inner, METHODS);
	// The delegated operations go only to this server's plugin routes. One the server does not serve
	// answers 404: `UNKNOWN_OPERATION` from a kit with delegated operations, an empty 404 without
	// them. Either is the client's ordinary error, never retried elsewhere.
	const delegated: unknown = inner.delegated;
	if (typeof delegated === "object" && delegated !== null)
		wrapped.delegated = Object.freeze(wrap(delegated, DELEGATED_METHODS));
	return Object.freeze(wrapped) as unknown as RolebookSharingClient;
}
