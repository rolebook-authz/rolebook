/**
 * Internal (no package export): the server side of a bound tenancy kit (Track 2A).
 *
 * `rolebook(kit)` and `getRolebook(auth)` branch once on the kit's mode. Organization kits keep the
 * existing code in `plugin.ts` and `helpers.ts`; `single` and `membership-table` kits are served
 * here. One function, `admitRequest`, serves discovery, the ten operations and the server helper,
 * so the three entries cannot drift.
 *
 * The plugin options of a bound kit are captured once into a frozen per-plugin-object binding that
 * every endpoint closure holds directly. Nothing is stored on the kit, on `plugin.options` or in
 * module state other than the `WeakMap`s keyed by the plugin object, the binding and one sealed
 * session result. Organization kits share only the session seal, owned by the plugin object that
 * one `rolebook(kit)` call returned.
 *
 * This module imports neither `plugin.ts` nor `helpers.ts`: they import it.
 */
import { isProxy } from "node:util/types";
import {
	createResponseHeaders,
	csrfAllowed,
	errorResponse,
	isJsonContentType,
} from "@rolebook/server/core";
import type { TenantContext, TenantSharing } from "@rolebook/sharing";
import { getAuthoritativeSessionFromCtx, isStateful } from "better-auth/api";
import { contended } from "./contention.js";
import {
	kitClosedError,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
	refuse,
} from "./errors.js";
import { type AnyBetterAuthSharingKit, isKit } from "./factory.js";
import type { ResolvedBetterAuthTables } from "./tables.js";
import type {
	AdmissionTicket,
	BoundKitMode,
	BoundMode,
	ReconciliationPhase,
	ResolveTenant,
	Selection,
	TenancyMode,
} from "./tenancy-contract.js";
import {
	admit,
	assertAuthDatabase,
	assertAuthModels,
	boundOperator,
	kitMode,
	peerForAdmission,
	runAdmitted,
	scopePolicy,
	tenantForAdmission,
} from "./tenancy-kit.js";
import {
	type DirectOperation,
	EXPECTED_ACTOR_HEADER,
	EXPECTED_TENANT_HEADER,
	expectedScopeAdmits,
	isBoundPolicyLabel,
	isScopeActor,
	isScopeTenant,
	noActiveOrganizationBody,
	readyScopeBody,
	WIRE_REFUSALS,
	type WireRefusalName,
} from "./tenancy-wire.js";

export type { ResolveTenant } from "./tenancy-contract.js";

/** The three tenancy modes, as the server side names them. */
export type Mode = TenancyMode;

/** What the reconciliation authorizer is asked: one phase of one durable operation. */
export type ReconciliationAuthorizationInput = Readonly<{
	/** The operator's own actor, from the authoritative session. */
	actor: string;
	tenantId: string;
	subjectId: string;
	/** The stable, opaque operation ID shared by every phase and retry. */
	operationId: string;
	intent: "remove" | "replace" | "rejoin";
	phase: ReconciliationPhase;
}>;

/**
 * The application's attestation for one reconciliation phase: `false`, or an authorization with a
 * stable decision reference. A removal needs `permanent`, an account incarnation change needs
 * `sessionsInvalidated`; neither is inferred from a generic permission.
 */
export type ReconciliationAuthorization =
	| false
	| Readonly<{
			authorized: true;
			proofId: string;
			permanent: boolean;
			sessionsInvalidated: boolean;
	  }>;

/** The bound-only reconciliation authorizer a plugin instance captures (Phase 3 consumes it). */
export type RolebookAuthorizeReconciliation = (
	input: ReconciliationAuthorizationInput,
) => ReconciliationAuthorization | Promise<ReconciliationAuthorization>;

declare const MODE: unique symbol;

/** A declaration-only mode marker on a typed plugin: never a runtime property. */
export type ModeCarrier<M extends Mode> = { readonly [MODE]?: M };

/** The mode a typed kit is in: a bound kit's brand, otherwise organization. */
export type KitModeOf<K> = [BoundKitMode<K>] extends [never] ? "organization" : BoundKitMode<K>;

/** The options `rolebookTenancy(kit, options)` accepts, derived from the kit's mode alone. */
export type TenancyPluginOptions<M extends Mode> = [M] extends ["organization"]
	? {
			readonly memberRemoval?: "revoke" | "retain";
			readonly resolveTenant?: never;
			readonly authorizeReconciliation?: never;
		}
	: [M] extends ["membership-table"]
		? {
				readonly memberRemoval?: never;
				readonly resolveTenant?: ResolveTenant;
				readonly authorizeReconciliation?: RolebookAuthorizeReconciliation;
			}
		: {
				readonly memberRemoval?: never;
				readonly resolveTenant?: never;
				readonly authorizeReconciliation?: RolebookAuthorizeReconciliation;
			};

/** An explicit route candidate for `forRequest(headers, route)` in `membership-table` mode. */
export type TenancyRoute = { readonly tenantId: string };

type RolebookEntry = { readonly id: "rolebook" };

