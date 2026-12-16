/**
 * Internal, not a package export: the private tenancy extension of the client actions. Until the
 * public rollout, `authClient.rolebook` stays the exact `RolebookActions` object it has always
 * been; the extension is found only through `tenancyActionsOf`, so old clients and hand-written
 * test fakes (which were never registered) simply have none. Browser-safe: no server import.
 */
import type { RolebookActions } from "./transport.js";

/** What `register` stores and the local-change signal calls. */
export interface LocalChangeTarget {
	localChange(): void;
}

/**
 * The extended action object. `refreshScope()` is for an application that has just committed an
 * active-workspace switch on its own server: it re-reads the scope in every controller registered
 * with this auth client. It takes no workspace or tenant: the server alone selects the tenant,
 * and the only cross-tab signal is the existing versioned `{ v: 1, type: "scope-changed" }`.
 */
export interface RolebookTenancyActions extends RolebookActions {
	refreshScope(): void;
}

/**
 * One `getActions()` registration: the exact closure triple it created, the opaque identity token
 * standing for that auth client, and its extended actions.
 */
interface Registration {
	readonly fetchScope: unknown;
	readonly sharingClientFor: unknown;
	readonly register: unknown;
	readonly token: object;
	readonly extended: RolebookTenancyActions;
}

/** Registrations by their `fetchScope`. A list, so a reused function never hides another triple. */
const registrations = new WeakMap<object, Registration[]>();

/**
 * The registration whose exact closure triple `actions` carries, or `undefined`. Every property
 * read is guarded (a throwing getter or a hostile proxy is simply unregistered), and all three
 * functions must be the registered ones: a wrapper that keeps one client's `fetchScope` but swaps
 * its `sharingClientFor` or `register` is not that client.
 */
function registrationOf(actions: unknown): Registration | undefined {
	const fetchScope = read(actions, "fetchScope");
	if (typeof fetchScope !== "function") return undefined;
	const candidates = registrations.get(fetchScope);
	if (candidates === undefined) return undefined;
	const sharingClientFor = read(actions, "sharingClientFor");
	const register = read(actions, "register");
	return candidates.find(
		(entry) =>
			Object.is(sharingClientFor, entry.sharingClientFor) && Object.is(register, entry.register),
	);
}

/**
 * Tokens for unregistered callable proxies, by their exact leaf triple:
 * `fetchScope -> sharingClientFor -> register -> token`.
 */
const proxyTokens = new WeakMap<object, WeakMap<object, WeakMap<object, object>>>();

function proxyToken(fetchScope: object, sharingClientFor: object, register: object): object {
	let bySharing = proxyTokens.get(fetchScope);
	if (bySharing === undefined) {
		bySharing = new WeakMap();
		proxyTokens.set(fetchScope, bySharing);
	}
	let byRegister = bySharing.get(sharingClientFor);
	if (byRegister === undefined) {
		byRegister = new WeakMap();
		bySharing.set(sharingClientFor, byRegister);
	}
	let token = byRegister.get(register);
	if (token === undefined) {
		token = Object.freeze({});
		byRegister.set(register, token);
	}
	return token;
}

/**
 * The stable identity of one auth client's actions. Better Auth's client answers every property
 * read of `authClient.rolebook` with a fresh callable path proxy, while the action functions
 * themselves are stable closures:
 *
 * 1. An object carrying exactly one registered closure triple is that auth client: its identity
 *    is the registration's token.
 * 2. An unregistered callable proxy (a function whose `fetchScope`, `sharingClientFor` and
 *    `register` all read as functions) is identified by that exact leaf triple, so a fresh proxy
 *    on every render over the same functions keeps one identity, and swapping any leaf is another.
 * 3. Anything else (a fake, a wrapper object, a class instance sharing prototype methods with
 *    another) is its own identity, so two of them never collide.
 *
 * Every read is guarded: a throwing getter or hostile proxy is simply its own identity.
 */
export function actionsIdentity(actions: RolebookActions): object {
	const registered = registrationOf(actions);
	if (registered !== undefined) return registered.token;
	if (typeof actions === "function") {
		const fetchScope = read(actions, "fetchScope");
		const sharingClientFor = read(actions, "sharingClientFor");
		const register = read(actions, "register");
		if (
			typeof fetchScope === "function" &&
			typeof sharingClientFor === "function" &&
			typeof register === "function"
		)
			return proxyToken(fetchScope, sharingClientFor, register);
	}
	return actions;
}

/**
 * Call `localChange()` on every registered controller. One controller throwing does not stop the
 * others. This is the one local-change mechanism: the auth client's own path listener and
 * `refreshScope()` both use it.
 */
export function signalLocalChange(controllers: Iterable<LocalChangeTarget>): void {
	for (const controller of Array.from(controllers)) {
		try {
			controller.localChange();
		} catch {
			// One controller's failure does not stop the others.
		}
	}
}

/**
 * Build and register the extended action object for `actions`. `controllers` is the live set the
 * plugin's `register` maintains, so a controller registered later is signalled too.
 */
export function extendActions(
	actions: RolebookActions,
	controllers: ReadonlySet<LocalChangeTarget>,
): RolebookTenancyActions {
	const extended: RolebookTenancyActions = Object.freeze({
		fetchScope: actions.fetchScope,
		sharingClientFor: actions.sharingClientFor,
		register: actions.register,
		refreshScope(...unexpected: unknown[]): void {
			// Fail closed on a misunderstanding: a caller passing a workspace would otherwise believe
			// it selected one. The server's own active-workspace record is the only selector.
			if (unexpected.length !== 0)
				throw new TypeError("refreshScope() takes no arguments; the server selects the tenant");
			signalLocalChange(controllers);
		},
	});
	const entry: Registration = Object.freeze({
		fetchScope: actions.fetchScope,
		sharingClientFor: actions.sharingClientFor,
		register: actions.register,
		token: Object.freeze({}),
		extended,
	});
	const list = registrations.get(actions.fetchScope);
	if (list === undefined) registrations.set(actions.fetchScope, [entry]);
	else list.push(entry);
	return extended;
}

/**
 * The extended actions for an auth client's `rolebook` actions (or the auth client itself), or
 * `undefined` for an old client, a fake, or anything else that was never extended.
 */
export function tenancyActionsOf(source: unknown): RolebookTenancyActions | undefined {
	const direct = extensionOf(source);
	if (direct !== undefined) return direct;
	return extensionOf(read(source, "rolebook"));
}

function read(source: unknown, key: string): unknown {
	// Better Auth's client is a callable proxy, so functions are candidates too.
	if ((typeof source !== "object" && typeof source !== "function") || source === null)
		return undefined;
	try {
		return (source as Record<string, unknown>)[key];
	} catch {
		return undefined;
	}
}

function extensionOf(actions: unknown): RolebookTenancyActions | undefined {
	return registrationOf(actions)?.extended;
}
