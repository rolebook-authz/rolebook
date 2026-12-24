import type { BetterAuthClientPlugin } from "better-auth/client";
import { atom } from "nanostores";
import type { RolebookPlugin } from "../plugin.js";
import {
	extendActions,
	type LocalChangeTarget,
	type RolebookTenancyActions,
	signalLocalChange,
} from "./tenancy-client.js";
import {
	type BetterAuthFetch,
	fetchScope,
	type RolebookActions,
	type ServerScope,
	sharingClientFor,
} from "./transport.js";

/**
 * Better Auth client paths after which the session's actor or active organization may have
 * changed. A successful call through this auth client re-reads the Rolebook scope. Beyond the core
 * and organization routes, these are the ones Better Auth's own client plugins answer with
 * `$sessionSignal`: a second factor, impersonation, an account switch, a passkey, a verified phone or
 * email. The rest change the session without that signal: revoking a device session signs out or
 * switches to the next one, deleting an anonymous user signs out, and a SIWE message, a magic link,
 * Google One Tap or a one-time token signs in.
 */
export function changesScope(path: string): boolean {
	// Better Auth's `advanced.skipTrailingSlashes` serves `/sign-out/` as `/sign-out`.
	const route = path === "/" ? path : path.replace(/\/+$/, "");
	return (
		/^\/organization\/(set-active|create|delete|leave|remove-member|accept-invitation)$/.test(
			route,
		) ||
		/^\/sign-(in|up)\//.test(route) ||
		route.startsWith("/two-factor/") ||
		route === "/admin/impersonate-user" ||
		route === "/admin/stop-impersonating" ||
		route === "/multi-session/set-active" ||
		route === "/multi-session/revoke" ||
		route === "/passkey/verify-authentication" ||
		route === "/passkey/verify-registration" ||
		route === "/phone-number/verify" ||
		route === "/email-otp/verify-email" ||
		route === "/verify-email" ||
		route === "/siwe/verify" ||
		route === "/magic-link/verify" ||
		route === "/one-tap/callback" ||
		route === "/one-time-token/verify" ||
		route === "/delete-anonymous-user" ||
		route === "/sign-out" ||
		route === "/revoke-session" ||
		route === "/revoke-sessions" ||
		route === "/revoke-other-sessions" ||
		route === "/update-session" ||
		route === "/delete-user"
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

const SIGNAL = "$rolebookScopeSignal";

/**
 * This auth client's own scope signal atom from the `$store` Better Auth passes to `getActions`.
 * Better Auth 1.7 builds `$store.atoms` from this client's `getAtoms()` call alone, so the atom is
 * never another client's. A minimal or fake store has none: such actions get only `refreshScope()`.
 */
function signalOf(store: unknown): object | undefined {
	try {
		const atoms = (store as { readonly atoms?: Record<string, unknown> } | null | undefined)?.atoms;
		const candidate = atoms?.[SIGNAL];
		return typeof candidate === "object" && candidate !== null ? candidate : undefined;
	} catch {
		return undefined;
	}
}

const PLACEHOLDER_A = "http://a.invalid";
const PLACEHOLDER_B = "http://b.invalid";

/**
 * Parse `raw` as a route URL, recording whether it was absolute. A relative reference resolves
 * against a placeholder origin: parsed against two different placeholders it lands on two
 * different origins. A network-path reference (`//host/...`, or with backslashes) adopts its own
 * host under either placeholder, so it is refused rather than compared on paths alone. An
 * unparseable value is `undefined`.
 */
function parseRouteUrl(raw: string): { readonly absolute: boolean; readonly url: URL } | undefined {
	try {
		return { absolute: true, url: new URL(raw) };
	} catch {
		try {
			const url = new URL(raw, PLACEHOLDER_A);
			const check = new URL(raw, PLACEHOLDER_B);
			if (url.origin === check.origin) return undefined;
			return { absolute: false, url };
		} catch {
			return undefined;
		}
	}
}

/**
 * The Better Auth route path of a request, relative to the auth client's `baseURL`, or `undefined`
 * when the request is not under it: another origin, a path outside the base or one that only
 * shares its prefix (`/api/auth-other` under `/api/auth`), or a URL that does not parse. The query
 * string and fragment are not part of the path, and trailing slashes are stripped (`/sign-out/` is
 * `/sign-out`, as Better Auth's `advanced.skipTrailingSlashes` routes it); the base itself is `/`.
 * An absolute `baseURL` matches only absolute request URLs on its own origin. A relative `baseURL`
 * matches only relative request URLs, compared on paths alone: an absolute request URL against a
 * relative `baseURL` is `undefined`, even one whose host happens to be a placeholder this function
 * uses internally. Network-path references (`//host/...`) and opaque-origin URLs (`mailto:...`,
 * `data:...`) are never this client's routes and also return `undefined`. Never throws.
 */
export function routePathOf(url: unknown, baseURL: unknown): string | undefined {
	try {
		const target = parseRouteUrl(String(url));
		const base = parseRouteUrl(typeof baseURL === "string" && baseURL !== "" ? baseURL : "/");
		if (target === undefined || base === undefined) return undefined;
		if (target.absolute !== base.absolute) return undefined;
		if (target.absolute && (target.url.origin === "null" || target.url.origin !== base.url.origin))
			return undefined;
		const prefix = base.url.pathname.replace(/\/+$/, "");
		const pathname = target.url.pathname;
		if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return undefined;
		const path = pathname.slice(prefix.length).replace(/\/+$/, "");
		return path === "" ? "/" : path;
	} catch {
		return undefined;
	}
}

type FetchPlugin = NonNullable<BetterAuthClientPlugin["fetchPlugins"]>[number];

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The transport Better Fetch would call for `options`, as its `getFetch` picks it: the configured
 * `customFetchImpl`, else the global `fetch`, else `window.fetch`. The custom implementation is
 * called detached, as Better Fetch calls it, and the global ones as methods of their own object,
 * so a browser's native `fetch` never throws `Illegal invocation`.
 */
function transportOf(options: { readonly customFetchImpl?: unknown } | undefined): FetchImpl {
	const custom = options?.customFetchImpl;
	if (typeof custom === "function") {
		const impl = custom as FetchImpl;
		return (input, init) => impl(input, init);
	}
	return (input, init) => {
		if (typeof globalThis.fetch === "function") return globalThis.fetch(input, init);
		const scope = globalThis as { readonly window?: { readonly fetch?: unknown } };
		if (typeof scope.window?.fetch === "function")
			return (scope.window as { readonly fetch: FetchImpl }).fetch(input, init);
		throw new Error("No fetch implementation found");
	};
}

/** Whether an OK, non-HEAD response to `url` is a scope change under `baseURL`. */
function signalsScopeChange(ok: boolean, method: unknown, url: unknown, baseURL: unknown): boolean {
	if (!ok || String(method ?? "GET").toUpperCase() === "HEAD") return false;
	const path = routePathOf(url, baseURL);
	return path !== undefined && changesScope(path);
}

type FetchInit = NonNullable<FetchPlugin["init"]>;
type FetchOptions = Parameters<FetchInit>[1];

interface RequestState {
	readonly managedByBetterFetch: boolean;
	tailInitDone: boolean;
	hasTailOnRequest: boolean;
	tailHookStarted?: boolean;
	tailStillMatches?: () => boolean;
	releaseHook?: (beforeInit?: boolean) => void;
	initHeaders: object | undefined;
	readyToDispatch: boolean;
	expectedContext: object | undefined;
	readonly initBaseURL: unknown;
	resolvedBaseURL: unknown;
	expectedEndpoint: string | undefined;
	activeTransport: FetchImpl | undefined;
	sawTagged: boolean;
	settled: boolean;
	signalled: boolean;
}

// A plugin can cache a delegate and share it even across independently created clients.
const stateOwners = new WeakMap<RequestState, object>();
const allWrappedTransports = new WeakMap<FetchImpl, RequestState>();
const allHeaderStates = new WeakMap<object, RequestState>();
const allSchemaStates = new WeakMap<FetchPlugin, RequestState>();
let globalDispatchingState: RequestState | undefined;
const activeGlobalDispatches = new WeakMap<object, RequestState>();

// Better Fetch spreads enumerable own symbols into the final request context.
const REQUEST_STATE = Symbol("rolebook.request");
const REQUEST_SLOT = Symbol("rolebook.slot");
type RequestSlot = { state?: RequestState };

// A copied options list can expose unreadable views of plugins that Better Fetch
// still iterates through the original list.
function pluginIdOf(candidate: unknown): unknown {
	if (!candidate || typeof candidate !== "object") return undefined;
	try {
		return (candidate as { id?: unknown }).id;
	} catch {
		return undefined;
	}
}

function pluginHasInit(candidate: unknown, fallback = false): boolean {
	try {
		return typeof (candidate as { init?: unknown } | undefined)?.init === "function";
	} catch {
		return fallback;
	}
}

// String-only copies lose the tag. A fresh schema identifies the request even when
// another client has reused its transport, so an unknown schema rules out that fallback.
function stateOfOptions(init: unknown, allowTransportFallback = true): RequestState | undefined {
	if (typeof init !== "object" || init === null) return undefined;
	const record = init as Record<PropertyKey, unknown> & { [REQUEST_STATE]?: RequestState };
	const state = record[REQUEST_STATE];
	if (state) return state;
	const plugins = record.plugins;
	if (Array.isArray(plugins)) {
		const schema = plugins.find((candidate) => pluginIdOf(candidate) === "apply-schema");
		if (schema) return allSchemaStates.get(schema as FetchPlugin);
	}
	// createFetch merges headers into a fresh object per call. A string-only copy
	// can retain it even when the plugin list and request tag are both gone.
	const byTransport =
		typeof record.customFetchImpl === "function"
			? allWrappedTransports.get(record.customFetchImpl as FetchImpl)
			: undefined;
	if (typeof record.headers === "object" && record.headers !== null) {
		const byHeaders = allHeaderStates.get(record.headers);
		if (byHeaders !== undefined)
			return byTransport === undefined || byTransport === byHeaders ? byHeaders : undefined;
	}
	// A borrowed transport alone cannot identify a pending initializer.
	if (
		allowTransportFallback &&
		byTransport !== undefined &&
		(!byTransport.initHeaders || record.headers === undefined)
	)
		return byTransport;
	return undefined;
}

// Better Fetch 1.3.3 probes pipeTo after all request hooks return. Wait for that
// read before accepting untagged delegates: a later hook can still abort dispatch.
// A plugin can replace even a captured hook before collection. Keep the probe
// active, but only fall back to eager readiness if no wrapper can signal.
function armContextDispatch(
	context: Record<string, unknown>,
	state: RequestState,
	allowEager = true,
): void {
	if (context.customFetchImpl === state.activeTransport) state.expectedContext = context;
	const installed =
		!("pipeTo" in context) &&
		Reflect.defineProperty(context, "pipeTo", {
			configurable: true,
			get() {
				Reflect.deleteProperty(context, "pipeTo");
				if (!state.tailHookStarted) state.readyToDispatch = true;
				return undefined;
			},
		});
	// Only inspect the live hook when a locked context rules out the probe.
	if (!installed && (allowEager || !state.tailStillMatches?.())) state.readyToDispatch = true;
}

function endpointKeyOf(input: unknown): string | undefined {
	const parsed = parseRouteUrl(String(input));
	if (!parsed || parsed.url.origin === "null") return undefined;
	const path = parsed.url.pathname.replace(/\/+$/, "");
	return parsed.absolute ? `abs:${parsed.url.origin}${path}` : `rel:${path}`;
}

/** Better Fetch 1.3.3 resolves method modifiers, path parameters and the base before onRequest. */
function expectedEndpointOf(
	raw: string,
	baseURL: string | undefined,
	params: unknown,
): string | undefined {
	const input = raw.replace(/^@(get|post|put|patch|delete)\//, "/");
	const origin = input.match(/^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i)?.[0];
	const prefix = baseURL ? `${baseURL.replace(/\/+$/, "")}/` : "";
	const relative = origin
		? input.slice(origin.length)
		: input.startsWith(prefix)
			? input.slice(prefix.length)
			: input;
	const segments = relative.replace(/\?.*$/s, "").split("/");
	const values = new Map<string, string>();
	if (Array.isArray(params)) {
		let i = 0;
		for (const segment of segments)
			if (segment.startsWith(":")) values.set(segment, String(params[i++]));
	} else if (params) {
		for (const [key, value] of Object.entries(params)) values.set(`:${key}`, String(value));
	}
	const encoded: string[] = [];
	for (const segment of segments) {
		const value = values.get(segment);
		if (value === "." || value === "..") return undefined;
		encoded.push(
			value === undefined
				? segment.split(":").map(encodeURIComponent).join(":")
				: encodeURIComponent(value),
		);
	}
	const path = encoded.join("/").replace(/^\/+/, "");
	const base = (origin ?? baseURL ?? "").replace(/[?#].*$/s, "").replace(/\/+$/, "");
	return endpointKeyOf(`${base}/${path}`);
}

function shouldSignal(
	ok: boolean,
	method: unknown,
	requestUrl: unknown,
	responseUrl: string | undefined,
	contextBase: unknown,
	state: RequestState | undefined,
): boolean {
	// A followed redirect can enter or leave a scope-changing route. Editing only
	// baseURL in onRequest must not make an unrelated destination an auth route.
	const matches = (base: unknown) =>
		signalsScopeChange(ok, method, requestUrl, base) ||
		(responseUrl !== undefined && signalsScopeChange(ok, method, responseUrl, base));
	const sameRequest =
		state?.expectedEndpoint !== undefined && endpointKeyOf(requestUrl) === state.expectedEndpoint;
	if (sameRequest) return matches(state.resolvedBaseURL);
	return (
		matches(contextBase) ||
		(state !== undefined && contextBase !== state.resolvedBaseURL && matches(state.resolvedBaseURL))
	);
}

function responseUrlOf(response: Response): string | undefined {
	return typeof response.url === "string" && response.url !== "" ? response.url : undefined;
}

function canPushPlugin(plugins: unknown): plugins is FetchPlugin[] {
	return (
		Array.isArray(plugins) &&
		Object.isExtensible(plugins) &&
		Object.getOwnPropertyDescriptor(plugins, "length")?.writable === true
	);
}

function safePopTail(plugins: unknown, tail: FetchPlugin): void {
	try {
		if (
			canPushPlugin(plugins) &&
			plugins.at(-1) === tail &&
			Object.getOwnPropertyDescriptor(plugins, plugins.length - 1)?.configurable === true
		)
			plugins.pop();
	} catch {
		// A plugin may have restricted mutations since registration.
	}
}

type FinishInit = (
	url: string,
	options: FetchOptions,
	state: RequestState,
) => ReturnType<FetchInit>;

// A caller can reuse one request plugin across concurrent clients. Dispatch only to the
// request that registered this exact state, and restore the descriptor after its last use.
interface PendingInit {
	readonly isInstalled: () => boolean;
	register(state: RequestState, complete: FinishInit): void;
}

const pendingInits = new WeakMap<FetchPlugin, PendingInit>();

// Register before Better Fetch awaits this same promise. On success its continuation
// collects the hooks before our queued cleanup, which runs before request processing.
// On failure there is nothing to collect.
function releaseAfterInit<T>(promise: Promise<T>, state: RequestState): Promise<T> {
	promise.then(
		() => queueMicrotask(() => state.releaseHook?.()),
		() => state.releaseHook?.(),
	);
	return promise;
}

function descriptorInChain(target: object, key: PropertyKey) {
	const own = Object.getOwnPropertyDescriptor(target, key);
	let effective = own;
	for (
		let proto = Object.getPrototypeOf(target);
		!effective && proto;
		proto = Object.getPrototypeOf(proto)
	) {
		effective = Object.getOwnPropertyDescriptor(proto, key);
	}
	return { own, effective };
}

// Match ordinary assignment even when the temporary property shadows a prototype.
// Check ownership without reading a user getter or undoing a later assignment.
function captureProperty(
	owner: object,
	property: PropertyKey,
	installed: unknown,
	onOverride?: () => void,
) {
	const { own, effective } = descriptorInChain(owner, property);
	function restoreOriginal() {
		try {
			if (own) Reflect.defineProperty(owner, property, own);
			else Reflect.deleteProperty(owner, property);
		} catch {
			// A proxy can revoke access between collection and queued cleanup.
		}
	}
	const setter = effective?.set;
	const enumerable = Boolean(effective?.enumerable);
	const definition: PropertyDescriptor = setter
		? {
				configurable: true,
				enumerable,
				get: () => installed,
				set(value: unknown) {
					restoreOriginal();
					onOverride?.();
					Reflect.apply(setter, this, [value]);
				},
			}
		: {
				// Sealed initializers can still be writable.
				configurable: own?.configurable ?? true,
				enumerable,
				value: installed,
				writable: Boolean(effective?.writable),
			};
	function isInstalled() {
		try {
			const current = Object.getOwnPropertyDescriptor(owner, property);
			return setter ? current?.get === definition.get : current?.value === installed;
		} catch {
			return false;
		}
	}
	return { definition, isInstalled, restoreOriginal };
}

// A proxy can expose a different value from the descriptor we just installed.
// Check ownership first so an intervening user getter is never invoked.
function captureVisible(
	owner: object,
	property: PropertyKey,
	installed: unknown,
	isInstalled: () => boolean,
): boolean {
	if (!isInstalled()) return false;
	try {
		return Reflect.get(owner, property, owner) === installed;
	} catch {
		return false;
	}
}

// On a cold copied or frozen list, wrap the next mutable init up front even past a
// frozen init. Better Fetch selects getFetch(opts) before onRequest can intervene.
// Primed clients use the live tail from armLifecycle and skip these wrappers.
function wrapInit(target: FetchPlugin, original: FetchInit): PendingInit | undefined {
	// A preceding frozen init can reject without ever calling this one. Keep its
	// request weakly reachable and prune abandoned registrations on the next call.
	const active = new WeakMap<RequestState, { complete: FinishInit }>();
	const refs = new Set<WeakRef<RequestState>>();
	function release(state?: RequestState) {
		if (state) active.delete(state);
		for (const ref of refs) {
			const current = ref.deref();
			if (!current || current === state) refs.delete(ref);
		}
		if (refs.size !== 0) return;
		if (pendingInits.get(target) === pending) pendingInits.delete(target);
		if (isInstalled()) restoreOriginal();
	}
	const wrapped: FetchInit = function (this: FetchPlugin, url, opts) {
		const key = stateOfOptions(opts, false);
		const entry = key && active.get(key);
		if (!key || !entry) {
			release();
			return original.call(this, url, opts);
		}
		// A trailing init can run in the same turn that collected the previous hook.
		key.releaseHook?.(true);
		const promise = (async () => {
			let result;
			try {
				result = await original.call(this, url, opts);
			} finally {
				release(key);
			}
			return entry.complete(result.url, result.options ?? opts, key);
		})();
		return releaseAfterInit(promise, key);
	};
	let capture;
	try {
		capture = captureProperty(target, "init", wrapped);
		if (!Reflect.defineProperty(target, "init", capture.definition)) return undefined;
	} catch {
		// Better Fetch only needs to read init. Reflection is optional.
		return undefined;
	}
	const { isInstalled, restoreOriginal } = capture;
	const visible = () => captureVisible(target, "init", wrapped, isInstalled);
	if (!visible()) {
		restoreOriginal();
		return undefined;
	}
	const pending: PendingInit = {
		isInstalled: visible,
		register(state, complete) {
			active.set(state, { complete });
			refs.add(new WeakRef(state));
		},
	};
	pendingInits.set(target, pending);
	return pending;
}

interface PendingHookCapture {
	isInstalled(target: FetchPlugin): boolean;
	stillMatches(plugin: FetchPlugin): boolean;
	retire(target?: FetchPlugin): void;
	readonly property: "hooks" | "onRequest";
	readonly armed: WeakSet<RequestState>;
	readonly pending: Map<RequestState, FetchPlugin>;
	release(state: RequestState): void;
}

const pendingHookCaptures = new WeakMap<object, PendingHookCapture>();

function targetStillHolds(target: FetchPlugin, hooks: NonNullable<FetchPlugin["hooks"]>) {
	return Reflect.get(target, "hooks", target) === hooks;
}

const UNREADABLE_HOOK = Symbol("rolebook.unreadable");

// Reuse a capture while another request is waiting for Better Fetch to collect it.
function requestHookOf(target: FetchPlugin) {
	try {
		const shadow = pendingHookCaptures.get(target);
		if (shadow?.property === "hooks") {
			if (shadow.isInstalled(target)) return shadow;
			shadow.retire();
		}
		const hooks = target.hooks;
		if (!hooks || typeof hooks !== "object") return undefined;
		const pending = pendingHookCaptures.get(hooks);
		if (pending?.property === "onRequest") {
			if (pending.isInstalled(target)) return pending;
			pending.retire(target);
		}
		const original = hooks.onRequest;
		return typeof original === "function" ? { hooks, original } : undefined;
	} catch {
		// An unreadable view can hide a hook that still runs before dispatch.
		return UNREADABLE_HOOK;
	}
}

function registerHook(entry: PendingHookCapture, state: RequestState, target: FetchPlugin): void {
	entry.armed.add(state);
	entry.pending.set(state, target);
	state.tailStillMatches = () => entry.stillMatches(target);
	state.releaseHook = (beforeInit) => {
		// A trailing init may detach this plugin before a peer collects its hook.
		// Keep shared captures pending until the already queued cleanup sees that change.
		if (beforeInit && entry.pending.size > 1) return;
		delete state.releaseHook;
		entry.release(state);
	};
	state.hasTailOnRequest = true;
}

function armLastHook(target: FetchPlugin, state: RequestState): void {
	const hook = requestHookOf(target);
	if (!hook || hook === UNREADABLE_HOOK) return;
	if ("armed" in hook) return registerHook(hook, state, target);
	try {
		installLastHook(target, state, hook.hooks, hook.original);
	} catch {
		// A readable proxy can forbid capture. Leave dispatch to the context probe.
	}
}

function installLastHook(
	target: FetchPlugin,
	state: RequestState,
	hooks: NonNullable<FetchPlugin["hooks"]>,
	original: NonNullable<typeof hooks.onRequest>,
): void {
	// A collected wrapper can run long after the shared descriptor was restored.
	const armed = new WeakSet<RequestState>();
	const wrapped = async function (this: unknown, context: Parameters<typeof original>[0]) {
		const ownerState = stateOfOptions(context);
		if (!ownerState || !armed.has(ownerState)) return original.call(this, context);
		// Once the captured hook starts, only its successful return counts. A
		// hook can read pipeTo itself before throwing or yielding to another client.
		ownerState.tailHookStarted = true;
		ownerState.readyToDispatch = false;
		const result = await original.call(this, context);
		if (context.customFetchImpl === ownerState.activeTransport)
			ownerState.expectedContext = context;
		ownerState.readyToDispatch = true;
		return result;
	};

	const own = Object.getOwnPropertyDescriptor(hooks, "onRequest");
	const direct = own ? own.configurable : Object.isExtensible(hooks);
	const owner = direct ? hooks : target;
	const property = direct ? "onRequest" : "hooks";
	function invalidatePending() {
		for (const key of entry.pending.keys()) key.hasTailOnRequest = false;
		entry.pending.clear();
		if (pendingHookCaptures.get(owner) === entry) pendingHookCaptures.delete(owner);
	}

	// A retained reference can bypass the shadow's set trap. A proxy can expose
	// a different live hook even when its backing data descriptor is unchanged.
	function liveHookState() {
		return { unchanged: Reflect.get(hooks, "onRequest", hooks) === original };
	}

	let shadowOverridden = false;
	function retireShadow() {
		shadowOverridden = true;
		if (captureIsInstalled()) restoreOriginal();
		invalidatePending();
	}

	// Keep the target's keys in step with hooks even when an initializer prevents
	// extensions. Configurable placeholders let us wrap a frozen onRequest until
	// the initializer explicitly locks the shadow's descriptor too.
	function createShadowHooks(): typeof hooks {
		const dummyTarget = Object.create(Object.getPrototypeOf(hooks));
		function placeholder(desc: PropertyDescriptor) {
			return {
				configurable: true,
				enumerable: Boolean(desc.enumerable),
				writable: true,
				value: undefined,
			};
		}
		function syncKey(key: PropertyKey, lock: boolean) {
			const hookDesc = Reflect.getOwnPropertyDescriptor(hooks, key);
			const targetDesc = Reflect.getOwnPropertyDescriptor(dummyTarget, key);
			if (!hookDesc) {
				if (targetDesc?.configurable) Reflect.deleteProperty(dummyTarget, key);
				return;
			}
			if (targetDesc?.configurable === false || (lock && hookDesc.configurable === false)) {
				Reflect.defineProperty(dummyTarget, key, hookDesc);
			} else if (!targetDesc && Reflect.isExtensible(dummyTarget)) {
				Reflect.defineProperty(dummyTarget, key, placeholder(hookDesc));
			}
		}
		function syncTarget() {
			if (Reflect.isExtensible(dummyTarget)) {
				const proto = Reflect.getPrototypeOf(hooks);
				if (Reflect.getPrototypeOf(dummyTarget) !== proto)
					Reflect.setPrototypeOf(dummyTarget, proto);
				for (const key of Reflect.ownKeys(hooks)) syncKey(key, false);
			}
			// A retained reference can delete siblings or tighten locked descriptors
			// even after both objects have become non-extensible.
			for (const key of Reflect.ownKeys(dummyTarget)) syncKey(key, false);
			if (!Reflect.isExtensible(hooks) && Reflect.isExtensible(dummyTarget))
				Reflect.preventExtensions(dummyTarget);
		}
		syncTarget();
		return new Proxy(dummyTarget, {
			getPrototypeOf() {
				syncTarget();
				return Reflect.getPrototypeOf(hooks);
			},
			setPrototypeOf(_target, proto) {
				syncTarget();
				const ok = Reflect.setPrototypeOf(hooks, proto);
				if (ok) {
					if (Reflect.isExtensible(dummyTarget)) Reflect.setPrototypeOf(dummyTarget, proto);
					if (!shadowOverridden && !liveHookState().unchanged) retireShadow();
				}
				return ok;
			},
			get(_target, prop, receiver) {
				if (prop === "onRequest" && !shadowOverridden) {
					const current = Reflect.get(
						hooks,
						"onRequest",
						receiver === shadowHooks ? hooks : receiver,
					);
					if (current === original) return wrapped;
					retireShadow();
					return current;
				}
				const value = Reflect.get(hooks, prop, receiver === shadowHooks ? hooks : receiver);
				syncKey(prop, false);
				return value;
			},
			set(_target, prop, value, receiver) {
				const ok = Reflect.set(hooks, prop, value, receiver === shadowHooks ? hooks : receiver);
				if (ok) {
					if (prop === "onRequest") retireShadow();
					syncTarget();
				}
				return ok;
			},
			has(_target, prop) {
				syncTarget();
				return Reflect.has(hooks, prop);
			},
			ownKeys() {
				syncTarget();
				return Reflect.ownKeys(hooks);
			},
			getOwnPropertyDescriptor(_target, prop) {
				syncTarget();
				const desc = Reflect.getOwnPropertyDescriptor(hooks, prop);
				if (!desc) return undefined;
				if (prop === "onRequest" && !shadowOverridden) {
					if (liveHookState().unchanged)
						return "value" in desc
							? { ...desc, configurable: true, value: wrapped }
							: { ...desc, configurable: true, get: () => wrapped };
					retireShadow();
				}
				const targetDesc = Reflect.getOwnPropertyDescriptor(dummyTarget, prop);
				return targetDesc?.configurable === false ? desc : { ...desc, configurable: true };
			},
			deleteProperty(_target, prop) {
				syncTarget();
				const ok = Reflect.deleteProperty(hooks, prop);
				if (ok) syncKey(prop, false);
				return ok;
			},
			isExtensible() {
				syncTarget();
				return Reflect.isExtensible(hooks);
			},
			preventExtensions() {
				syncTarget();
				const ok = Reflect.preventExtensions(hooks);
				if (ok) syncTarget();
				return ok;
			},
			defineProperty(_target, prop, desc) {
				syncTarget();
				const ok = Reflect.defineProperty(hooks, prop, desc);
				if (!ok) return false;
				if (prop === "onRequest") retireShadow();
				syncKey(prop, desc.configurable === false);
				return true;
			},
		});
	}
	const shadowHooks = direct ? undefined : createShadowHooks();
	const installed = direct ? wrapped : shadowHooks;

	const {
		definition,
		isInstalled: captureIsInstalled,
		restoreOriginal,
	} = captureProperty(owner, property, installed, invalidatePending);
	const visible = () => captureVisible(owner, property, installed, captureIsInstalled);

	function restoreIfIdle() {
		if (entry.pending.size !== 0 || pendingHookCaptures.get(owner) !== entry) return;
		pendingHookCaptures.delete(owner);
		if (captureIsInstalled()) restoreOriginal();
	}

	const entry: PendingHookCapture = {
		property,
		armed,
		pending: new Map(),
		isInstalled(plugin) {
			return direct
				? targetStillHolds(plugin, hooks) && visible()
				: !shadowOverridden && visible() && liveHookState().unchanged;
		},
		stillMatches(plugin) {
			try {
				return captureIsInstalled()
					? entry.isInstalled(plugin)
					: targetStillHolds(plugin, hooks) && liveHookState().unchanged;
			} catch {
				// Collection may already have succeeded before access was revoked.
				return true;
			}
		},
		retire(plugin) {
			if (!direct) return retireShadow();
			if (!captureIsInstalled()) return invalidatePending();
			// Several plugins may share this hooks object. Only the detached
			// plugin's requests need to fall back to context dispatch.
			for (const [key, bound] of entry.pending) {
				if (bound !== plugin) continue;
				key.hasTailOnRequest = false;
				entry.pending.delete(key);
			}
			restoreIfIdle();
		},
		release(key) {
			if (!entry.pending.has(key)) return;
			entry.pending.delete(key);
			if (!captureIsInstalled()) return invalidatePending();
			if (entry.pending.size === 0) return restoreIfIdle();
			// An init can detach any peer sharing the hooks. Only inspect plugins
			// awaiting collection, once each, and keep cleanup outside their requests.
			if (direct) {
				for (const bound of new Set(entry.pending.values())) {
					let holds = false;
					try {
						holds = targetStillHolds(bound, hooks) && visible();
					} catch {
						holds = false;
					}
					if (!holds) entry.retire(bound);
				}
			}
		},
	};

	if (Reflect.defineProperty(owner, property, definition)) {
		if (!visible()) {
			restoreOriginal();
			return;
		}
		pendingHookCaptures.set(owner, entry);
		registerHook(entry, state, target);
	}
}

// Install mutable initializers one at a time, so each can take as long as it needs.
function wrapNextInit(
	later: FetchPlugin[],
	state: RequestState,
	finish: FinishInit,
	lastHook: number,
	start = 0,
): void {
	let skippedInit = false;
	for (let i = start; i < later.length; i++) {
		const target = later[i];
		let original: FetchInit | undefined;
		try {
			original = target?.init;
		} catch {
			// An unreadable initializer could still abort before the next hook.
			skippedInit = true;
			continue;
		}
		if (!target) continue;
		const current = pendingInits.get(target);
		const pending =
			typeof original === "function"
				? current?.isInstalled()
					? current
					: wrapInit(target, original)
				: undefined;
		if (!pending) {
			// This init or an earlier unwrapped one may reject before hook collection.
			if (typeof original === "function") {
				skippedInit = true;
				continue;
			}
			if (!skippedInit && i === lastHook) armLastHook(target, state);
			continue;
		}
		pending.register(state, (url, opts, key) => {
			const result = finish(url, opts, key);
			if (i === lastHook) armLastHook(target, key);
			wrapNextInit(later, key, finish, lastHook, i + 1);
			return result;
		});
		return;
	}
}

/**
 * The Better Auth client plugin. `authClient.rolebook` reads the session scope through Better
 * Auth's configured `$fetch` and builds the existing `@rolebook/client` POST client for it. The
 * server endpoints are not Better Auth actions, so they add no other client methods. After the
 * application's server commits an active-workspace switch, `authClient.rolebook.refreshScope()`
 * re-reads the scope in every controller of this auth client and signals other tabs; it takes no
 * argument, because the server alone selects the tenant.
 *
 * One plugin instance may be passed to several `createAuthClient()` calls, so every piece of state
 * is per client. Better Auth reads `fetchPlugins` once per client, builds that client's `$fetch`
 * with them, then calls `getAtoms($fetch)` and `getActions($fetch, $store)` for the same client.
 * Each `fetchPlugins` read makes a fresh controller set and a Better Fetch plugin closed over it
 * alone; the following `getAtoms` call adopts that set under a fresh signal atom, and `getActions`
 * finds it through its own client's atom. If that adoption is ever mispaired (a nested client
 * construction that throws before this plugin's `getAtoms`, or a stray `fetchPlugins` read), the
 * first real scope read through the client's `$fetch` binds the exact set `getActions` registered,
 * and only bound sets are signalled from then on.
 *
 * A successful scope-changing response through this client invalidates its controllers the moment
 * the transport's promise resolves: the Better Fetch plugin's `init` wraps the request's transport,
 * and the wrapper signals synchronously before it returns the response, so before any `onResponse`
 * (the caller's per-request one, or the client's global `fetchOptions.onResponse`), any `onSuccess`
 * or Better Auth atom listener runs. A throwing hook or callback can neither skip nor misdirect it.
 * The plugin's own `onResponse` hook is a fallback for a response the wrapper did not see as a
 * scope change (an earlier `onResponse` replaced it, or another plugin replaced the transport); it
 * shares one signal flag with the transport and any decorators, even when they copy the request
 * or Better Fetch clones the response. Reading the plain Nano Stores signal atom never invalidates
 * anything.
 */
export function rolebookClient() {
	// Even a client with no reads yet must respect another client’s proven ownership.
	const boundOwner = new WeakMap<Set<LocalChangeTarget>, object>();
	const atomControllers = new WeakMap<object, Set<LocalChangeTarget>>();
	/**
	 * Controller sets made by `fetchPlugins` reads, awaiting their clients' `getAtoms`. Better Auth
	 * reads every plugin's `fetchPlugins`, then calls every `getAtoms`, synchronously for one client,
	 * so a client built inside another plugin's `getAtoms` pairs its read and call strictly inside
	 * the outer pair: last in, first out, at any depth and in any plugin order. That pairing alone
	 * is not trusted, though: a nested `createAuthClient()` that throws before this plugin's
	 * `getAtoms` (and whose error a sibling catches), or a stray read of `fetchPlugins`, leaves an
	 * abandoned set on the stack that the outer client's `getAtoms` would pop instead of its own.
	 * The runtime binding below (`scopeSignals`) corrects exactly that mispairing.
	 */
	const pendingControllers: Set<LocalChangeTarget>[] = [];
	let pairingTainted = false;
	let checkScheduled = false;
	/**
	 * The exact controller set behind one in-flight `GET /rolebook/scope`, keyed by that request's
	 * `AbortSignal` and by its ephemeral `onRequest` closure. `getActions` tags both before handing
	 * the request to the client's `$fetch`; the `rolebook-scope` fetch plugin for that same `$fetch`
	 * sees both in its `init` options and records the set as bound. `WeakMap` keys mean a request
	 * that never reaches `init` leaks nothing: the signal and closure are garbage-collected.
	 */
	const scopeSignals = new WeakMap<object, Set<LocalChangeTarget>>();
	return {
		id: "rolebook",
		$InferServerPlugin: {} as RolebookPlugin,
		get fetchPlugins(): FetchPlugin[] {
			const local = new Set<LocalChangeTarget>();
			pendingControllers.push(local);
			// Construction is synchronous. Any unmatched read after the stack unwinds
			// makes unbound pairings unreliable, even if a later getAtoms consumes it.
			if (!checkScheduled) {
				checkScheduled = true;
				queueMicrotask(() => {
					checkScheduled = false;
					if (pendingControllers.length > 0) pairingTainted = true;
				});
			}
			/** Requests already signalled, by the request init Better Fetch passes to both paths. */
			const signalledRequests = new WeakSet<object>();
			const tailSlots = new WeakMap<FetchPlugin, RequestSlot>();
			const armedHeads = new WeakSet<FetchPlugin>();
			/**
			 * Controller sets proven to belong to this `$fetch` by a real scope read through it. Once
			 * any set is bound, only bound sets are signalled: `local` could then be an abandoned or
			 * stray set a mispaired `pendingControllers.pop()` adopted, and must not fire.
			 */
			const boundTargets = new Set<Set<LocalChangeTarget>>();
			function bindTargetFrom(
				opts: { readonly signal?: unknown; readonly onRequest?: unknown } | undefined,
			): void {
				const matched = new Set<Set<LocalChangeTarget>>();
				for (const key of [opts?.signal, opts?.onRequest]) {
					if ((typeof key !== "object" && typeof key !== "function") || key === null) continue;
					const target = scopeSignals.get(key);
					if (target === undefined) continue;
					matched.add(target);
					scopeSignals.delete(key);
				}
				for (const target of matched) {
					boundTargets.add(target);
					boundOwner.set(target, plugin);
				}
			}
			function notify(): void {
				if (boundTargets.size === 0) {
					if (pairingTainted || pendingControllers.length > 0) return;
					const owner = boundOwner.get(local);
					if (owner === undefined || owner === plugin) signalLocalChange(local);
				} else for (const target of boundTargets) signalLocalChange(target);
			}
			function resolveState(init: unknown): RequestState | undefined {
				const state = stateOfOptions(init);
				return state && stateOwners.get(state) === plugin ? state : undefined;
			}

			function wrapTransport(
				baseImpl: FetchImpl,
				state: RequestState,
				fallbackMethod: unknown,
			): FetchImpl {
				const wrapped: FetchImpl = async (input, requestInit) => {
					const incoming = (requestInit as { [REQUEST_STATE]?: RequestState } | undefined)?.[
						REQUEST_STATE
					];
					const incomingOwner = incoming ? stateOwners.get(incoming) : undefined;
					if (
						state.activeTransport !== wrapped ||
						(incomingOwner !== undefined && incoming !== state)
					)
						return baseImpl(input, requestInit);

					// An async delegate can discard both the request tag and URL identity.
					// A superseded or previously used wrapper must stay a pure delegate.
					const previous = globalDispatchingState;
					const key = typeof input === "object" ? input : undefined;
					const active = key && activeGlobalDispatches.get(key);
					if (
						incoming === undefined &&
						((state.managedByBetterFetch && !state.readyToDispatch) ||
							(state.expectedContext !== undefined && requestInit !== state.expectedContext) ||
							state.sawTagged ||
							state.settled ||
							(previous !== undefined && previous !== state) ||
							(active !== undefined && active !== state))
					)
						return baseImpl(input, requestInit);
					if (
						incoming === state ||
						(state.expectedContext !== undefined && requestInit === state.expectedContext)
					)
						state.sawTagged = true;
					if (key && !active) activeGlobalDispatches.set(key, state);
					let response: Response;
					try {
						let pending: Promise<Response>;
						globalDispatchingState = state;
						try {
							pending = baseImpl(input, requestInit);
						} finally {
							globalDispatchingState = previous;
						}
						response = await pending;
					} finally {
						if (key && !active) activeGlobalDispatches.delete(key);
					}
					if (response.ok) state.settled = true;
					const init =
						typeof requestInit === "object" && requestInit !== null ? requestInit : undefined;
					if (state.signalled) {
						// Carry the signal onto the request even if hooks receive response clones.
						if (init) signalledRequests.add(init);
						return response;
					}
					const base = init && "baseURL" in init ? init.baseURL : state.initBaseURL;
					if (
						shouldSignal(
							response.ok,
							init?.method ??
								(input instanceof Request ? input.method : undefined) ??
								fallbackMethod,
							input instanceof Request ? input.url : input,
							responseUrlOf(response),
							base,
							state,
						)
					) {
						state.signalled = true;
						if (init) signalledRequests.add(init);
						notify();
					}
					return response;
				};
				allWrappedTransports.set(wrapped, state);
				return wrapped;
			}

			function ensureWrapped(url: string, opts: FetchOptions, state: RequestState) {
				bindTargetFrom(opts);
				if (typeof opts?.headers === "object" && opts.headers !== null) {
					state.initHeaders = opts.headers;
					allHeaderStates.set(opts.headers, state);
				}
				state.resolvedBaseURL = opts?.baseURL;
				state.expectedEndpoint = expectedEndpointOf(url, opts?.baseURL, opts?.params);
				const current = opts?.customFetchImpl;
				const customFetchImpl =
					current && allWrappedTransports.get(current) === state
						? current
						: wrapTransport(transportOf(opts), state, opts?.method);
				state.activeTransport = customFetchImpl;
				return { url, options: { ...opts, [REQUEST_STATE]: state, customFetchImpl } };
			}

			function appendTail(plugins: FetchPlugin[], slot: RequestSlot) {
				const tail: FetchPlugin = {
					id: "rolebook-scope-tail",
					name: "rolebook-scope-tail",
					init(url, options) {
						safePopTail(options?.plugins, tail);
						const state = resolveState(options) ?? slot.state;
						if (!state) return { url };
						state.tailInitDone = true;
						return ensureWrapped(url, options, state);
					},
					hooks: {
						onRequest(context) {
							const state = resolveState(context) ?? slot.state;
							if (!state) return;
							armContextDispatch(context as Record<string, unknown>, state);
						},
					},
				};
				tailSlots.set(tail, slot);
				plugins.push(tail);
			}

			// Better Auth creates this first plugin per client. On subsequent requests
			// it sees the live array before another init can copy or freeze it.
			function armLifecycle(head: FetchPlugin | undefined) {
				if (
					!head ||
					head === plugin ||
					pluginIdOf(head) !== "lifecycle-hooks" ||
					armedHeads.has(head)
				)
					return;
				let prior: FetchInit | undefined;
				try {
					prior = head.init;
				} catch {
					return;
				}
				const init: FetchInit = async (url, opts) => {
					const plugins = opts?.plugins;
					if (!canPushPlugin(plugins)) return prior ? prior.call(head, url, opts) : { url };
					const slot: RequestSlot = {};
					appendTail(plugins, slot);
					const result = prior ? await prior.call(head, url, opts) : { url };
					return {
						url: result.url,
						options: { ...(result.options ?? opts), [REQUEST_SLOT]: slot },
					};
				};
				if (
					Reflect.defineProperty(head, "init", { value: init, configurable: true, writable: true })
				)
					armedHeads.add(head);
			}

			const plugin: FetchPlugin = {
				id: "rolebook-scope",
				name: "rolebook-scope",
				init(url, opts) {
					const plugins = opts?.plugins;
					const state: RequestState = {
						managedByBetterFetch:
							Array.isArray(plugins) &&
							plugins.some((p) => {
								const id = pluginIdOf(p);
								return id === "apply-schema" || id === "lifecycle-hooks";
							}),
						tailInitDone: false,
						hasTailOnRequest: false,
						initHeaders: undefined,
						readyToDispatch: false,
						expectedContext: undefined,
						initBaseURL: opts?.baseURL,
						resolvedBaseURL: opts?.baseURL,
						expectedEndpoint: undefined,
						activeTransport: undefined,
						sawTagged: false,
						settled: false,
						signalled: false,
					};
					stateOwners.set(state, plugin);
					const prepared = ensureWrapped(url, opts, state);
					if (!Array.isArray(plugins)) return prepared;
					const myIndex = plugins.indexOf(plugin);
					const earlier = myIndex > 0 ? plugins.slice(0, myIndex) : [];
					const mightHaveCopied = earlier.some((p) => pluginHasInit(p, true));
					armLifecycle(plugins[0]);
					// Shallow copies preserve the tail even if a plugin drops symbol keys.
					let slot = (opts as { [REQUEST_SLOT]?: RequestSlot })[REQUEST_SLOT];
					if (!slot) {
						for (const candidate of plugins) {
							slot = tailSlots.get(candidate);
							if (slot) break;
						}
					}
					if (slot) slot.state = state;
					// Better Fetch iterates the original array. A shallow copy still shares its
					// fresh apply-schema object, immediately before the per-request plugins.
					const later = myIndex >= 0 ? plugins.slice(myIndex + 1) : [];
					const schemaIndex = later.findIndex(
						(p) => pluginIdOf(p) === "apply-schema" && pluginHasInit(p),
					);
					const schema = later[schemaIndex];
					if (schema) allSchemaStates.set(schema, state);
					const original = schema?.init;
					const afterSchema = later.slice(schemaIndex + 1).filter((p) => !tailSlots.has(p));
					let hasLiveTail = slot !== undefined;
					const last = plugins.at(-1);
					if ((!last || tailSlots.get(last)?.state !== state) && canPushPlugin(plugins)) {
						appendTail(plugins, { state });
						if (!mightHaveCopied) hasLiveTail = true;
					}
					// With the live tail in place and no request plugins, it already runs
					// immediately after the schema. Avoid an extra async step on scope reads.
					if (schema && original && (!hasLiveTail || afterSchema.length > 0)) {
						const init: FetchInit = (u, o) => {
							const promise = (async () => {
								const result = await original.call(schema, u, o);
								const next = ensureWrapped(result.url, result.options ?? o, state);
								if (!hasLiveTail) {
									let lastHook = afterSchema.length - 1;
									for (; lastHook >= 0; lastHook--) {
										const candidate = afterSchema[lastHook];
										const hook = candidate && requestHookOf(candidate);
										if (hook === UNREADABLE_HOOK) {
											// Only the pipeTo probe can confirm that all later hooks succeeded.
											lastHook = -1;
											break;
										}
										if (hook) break;
									}
									wrapNextInit(afterSchema, state, ensureWrapped, lastHook);
								}
								return next;
							})();
							return releaseAfterInit(promise, state);
						};
						Reflect.defineProperty(schema, "init", { value: init });
					}
					return prepared;
				},
				hooks: {
					onRequest(context) {
						const state = resolveState(context);
						if (!state || state.tailInitDone) return;
						armContextDispatch(context as Record<string, unknown>, state, !state.hasTailOnRequest);
					},
					onSuccess({ request }) {
						const state = resolveState(request);
						if (state) state.settled = true;
					},
					onError({ request }) {
						const state = resolveState(request);
						if (state) state.settled = true;
					},
					onResponse({ request, response }) {
						const state = resolveState(request);
						if (signalledRequests.has(request) || state?.signalled) return;
						if (
							shouldSignal(
								response.ok,
								request.method,
								request.url,
								responseUrlOf(response),
								request.baseURL,
								state,
							)
						) {
							signalledRequests.add(request);
							if (state) state.signalled = true;
							notify();
						}
					},
				},
			};
			return [plugin];
		},
		getAtoms: () => {
			const base = atom(false);
			const controllers = pendingControllers.pop();
			if (!controllers) pairingTainted = true;
			atomControllers.set(base, controllers ?? new Set<LocalChangeTarget>());
			return { [SIGNAL]: base };
		},
		getActions: (
			$fetch: unknown,
			$store: unknown,
			options: unknown,
		): { rolebook: RolebookTenancyActions } => {
			const signal = signalOf($store);
			const controllers =
				(signal !== undefined ? atomControllers.get(signal) : undefined) ??
				new Set<LocalChangeTarget>();
			const customFetch = (options as ClientOptions | undefined)?.fetchOptions?.customFetchImpl;
			// Tag this client's scope reads so its own fetch plugin binds `controllers` exactly,
			// whatever a mispaired `getAtoms` adopted. Nothing is added to the request itself.
			const taggedFetch: BetterAuthFetch = (path, init) => {
				scopeSignals.set(init.signal, controllers);
				scopeSignals.set(init.onRequest, controllers);
				return ($fetch as BetterAuthFetch)(path, init);
			};
			const actions: RolebookActions = Object.freeze({
				fetchScope: (signal?: AbortSignal) => fetchScope(taggedFetch, signal),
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
				register: (controller: LocalChangeTarget) => {
					controllers.add(controller);
					return () => {
						controllers.delete(controller);
					};
				},
			});
			// The published actions are the extended object: `refreshScope()` exists at runtime as well
			// as in types, and keeps `fetchScope`, `sharingClientFor` and `register` by identity.
			return { rolebook: extendActions(actions, controllers) };
		},
	} satisfies BetterAuthClientPlugin;
}