/**
 * The mode of the `rolebook()` plugin in a typed Better Auth instance: a typed plugin's marker, an
 * unmarked plugin's `"organization"`, and `unknown` for a loosely typed instance or one without a
 * `rolebook()` entry.
 */
export type ModeOf<TAuth> = TAuth extends {
	readonly options: { readonly plugins?: readonly (infer P)[] | undefined };
}
	? [Extract<P, RolebookEntry>] extends [never]
		? unknown
		: Extract<P, RolebookEntry> extends ModeCarrier<infer M extends Mode>
			? M
			: "organization"
	: unknown;

/**
 * `forRequest` of a typed server helper, returning `S`: the route overload exists only when the
 * mode is exactly `"membership-table"` (not a union, not unknown, not a missing plugin).
 */
export type TenancyForRequest<M, S> = [M] extends [never]
	? (headers: Headers) => S
	: unknown extends M
		? (headers: Headers) => S
		: [M] extends ["membership-table"]
			? {
					(headers: Headers): S;
					(headers: Headers, route: TenancyRoute): S;
				}
			: (headers: Headers) => S;

/** The frozen per-plugin-object capture every bound endpoint closure holds. */
export type ServerBinding = Readonly<{
	kit: AnyBetterAuthSharingKit;
	mode: BoundMode;
	resolveTenant: ResolveTenant | undefined;
	authorizeReconciliation: RolebookAuthorizeReconciliation | undefined;
	/** The plugin object's readiness probe (one in-flight probe shared, no cached answer). */
	readiness: () => Promise<boolean>;
}>;

type EndpointContext = Parameters<typeof getAuthoritativeSessionFromCtx>[0];

/* ---------------------------------------------------------------- shared with plugin.ts */

/** The trusted origins Better Auth resolved for this request. */
export function trustedOrigins(ctx: EndpointContext): ReadonlySet<string> {
	const origins = (ctx.context as { readonly trustedOrigins?: unknown }).trustedOrigins;
	return new Set(
		Array.isArray(origins) ? origins.filter((origin) => typeof origin === "string") : [],
	);
}

/** Report through the kit's internal-error hook; diagnostics never replace the response. */
export function report(kit: AnyBetterAuthSharingKit, error: unknown, request: Request): void {
	try {
		void Promise.resolve(kit.onInternalError(error, request)).catch(() => {});
	} catch {
		// Diagnostics never replace the response.
	}
}

/** A `KIT_CLOSED` refusal from a kit getter (`core`, `sharing`, `policyLabel()`) or admission. */
export function isKitClosedError(error: unknown): boolean {
	return error instanceof RolebookConfigurationError && error.code === "KIT_CLOSED";
}

/** A JSON response with the fixed response headers. */
export function jsonResponse(status: number, body: unknown): Response {
	const headers = createResponseHeaders();
	headers.set("content-type", "application/json; charset=utf-8");
	return new Response(JSON.stringify(body), { status, headers });
}

/** Better Auth's resolved tables (`ctx.tables`): each model's `modelName` and its fields' names. */
export type ResolvedAuthTables = Readonly<
	Record<
		string,
		| {
				readonly modelName?: unknown;
				readonly fields?: Readonly<Record<string, { readonly fieldName?: unknown }>>;
		  }
		| undefined
	>
>;

/** A Better Auth model named like one of Rolebook's own tables is refused. */
export function checkModelCollisions(
	schema: Readonly<Record<string, unknown>>,
	ownModels: ReadonlySet<unknown>,
	tables: ResolvedAuthTables,
): void {
	for (const [key, table] of Object.entries(tables as Record<string, { modelName?: unknown }>)) {
		if (key in schema) continue;
		if (typeof table.modelName === "string" && ownModels.has(table.modelName))
			throw new RolebookConfigurationError(
				"MODEL_NAME_COLLISION",
				`Better Auth model "${key}" uses the Rolebook table name "${table.modelName}"`,
			);
	}
}

/* ---------------------------------------------------------------- mode and closure */

/** A bound kit's mode, or `undefined` for an organization kit or a foreign value. */
export function boundModeOf(kit: unknown): BoundMode | undefined {
	if (isKit(kit) || typeof kit !== "object" || kit === null) return undefined;
	try {
		return kitMode(kit) as BoundMode;
	} catch (error) {
		if (error instanceof RolebookConfigurationError && error.code === "FOREIGN_KIT")
			return undefined;
		throw error;
	}
}

/** Whether a bound kit is closed: I/O-free, through the registry's own closure check. */
export function boundClosed(kit: unknown): boolean {
	try {
		boundOperator(kit);
		return false;
	} catch (error) {
		if (isKitClosedError(error)) return true;
		throw error;
	}
}

/* ---------------------------------------------------------------- option capture */

function invalidOptions(message: string): never {
	refuse("INVALID_OPTIONS", message);
}

/** A captured function option: absent, or a plain (non-Proxy) function kept by identity. */
function capturedFunction<T>(value: unknown, name: string): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "function" || isProxy(value))
		invalidOptions(`options.${name} must be a function`);
	return value as T;
}

/**
 * The plugin options of a bound kit, captured before any property is read through `[[Get]]`:
 * `undefined` is `{}`; a Proxy, a non-plain object, a symbol key, an unknown key, `memberRemoval`
 * (either value, even `undefined`) or an accessor is `INVALID_OPTIONS`. Each function is kept by
 * identity and never called here.
 */
export function captureServerOptions(
	mode: BoundMode,
	options: unknown,
): Readonly<{
	resolveTenant: ResolveTenant | undefined;
	authorizeReconciliation: RolebookAuthorizeReconciliation | undefined;
}> {
	const values: Record<string, unknown> = Object.create(null);
	if (options !== undefined) {
		if (typeof options !== "object" || options === null || isProxy(options))
			invalidOptions(`rolebook(kit, options) on a ${mode} kit takes a plain options object`);
		const prototype = Object.getPrototypeOf(options);
		if (Array.isArray(options) || (prototype !== Object.prototype && prototype !== null))
			invalidOptions(`rolebook(kit, options) on a ${mode} kit takes a plain options object`);
		const allowed =
			mode === "single"
				? ["authorizeReconciliation"]
				: ["resolveTenant", "authorizeReconciliation"];
		for (const key of Reflect.ownKeys(options)) {
			if (key === "memberRemoval")
				invalidOptions(
					`options.memberRemoval is organization-only; a ${mode} kit has no member-removal hook`,
				);
			if (typeof key !== "string" || !allowed.includes(key))
				invalidOptions(
					`rolebook(kit, options) on a ${mode} kit accepts only ${allowed.join(" and ")}`,
				);
			const descriptor = Object.getOwnPropertyDescriptor(options, key) as PropertyDescriptor;
			if (!("value" in descriptor) || descriptor.enumerable !== true)
				invalidOptions(`options.${key} must be an enumerable data property`);
			values[key] = descriptor.value;
		}
	}
	return Object.freeze({
		resolveTenant: capturedFunction<ResolveTenant>(values.resolveTenant, "resolveTenant"),
		authorizeReconciliation: capturedFunction<RolebookAuthorizeReconciliation>(
			values.authorizeReconciliation,
			"authorizeReconciliation",
		),
	});
}

/**
 * Organization kits refuse the bound-only keys at runtime, even with an `undefined` value: a
 * silently ignored resolver or authorizer would read as working.
 */
export function refuseBoundOnlyKeys(options: unknown): void {
	for (const key of ["resolveTenant", "authorizeReconciliation"])
		if (key in Object(options))
			throw new TypeError(`options.${key} is only accepted for a single or membership-table kit`);
}

/* ---------------------------------------------------------------- binding registry */

const BINDINGS = new WeakMap<object, ServerBinding>();
/** The session-seal owner of each organization-mode plugin object `rolebook()` returned. */
const ORGANIZATION_OWNERS = new WeakMap<object, object>();
const INITIALIZED = new WeakSet<ServerBinding>();

/** Build the frozen binding of one `rolebook()` call on a bound kit. */
export function createBinding(
	kit: AnyBetterAuthSharingKit,
	mode: BoundMode,
	options: unknown,
	readiness: () => Promise<boolean>,
): ServerBinding {
	const captured = captureServerOptions(mode, options);
	return Object.freeze({
		kit,
		mode,
		resolveTenant: captured.resolveTenant,
		authorizeReconciliation: captured.authorizeReconciliation,
		readiness,
	});
}

/** Register the binding under the plugin object `rolebook()` returns. */
export function bindPlugin(plugin: object, binding: ServerBinding): void {
	BINDINGS.set(plugin, binding);
}

/** The binding of a plugin object `rolebook()` returned for a bound kit. */
export function bindingOf(plugin: unknown): ServerBinding | undefined {
	return typeof plugin === "object" && plugin !== null ? BINDINGS.get(plugin) : undefined;
}

/** Register the session-seal owner under the plugin object `rolebook()` returns for an organization kit. */
export function bindOrganizationPlugin(plugin: object, owner: object): void {
	ORGANIZATION_OWNERS.set(plugin, owner);
}

/** The session-seal owner of a plugin object `rolebook()` returned for an organization kit. */
export function organizationOwnerOf(plugin: unknown): object | undefined {
	return typeof plugin === "object" && plugin !== null
		? ORGANIZATION_OWNERS.get(plugin)
		: undefined;
}

/** Whether the binding's `init` has completed successfully at least once. */
export function boundInitialized(binding: ServerBinding): boolean {
	return INITIALIZED.has(binding);
}

/**
 * Private lookup for Phase 3's operator helper: the kit, mode and reconciliation authorizer the
 * plugin object captured. Anything but a bound `rolebook()` plugin object is `FOREIGN_KIT`.
 */
export function reconciliationBindingOf(plugin: unknown): Readonly<{
	kit: AnyBetterAuthSharingKit;
	mode: BoundMode;
	authorizeReconciliation: RolebookAuthorizeReconciliation | undefined;
}> {
	const binding = bindingOf(plugin);
	if (binding === undefined)
		refuse("FOREIGN_KIT", "not a rolebook() plugin object of a single or membership-table kit");
	return Object.freeze({
		kit: binding.kit,
		mode: binding.mode,
		authorizeReconciliation: binding.authorizeReconciliation,
	});
}

/* ---------------------------------------------------------------- init */

/** Better Auth's resolved physical user model, in the kit's `ResolvedBetterAuthTables` shape. */
function resolvedUserTables(tables: ResolvedAuthTables): ResolvedBetterAuthTables {
	const user = tables.user;
	const field = (name: string): string => {
		const resolved = user?.fields?.[name]?.fieldName;
		return typeof resolved === "string" && resolved.length > 0 ? resolved : name;
	};
	// No schema: the kit resolves Better Auth's unqualified tables live through `search_path`, on
	// every `apply()`, `enroll()`, `arm()` and readiness probe, never from static pool options.
	return Object.freeze({
		schema: undefined,
		user: typeof user?.modelName === "string" ? user.modelName : "user",
		member: "member",
		memberId: "id",
		memberOrganizationId: "organizationId",
		memberUserId: "userId",
		memberRole: "role",
		// Better Auth never renames `id`.
		userId: "id",
		userEmail: field("email"),
		userEmailVerified: field("emailVerified"),
		userName: field("name"),
	});
}

type InitContext = {
	readonly options: {
		readonly database?: unknown;
		readonly plugins?: readonly { readonly id?: unknown }[];
		readonly advanced?: { readonly database?: { readonly joins?: unknown } };
	};
	readonly adapter?: { readonly id?: unknown };
	readonly tables: unknown;
};

/**
 * `init` for a bound kit, I/O-free: the database and adapter (one shared check), stateful
 * sessions, no organization plugin, exactly one `rolebook()` plugin, Better Auth's resolved user
 * model against the kit's, then Rolebook table-name collisions.
 */
export function boundInit(
	binding: ServerBinding,
	ctx: InitContext,
	ownModels: ReadonlySet<unknown>,
): void {
	const { kit } = binding;
	assertAuthDatabase(kit, {
		database: ctx.options.database,
		adapterId: ctx.adapter?.id,
		joins: ctx.options.advanced?.database?.joins,
	});
	if (!isStateful({ context: ctx } as never))
		refuse(
			"STATELESS_SESSIONS_UNSUPPORTED",
			"sessions must be stored server-side so revocation is authoritative",
		);
	const plugins = ctx.options.plugins ?? [];
	if (plugins.some((plugin) => plugin?.id === "organization"))
		refuse(
			"BETTER_AUTH_INCOMPATIBLE",
			`a ${binding.mode} kit selects tenants without the organization plugin; remove organization()`,
		);
	if (plugins.filter((plugin) => plugin?.id === "rolebook").length !== 1)
		refuse(
			"BETTER_AUTH_INCOMPATIBLE",
			`a ${binding.mode} kit requires exactly one rolebook() plugin in one Better Auth instance`,
		);
	const tables = ctx.tables as ResolvedAuthTables;
	assertAuthModels(kit, resolvedUserTables(tables));
	checkModelCollisions(kit.schema, ownModels, tables);
	INITIALIZED.add(binding);
}

/* ---------------------------------------------------------------- session facts and seal */

type SessionFacts = Readonly<{ actor: string; sessionCurrent: () => Promise<boolean> }>;

/**
 * The authoritative session's actor (cookie cache bypassed). The joined user must be the user the
 * session row names and a header-safe scope actor; otherwise there is no session. A bound mode
 * never reads `activeOrganizationId`. A lookup that throws propagates.
 */
async function readSessionFacts(ctx: EndpointContext): Promise<SessionFacts | undefined> {
	const result = (await getAuthoritativeSessionFromCtx(ctx)) as
		| {
				readonly session?: {
					readonly userId?: unknown;
					readonly id?: unknown;
					readonly token?: unknown;
				} | null;
				readonly user?: { readonly id?: unknown } | null;
		  }
		| null
		| undefined;
	const userId = result?.user?.id;
	if (result?.session == null || !isScopeActor(userId) || result.session.userId !== userId)
		return undefined;
	const { id, token } = result.session;
	if (typeof id !== "string" || !id || typeof token !== "string" || !token) return undefined;
	// Keep the credential inside the sealed invocation. Never consult a transformed API response.
	const adapter = ctx.context.internalAdapter;
	return Object.freeze({
		actor: userId,
		async sessionCurrent() {
			const current = await adapter.findSession(token);
			return (
				current?.session.id === id &&
				current.session.token === token &&
				current.session.userId === userId &&
				current.user.id === userId &&
				current.session.expiresAt.getTime() > Date.now()
			);
		},
	});
}

/**
 * The module-private input key under which one `forRequest` hands its call token to the session
 * endpoint. Better Auth copies an `auth.api` input onto the endpoint context, symbol keys
 * included, but copies `headers` into a new object, so the headers cannot identify the call.
 */
const CALL = Symbol("rolebook.session.call");

/**
 * `owner` is what minted the answer: a bound kit's binding, or the owner token of one organization
 * mode `rolebook(kit)` plugin object. Better Auth instances that register the same plugin object
 * share its owner.
 */
type Seal<TFacts> = Readonly<{ owner: object; call: object; facts: TFacts }>;
type Seals<TFacts> = WeakMap<object, Seal<TFacts>>;

const SEALS: Seals<SessionFacts> = new WeakMap();
const ORGANIZATION_SEALS: Seals<OrganizationSession> = new WeakMap();

/** Seal `answer` to the `forRequest` call that asked. A direct `auth.api` call has no token. */
function sealSession<TFacts>(
	seals: Seals<TFacts>,
	ctx: EndpointContext,
	owner: object,
	answer: object,
	facts: TFacts,
): void {
	const call = (ctx as { readonly [CALL]?: object })[CALL];
	if (call !== undefined) seals.set(answer, Object.freeze({ owner, call, facts }));
}

/**
 * Call the server-only session endpoint with `{ headers }` and a fresh call token, and return the
 * facts of the genuine answer `owner` minted for exactly this call, consumed. A replay, clone or
 * forgery has no seal. The seal of another call or owner is refused and left in place, so
 * delivering it to the wrong caller does not break its own. The headers themselves are not
 * compared: a trusted before-hook (Better Auth's `bearer()`) may rewrite them.
 */
async function readSealedSession<TFacts>(
	auth: { readonly api: object },
	seals: Seals<TFacts>,
	owner: object,
	headers: Headers,
): Promise<TFacts | undefined> {
	// Not `auth.api.getSession`: a `customSession` plugin replaces that endpoint, and its projection
	// must not choose the actor or the tenant.
	const read = (auth.api as { readonly rolebookSession?: unknown }).rolebookSession;
	if (typeof read !== "function") throw new TypeError("auth has no rolebook() plugin");
	const call = Object.freeze({});
	const result = await (read as (input: object) => Promise<unknown>)({ headers, [CALL]: call });
	if (typeof result !== "object" || result === null) return undefined;
	const sealed = seals.get(result);
	if (sealed === undefined || sealed.owner !== owner || sealed.call !== call) return undefined;
	seals.delete(result);
	return sealed.facts;
}

/** An organization kit's session: the actor and, when one is active, the organization. */
export type OrganizationSession = Readonly<{ actor: string; tenant: string | undefined }>;

/** The frozen answer of an organization plugin's session endpoint, sealed to the call that asked. */
export function sealOrganizationSession(
	owner: object,
	ctx: EndpointContext,
	session: OrganizationSession,
): OrganizationSession {
	const answer = Object.freeze({ actor: session.actor, tenant: session.tenant });
	sealSession(ORGANIZATION_SEALS, ctx, owner, answer, answer);
	return answer;
}

/** The session of one organization-mode `forRequest`; `undefined` unless its seal opens. */
export function readOrganizationSession(
	auth: { readonly api: object },
	owner: object,
	headers: Headers,
): Promise<OrganizationSession | undefined> {
	return readSealedSession(auth, ORGANIZATION_SEALS, owner, headers);
}

/**
 * `GET /rolebook/session` (server-only) for a bound kit: `null` without a session, otherwise a
 * frozen `{ actor }`, sealed to the `forRequest` call that asked. A direct `auth.api` call carries
 * no call token and its answer is never sealed. It reads nothing from the query, body or URL.
 */
export async function boundSession(
	binding: ServerBinding,
	ctx: EndpointContext,
): Promise<Readonly<{ actor: string }> | null> {
	const facts = await readSessionFacts(ctx);
	if (facts === undefined) return null;
	const answer = Object.freeze({ actor: facts.actor });
	sealSession(SEALS, ctx, binding, answer, facts);
	return answer;
}

/* ---------------------------------------------------------------- admission */

type Admitted =
	| Readonly<{ kind: "none" }>
	| Readonly<{ kind: "ready"; actor: string; tenant: string; ticket: AdmissionTicket }>;

const NONE: Admitted = Object.freeze({ kind: "none" as const });

/**
 * Per-request state: whether the resolver answered something that is not a tenant ID, and what it
 * threw, so an application's error is never mistaken for this kit's own.
 */
type RequestState = {
	invalidResolverOutput: boolean;
	resolverFailure?: Readonly<{ error: unknown }>;
};

type AdmissionHook = (kit: object) => Promise<void>;
let admissionHook: AdmissionHook | undefined;

/**
 * Internal test seam: awaited after each admission completes and before its answer is used, so a
 * test can close the kit or change membership between admission and dispatch. Unset in production.
 */
export function useAdmissionHook(next: AdmissionHook | undefined): void {
	admissionHook = next;
}

/**
 * The resolver of one authenticated request: called at most once with exactly a frozen
 * `{ actor }`; `null`/`undefined` is no tenant; an invalid answer is no tenant and flags the
 * request; a throw or rejection is recorded on the request and propagates.
 */
function guardedResolver(
	resolveTenant: ResolveTenant,
	actor: string,
	state: RequestState,
): ResolveTenant {
	let answer: Promise<string | null> | undefined;
	return () => {
		answer ??= (async () => {
			let value: unknown;
			try {
				value = await Reflect.apply(resolveTenant, undefined, [Object.freeze({ actor })]);
			} catch (error) {
				state.resolverFailure = Object.freeze({ error });
				throw error;
			}
			if (value === null || value === undefined) return null;
			if (isScopeTenant(value)) return value;
			state.invalidResolverOutput = true;
			return null;
		})();
		return answer;
	};
}

/**
 * One admission for discovery, operations and the helper. No `try`: a storage, lease, decoding or
 * resolver failure rejects and is never no scope.
 */
async function admitRequest(
	binding: ServerBinding,
	facts: SessionFacts,
	route: TenancyRoute | undefined,
	state: RequestState,
): Promise<Admitted> {
	let selection: Selection | undefined;
	if (binding.mode === "single") selection = Object.freeze({ kind: "session" as const });
	else if (route !== undefined)
		selection = Object.freeze({ kind: "route" as const, tenantId: route.tenantId });
	else if (binding.resolveTenant !== undefined)
		selection = Object.freeze({
			kind: "active" as const,
			resolveTenant: guardedResolver(binding.resolveTenant, facts.actor, state),
		});
	if (selection === undefined) return NONE;
	const admission = await admit(binding.kit, facts, selection);
	const hook = admissionHook;
	if (hook !== undefined) await hook(binding.kit);
	if (admission.status !== "ready") return NONE;
	if (
		admission.actor !== facts.actor ||
		!isScopeTenant(admission.tenant) ||
		(route !== undefined && admission.tenant !== route.tenantId)
	)
		throw new Error("Rolebook admission answered another actor or tenant than it was asked");
	return Object.freeze({
		kind: "ready" as const,
		actor: admission.actor,
		tenant: admission.tenant,
		ticket: admission.ticket,
	});
}

function refusal(name: WireRefusalName, headers: Headers): Response {
	const { status, code, message } = WIRE_REFUSALS[name];
	return errorResponse(status, code, message, headers);
}

/**
 * The schema-unavailable refusal of a bound kit, reported through the kit's internal-error hook
 * with why: closed, or its Sharing tables missing (readiness false).
 */
function unavailable(kit: AnyBetterAuthSharingKit, request: Request, headers: Headers): Response {
	report(
		kit,
		new Error(
			boundClosed(kit)
				? "Rolebook kit is closed; Sharing operations are refused"
				: "Rolebook sharing tables are missing; run getRolebookMigrations(auth).apply()",
		),
		request,
	);
	return refusal("schemaUnavailable", headers);
}

const INVALID_RESOLVER_OUTPUT = "resolveTenant returned an invalid tenant id";

/**
 * A thrown admission or admitted run: `503` when the kit is closed, migrations are pending or the
 * independent readiness probe says the schema is unavailable, or for exhausted PostgreSQL
 * contention; otherwise reported once and `500`. `sharing.explain` answers exhausted contention with
 * its own fixed bodies: the private `404` when inspection is disabled, else its `503`.
 * A code on an error the application's resolver threw says nothing about this kit, so that error
 * is judged by the kit's own state alone.
 */
async function classifyAdmissionFailure(
	binding: ServerBinding,
	state: RequestState,
	error: unknown,
	request: Request,
	headers: Headers,
	operation?: DirectOperation,
): Promise<Response> {
	const { kit } = binding;
	const known =
		state.resolverFailure?.error !== error &&
		error instanceof RolebookConfigurationError &&
		(error.code === "KIT_CLOSED" || error.code === "MIGRATIONS_PENDING");
	if (known || boundClosed(kit)) return unavailable(kit, request, headers);
	let ready: boolean;
	try {
		ready = await binding.readiness();
	} catch (probe) {
		report(kit, probe, request);
		ready = false;
	}
	if (!ready || boundClosed(kit)) return unavailable(kit, request, headers);
	// Admission's snapshot lost to concurrent writers on every attempt: nothing was written, and the
	// same request can succeed later. Answered as when the operation itself loses.
	if (state.resolverFailure?.error !== error && contended("postgres", error)) {
		if (operation === "sharing.explain")
			return kit.core.inspectionEnabled
				? errorResponse(503, "INSPECTION_UNAVAILABLE", "Inspection unavailable", headers)
				: errorResponse(404, "NOT_FOUND_OR_DENIED", "Not found or denied", headers);
		return errorResponse(
			503,
			"HIERARCHY_UNAVAILABLE",
			"Hierarchy unavailable",
			headers,
			undefined,
			"serialization_conflict",
		);
	}
	report(kit, error, request);
	return refusal("internal", headers);
}

/** Readiness for an admitted request: a rejection is reported and counts as not ready. */
async function readyAfterAdmission(binding: ServerBinding, request: Request): Promise<boolean> {
	try {
		return (await binding.readiness()) && !boundClosed(binding.kit);
	} catch (error) {
		report(binding.kit, error, request);
		return false;
	}
}

/**
 * `POST /rolebook/v1/<operation>` for a bound kit. Order: request, CSRF, JSON, authoritative
 * session, admission (a throw classified), selected tenant, expected-scope refusal, readiness,
 * dispatch under the admission. Only then does `core.run` decode, dispatch and map errors.
 */
export async function boundOperation(
	binding: ServerBinding,
	operation: DirectOperation,
	ctx: EndpointContext,
): Promise<Response> {
	const { kit } = binding;
	const headers = createResponseHeaders();
	const request = ctx.request;
	if (!(request instanceof Request)) return refusal("invalidRequest", headers);
	if (!csrfAllowed(request, trustedOrigins(ctx))) return refusal("csrf", headers);
	if (!isJsonContentType(request.headers.get("content-type")))
		return refusal("unsupportedMediaType", headers);
	let facts: SessionFacts | undefined;
	try {
		facts = await readSessionFacts(ctx);
	} catch (error) {
		report(kit, error, request);
		return refusal("internal", headers);
	}
	if (facts === undefined) return refusal("noTenantContext", headers);
	const state: RequestState = { invalidResolverOutput: false };
	let admitted: Admitted;
	try {
		admitted = await admitRequest(binding, facts, undefined, state);
	} catch (error) {
		return classifyAdmissionFailure(binding, state, error, request, headers, operation);
	}
	if (admitted.kind === "none") {
		if (state.invalidResolverOutput) report(kit, new TypeError(INVALID_RESOLVER_OUTPUT), request);
		return refusal("noTenantContext", headers);
	}
	const expected = {
		actor: request.headers.get(EXPECTED_ACTOR_HEADER),
		tenant: request.headers.get(EXPECTED_TENANT_HEADER),
	};
	if (!expectedScopeAdmits(expected, admitted)) return refusal("scopeChanged", headers);
	if (!(await readyAfterAdmission(binding, request))) return unavailable(kit, request, headers);
	const context: TenantContext = Object.freeze({
		tenantId: admitted.tenant,
		actor: Object.freeze({ type: SUBJECT_TYPE, id: admitted.actor }),
	});
	try {
		const core = kit.core;
		return await runAdmitted(kit, admitted.ticket, () =>
			core.run({ operation, request, context, headers }),
		);
	} catch (error) {
		return classifyAdmissionFailure(binding, state, error, request, headers, operation);
	}
}

/** The `ResourceRef.type` of a Better Auth user as a Rolebook actor. */
const SUBJECT_TYPE = "user";

/**
 * `GET /rolebook/scope` for a bound kit. It ignores the expected-scope headers. After admission it
 * probes readiness before releasing the bound policy label, so a ready scope is never shown for a
 * kit whose every operation would be unavailable.
 */
export async function boundScope(binding: ServerBinding, ctx: EndpointContext): Promise<Response> {
	const { kit } = binding;
	const headers = createResponseHeaders();
	const request = ctx.request;
	if (!(request instanceof Request)) return refusal("invalidRequest", headers);
	if (!csrfAllowed(request, trustedOrigins(ctx))) return refusal("csrf", headers);
	let facts: SessionFacts | undefined;
	try {
		facts = await readSessionFacts(ctx);
	} catch (error) {
		report(kit, error, request);
		return refusal("internal", headers);
	}
	if (facts === undefined) return refusal("noSession", headers);
	const state: RequestState = { invalidResolverOutput: false };
	let admitted: Admitted;
	try {
		admitted = await admitRequest(binding, facts, undefined, state);
	} catch (error) {
		return classifyAdmissionFailure(binding, state, error, request, headers);
	}
	if (admitted.kind === "none") {
		if (state.invalidResolverOutput) report(kit, new TypeError(INVALID_RESOLVER_OUTPUT), request);
		return jsonResponse(200, noActiveOrganizationBody());
	}
	if (!(await readyAfterAdmission(binding, request))) return unavailable(kit, request, headers);
	try {
		const policy = scopePolicy(kit, admitted.ticket);
		if (!isBoundPolicyLabel(policy)) throw new Error("Rolebook bound policy label is malformed");
		return jsonResponse(
			200,
			readyScopeBody({ actor: admitted.actor, tenant: admitted.tenant, policy }),
		);
	} catch (error) {
		if (isKitClosedError(error)) return unavailable(kit, request, headers);
		report(kit, error, request);
		return refusal("internal", headers);
	}
}

/* ---------------------------------------------------------------- server helper */

/** Thrown for a second argument where the mode accepts none. */
export const ROUTE_ONLY_MEMBERSHIP_TABLE =
	"forRequest(headers, { tenantId }) is only accepted for a membership-table kit";

/** An explicit route, captured eagerly: a malformed shape is a `TypeError`, no getter runs. */
function captureRoute(value: unknown): TenancyRoute {
	const shape = "the route must be exactly { tenantId: string }";
	if (typeof value !== "object" || value === null || isProxy(value)) throw new TypeError(shape);
	const prototype = Object.getPrototypeOf(value);
	if (Array.isArray(value) || (prototype !== Object.prototype && prototype !== null))
		throw new TypeError(shape);
	const keys = Reflect.ownKeys(value);
	if (keys.length !== 1 || keys[0] !== "tenantId") throw new TypeError(shape);
	const descriptor = Object.getOwnPropertyDescriptor(value, "tenantId") as PropertyDescriptor;
	if (!("value" in descriptor) || descriptor.enumerable !== true) throw new TypeError(shape);
	const tenantId: unknown = descriptor.value;
	if (typeof tenantId !== "string") throw new TypeError(shape);
	// A user-controlled route parameter that is not a tenant ID is the ordinary no-scope refusal,
	// with no session read and no resolver fallback.
	if (!isScopeTenant(tenantId)) throw new RolebookUnauthenticatedError();
	return Object.freeze({ tenantId });
}

type CapturedCall = Readonly<{
	headers: Headers;
	expected: Readonly<{ actor: string | null; tenant: string | null }>;
	route: TenancyRoute | undefined;
}>;

/** Everything `forRequest` uses, captured synchronously before any I/O. */
function captureBoundCall(
	mode: BoundMode,
	headers: unknown,
	rest: readonly unknown[],
): CapturedCall {
	if (rest.length > 1) throw new TypeError("forRequest takes at most (headers, route)");
	if (rest.length === 1 && mode !== "membership-table")
		throw new TypeError(ROUTE_ONLY_MEMBERSHIP_TABLE);
	// Brand-checks `headers` and snapshots both expectations before the session read.
	const read = (name: string) => Headers.prototype.get.call(headers, name);
	const expected = Object.freeze({
		actor: read(EXPECTED_ACTOR_HEADER),
		tenant: read(EXPECTED_TENANT_HEADER),
	});
	const route = rest.length === 1 ? captureRoute(rest[0]) : undefined;
	return Object.freeze({ headers: headers as Headers, expected, route });
}

/** The frozen request scope of one admission; every method revalidates through the facade. */
function boundRequestScope(kit: AnyBetterAuthSharingKit, admitted: Admitted & { kind: "ready" }) {
	const { actor, tenant, ticket } = admitted;
	const forTenant = (): TenantSharing<never> => tenantForAdmission(kit, ticket);
	return Object.freeze({
		actor,
		tenant,
		async can(resource: unknown, action: string): Promise<boolean> {
			const decision = await forTenant().authorize({ resource, action } as never);
			return (decision as { readonly allowed?: unknown }).allowed === true;
		},
		forTenant,
	});
}

/**
 * `getRolebook(auth).forRequest(headers[, route])` for a bound kit. Capture is synchronous; then
 * the server-only session endpoint is read with `{ headers }` and a fresh call token, its seal is
 * opened only for this plugin binding and this call, the actor is admitted (an admission failure
 * propagates unchanged), and present expected headers must admit the selected scope.
 */
export function boundForRequest(
	auth: { readonly api: object },
	binding: ServerBinding,
	headers: unknown,
	rest: readonly unknown[],
): Promise<unknown> {
	let captured: CapturedCall;
	try {
		captured = captureBoundCall(binding.mode, headers, rest);
	} catch (error) {
		return Promise.reject(error);
	}
	return admitForRequest(auth, binding, captured).then((admitted) =>
		boundRequestScope(binding.kit, admitted),
	);
}

/** Same authenticated admission as forRequest, with an explicit tenant check in both modes. */
export async function pinPeerForRequest(
	auth: { readonly api: object },
	binding: ServerBinding,
	headers: Headers,
	input: TenancyRoute,
	initialized: () => Promise<void>,
) {
	const route = captureRoute(input);
	const captured = captureBoundCall(
		binding.mode,
		headers,
		binding.mode === "single" ? [] : [route],
	);
	// Keep the credential and expected headers from the same call across initialization.
	const snapshot = { ...captured, headers: new Headers(captured.headers) };
	await initialized();
	const admitted = await admitForRequest(auth, binding, snapshot);
	if (admitted.tenant !== route.tenantId) throw new RolebookUnauthenticatedError();
	return peerForAdmission(binding.kit, admitted.ticket);
}

async function admitForRequest(
	auth: { readonly api: object },
	binding: ServerBinding,
	captured: CapturedCall,
): Promise<Admitted & { kind: "ready" }> {
	const { kit } = binding;
	const facts = await readSealedSession(auth, SEALS, binding, captured.headers);
	if (facts === undefined) throw new RolebookUnauthenticatedError();
	if (boundClosed(kit)) throw kitClosedError();
	const admitted = await admitRequest(binding, facts, captured.route, {
		invalidResolverOutput: false,
	});
	if (admitted.kind === "none" || !expectedScopeAdmits(captured.expected, admitted))
		throw new RolebookUnauthenticatedError();
	if (boundClosed(kit)) throw kitClosedError();
	return admitted;
}
