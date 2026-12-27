/**
 * `@rolebook/better-auth/core`: bind a Better Auth session to Rolebook Core, without Sharing.
 *
 * It turns Better Auth's authoritative session and the active organization's member row into a
 * Core `BindInput` (the user as subject, each mapped organization role as a workspace-scoped
 * assignment) for `createAuthorizer().bind()` or a framework middleware's `getBinding`.
 *
 * This module imports nothing at run time: its only Rolebook import is type-only, so its runtime
 * import graph loads no `@rolebook/*` module (not Sharing, the HTTP server or the Better Auth plugin). Every refusal
 * is fail-closed: a configuration that could let another plugin or hook choose the session or the
 * member throws `BetterAuthCoreConfigurationError`, and a request that cannot be bound returns
 * `undefined` (a 401 in the middleware).
 */
import type { BindInput, ResourceRef, RoleAssignment } from "@rolebook/core";

/** Codes of `BetterAuthCoreConfigurationError`, one per refused configuration. */
export type BetterAuthCoreConfigurationCode =
	| "ORGANIZATION_PLUGIN_REQUIRED"
	| "CUSTOM_SESSION_UNSUPPORTED"
	| "STATELESS_SESSIONS_UNSUPPORTED"
	| "INVALID_OPTIONS";

/** A refused binding configuration. Thrown at construction, or before the first request is bound. */
export class BetterAuthCoreConfigurationError extends Error {
	readonly code: BetterAuthCoreConfigurationCode;

	constructor(code: BetterAuthCoreConfigurationCode, message: string) {
		super(message);
		this.name = "BetterAuthCoreConfigurationError";
		this.code = code;
	}
}

const MAX_ROLE_STRING = 512;
const MAX_ROLE_TOKEN = 128;
const MAX_ROLE_TOKENS = 64;
const MAX_ROLE_MAP_KEYS = 256;
const MAX_MAPPED_ROLES = 64;
const MAX_ID = 128;
const MAX_ASSIGNMENTS = 256;
const MAX_PRINCIPALS = 64;
// The same predicate Core applies to policy names (role and resource type names).
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const RESERVED = new Set(["__proto__", "prototype", "constructor"]);
// oxlint-disable-next-line no-control-regex -- a role column must not hold C0 controls or DEL.
const CONTROL = /[\x00-\x1f\x7f]/;
const EDGE_WHITESPACE = /^\s|\s$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const GET_SESSION_PATH = "/get-session";
const GET_ACTIVE_MEMBER_PATH = "/organization/get-active-member";

function invalid(message: string): never {
	throw new BetterAuthCoreConfigurationError("INVALID_OPTIONS", message);
}

function policyName(value: unknown): value is string {
	return typeof value === "string" && POLICY_NAME.test(value) && !RESERVED.has(value);
}

/** An opaque application identifier: 1 to 128 UTF-16 code units of well-formed Unicode. */
function opaqueId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length >= 1 &&
		value.length <= MAX_ID &&
		!LONE_SURROGATE.test(value)
	);
}

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function isPlainObject(value: unknown): value is object {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * An own data property, read without invoking a getter. Absent is `undefined`; an accessor or an
 * inherited property is refused, since its value could change between this check and Better Auth's
 * own read, and an inherited one is invisible to an own-property check.
 */
function own(target: object, key: string, where: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (descriptor === undefined) {
		if (key in target) invalid(`${where}.${key} must be an own data property`);
		return undefined;
	}
	if (!("value" in descriptor)) invalid(`${where}.${key} must be a data property`);
	return descriptor.value;
}

/** The elements of an array, each an own data property, without invoking getters or iterators. */
function elements(value: readonly unknown[], where: string): readonly unknown[] {
	const length = own(value, "length", where) as number;
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined || !("value" in descriptor))
			invalid(`${where}[${index}] must be a data element`);
		result.push(descriptor.value);
	}
	return result;
}

/**
 * The distinct role tokens of a Better Auth member's `role` column, in first-seen order, or
 * `undefined` when it is malformed. Better Auth stores several roles comma-separated and splits
 * them without trimming, so a token with surrounding whitespace is not the role it looks like:
 * it is refused, never trimmed. At most 512 characters, no control characters, no empty token, at
 * most 128 characters per token and 64 distinct tokens.
 */
export function parseBetterAuthMemberRoles(role: unknown): readonly string[] | undefined {
	if (typeof role !== "string" || role.length < 1 || role.length > MAX_ROLE_STRING) return;
	if (CONTROL.test(role) || LONE_SURROGATE.test(role)) return;
	const tokens: string[] = [];
	const seen = new Set<string>();
	for (const token of role.split(",")) {
		if (token.length === 0 || token.length > MAX_ROLE_TOKEN || EDGE_WHITESPACE.test(token)) return;
		if (seen.has(token)) continue;
		seen.add(token);
		tokens.push(token);
	}
	if (tokens.length > MAX_ROLE_TOKENS) return;
	return Object.freeze(tokens);
}

/** Better Auth role token to one Rolebook role, or a non-empty list of them. */
export type BetterAuthRoleMap<TRole extends string = string> = Readonly<
	Record<string, TRole | readonly TRole[]>
>;

/** The request-invariant part of a binding: validated once. */
interface BindingConfig<TRole extends string> {
	readonly roleMap: ReadonlyMap<string, readonly TRole[]>;
	readonly subjectType: string;
	readonly workspaceResourceType: string;
	readonly appliesTo: "self" | "descendants";
	readonly unknownRole: "ignore" | "reject";
}

interface ConfigInput<TRole extends string> {
	readonly roleMap: BetterAuthRoleMap<TRole>;
	readonly subjectType?: string | undefined;
	readonly workspaceResourceType?: string | undefined;
	readonly appliesTo?: "self" | "descendants" | undefined;
	readonly unknownRole?: "ignore" | "reject" | undefined;
}

/** A role-map key: a token Better Auth could store (see `parseBetterAuthMemberRoles`). */
function roleToken(key: string): boolean {
	return (
		key.length >= 1 &&
		key.length <= MAX_ROLE_TOKEN &&
		!key.includes(",") &&
		!CONTROL.test(key) &&
		!LONE_SURROGATE.test(key) &&
		!EDGE_WHITESPACE.test(key)
	);
}

/**
 * Snapshot `roleMap` from its own enumerable data properties only: no getters run, no inherited
 * or symbol keys, and no `__proto__`, `prototype` or `constructor` key, mapped or mapping.
 */
function captureRoleMap<TRole extends string>(
	roleMap: unknown,
): ReadonlyMap<string, readonly TRole[]> {
	if (!isPlainObject(roleMap)) invalid("roleMap must be a plain object");
	const keys = Reflect.ownKeys(roleMap);
	if (keys.length > MAX_ROLE_MAP_KEYS) invalid(`roleMap has more than ${MAX_ROLE_MAP_KEYS} keys`);
	const captured = new Map<string, readonly TRole[]>();
	for (const key of keys) {
		if (typeof key !== "string") invalid("roleMap keys must be strings");
		if (RESERVED.has(key)) invalid(`roleMap may not have a "${key}" key`);
		if (!roleToken(key)) invalid(`roleMap key "${key}" is not a Better Auth role token`);
		const descriptor = Object.getOwnPropertyDescriptor(roleMap, key) as PropertyDescriptor;
		if (!("value" in descriptor) || descriptor.enumerable !== true)
			invalid(`roleMap.${key} must be an enumerable data property`);
		const value: unknown = descriptor.value;
		let roles: unknown[];
		if (Array.isArray(value)) {
			roles = [...elements(value, `roleMap.${key}`)];
			if (roles.length === 0 || roles.length > MAX_MAPPED_ROLES)
				invalid(`roleMap.${key} must list 1 to ${MAX_MAPPED_ROLES} roles`);
		} else roles = [value];
		const distinct: TRole[] = [];
		for (const role of roles) {
			if (!policyName(role)) invalid(`roleMap.${key} must name Rolebook roles`);
			if (!distinct.includes(role as TRole)) distinct.push(role as TRole);
		}
		captured.set(key, Object.freeze(distinct));
	}
	return captured;
}

function captureConfig<TRole extends string>(options: ConfigInput<TRole>): BindingConfig<TRole> {
	if (!isObject(options)) invalid("options are required");
	// Defaults apply only to an absent option: an explicit `null` is refused, never defaulted.
	const subjectType = options.subjectType === undefined ? "user" : options.subjectType;
	if (!policyName(subjectType)) invalid("subjectType must be a Rolebook policy name");
	const workspaceResourceType =
		options.workspaceResourceType === undefined ? "workspace" : options.workspaceResourceType;
	if (!policyName(workspaceResourceType))
		invalid("workspaceResourceType must be a Rolebook policy name");
	const appliesTo = options.appliesTo === undefined ? "descendants" : options.appliesTo;
	if (appliesTo !== "self" && appliesTo !== "descendants")
		invalid('appliesTo must be "self" or "descendants"');
	const unknownRole = options.unknownRole === undefined ? "ignore" : options.unknownRole;
	if (unknownRole !== "ignore" && unknownRole !== "reject")
		invalid('unknownRole must be "ignore" or "reject"');
	return Object.freeze({
		roleMap: captureRoleMap<TRole>(options.roleMap),
		subjectType,
		workspaceResourceType,
		appliesTo,
		unknownRole,
	});
}

/** The Rolebook roles of a member's tokens, deduplicated, or `undefined` when one is refused. */
function mapRoles<TRole extends string>(
	config: BindingConfig<TRole>,
	tokens: readonly string[],
): readonly TRole[] | undefined {
	const mapped: TRole[] = [];
	for (const token of tokens) {
		const roles = config.roleMap.get(token);
		if (roles === undefined) {
			if (config.unknownRole === "reject") return;
			continue;
		}
		for (const role of roles) if (!mapped.includes(role)) mapped.push(role);
	}
	return mapped;
}

/** What a binding may add to the mapped workspace roles. */
export interface BetterAuthBindingExtras<TRole extends string = string> {
	readonly subjectAttributes?: Readonly<Record<string, unknown>> | undefined;
	readonly principals?: readonly ResourceRef[] | undefined;
	readonly extraAssignments?: readonly RoleAssignment<TRole>[] | undefined;
	readonly context?: Readonly<Record<string, unknown>> | undefined;
}

/** A copy of a caller array, bounded, or `undefined` when it is not a dense array within bounds. */
function boundedCopy<T>(value: unknown, maximum: number): T[] | undefined {
	if (!Array.isArray(value) || value.length > maximum) return;
	try {
		return elements(value, "array") as T[];
	} catch {
		return;
	}
}

/** The frozen `BindInput` of a verified identity and its mapped roles. */
function assemble<TRole extends string>(
	config: BindingConfig<TRole>,
	userId: string,
	organizationId: string,
	roles: readonly TRole[],
	extras: BetterAuthBindingExtras<TRole> | undefined,
): BindInput<TRole> | undefined {
	const subject = Object.freeze({ type: config.subjectType, id: userId });
	const scope = Object.freeze({
		resource: Object.freeze({ type: config.workspaceResourceType, id: organizationId }),
		appliesTo: config.appliesTo,
	});
	const assignments: RoleAssignment<TRole>[] = roles.map((role) =>
		Object.freeze({ subject, role, scope }),
	);
	if (extras !== undefined && !isObject(extras)) return;
	const extraAssignments = extras?.extraAssignments;
	if (extraAssignments !== undefined) {
		const copy = boundedCopy<RoleAssignment<TRole>>(extraAssignments, MAX_ASSIGNMENTS);
		if (copy === undefined) return;
		assignments.push(...copy);
	}
	if (assignments.length > MAX_ASSIGNMENTS) return;
	let principals: ResourceRef[] | undefined;
	if (extras?.principals !== undefined) {
		principals = boundedCopy<ResourceRef>(extras.principals, MAX_PRINCIPALS);
		if (principals === undefined) return;
	}
	const attributes = extras?.subjectAttributes;
	const context = extras?.context;
	return Object.freeze({
		subject: Object.freeze(
			attributes === undefined
				? { type: config.subjectType, id: userId }
				: { type: config.subjectType, id: userId, attributes },
		),
		assignments: Object.freeze(assignments),
		...(principals === undefined ? {} : { principals: Object.freeze(principals) }),
		...(context === undefined ? {} : { context }),
	});
}

export interface BuildBetterAuthBindInputOptions<
	TRole extends string = string,
> extends BetterAuthBindingExtras<TRole> {
	/** The authoritative session's user and active organization. */
	readonly session: {
		readonly userId: string;
		readonly activeOrganizationId: string;
	};
	/** The member row of that user in that organization. */
	readonly member: {
		readonly userId: string;
		readonly organizationId: string;
		readonly role: string;
	};
	/** Explicit allowlist mapping a Better Auth role token to a Rolebook role or non-empty role list. */
	readonly roleMap: BetterAuthRoleMap<TRole>;
	/** Default `"user"`. A Rolebook policy name. */
	readonly subjectType?: string | undefined;
	/** Default `"workspace"`. A Rolebook policy name: the policy's organization resource type. */
	readonly workspaceResourceType?: string | undefined;
	/** Default `"descendants"`. */
	readonly appliesTo?: "self" | "descendants" | undefined;
	/**
	 * A well-formed role token missing from `roleMap`: `"ignore"` (the default) leaves it out, so a
	 * member with no mapped role binds with no workspace assignment (Core denies); `"reject"`
	 * refuses the whole binding.
	 */
	readonly unknownRole?: "ignore" | "reject" | undefined;
}

/**
 * Build the Core `BindInput` for a Better Auth member: subject `{ type: subjectType, id: userId }`
 * and, for each distinct Rolebook role mapped from the member's role tokens, an assignment scoped
 * to `{ type: workspaceResourceType, id: organizationId }`, then `extraAssignments`. Returns
 * `undefined` when the session and member disagree on the user or organization, an identifier or
 * the role column is malformed, a token is unmapped under `unknownRole: "reject"`, or the result
 * exceeds Core's bounds (256 assignments, 64 principals). An invalid `roleMap`, `subjectType`,
 * `workspaceResourceType`, `appliesTo` or `unknownRole` throws `INVALID_OPTIONS`.
 */
export function buildBetterAuthBindInput<TRole extends string>(
	options: BuildBetterAuthBindInputOptions<TRole>,
): BindInput<TRole> | undefined {
	const config = captureConfig(options);
	const session = options.session;
	const member = options.member;
	if (!isObject(session) || !isObject(member)) return;
	const userId = session.userId;
	const organizationId = session.activeOrganizationId;
	if (!opaqueId(userId) || !opaqueId(organizationId)) return;
	if (member.userId !== userId || member.organizationId !== organizationId) return;
	const tokens = parseBetterAuthMemberRoles(member.role);
	if (tokens === undefined) return;
	const roles = mapRoles(config, tokens);
	if (roles === undefined) return;
	return assemble(config, userId, organizationId, roles, options);
}

/** The structural Better Auth plugin entry the provenance check reads. */
export interface BetterAuthCoreAuthPluginLike {
	readonly id?: string | undefined;
	readonly endpoints?: Readonly<Record<string, unknown>> | undefined;
	readonly hooks?:
		| {
				readonly before?: readonly unknown[] | undefined;
				readonly after?: readonly unknown[] | undefined;
		  }
		| undefined;
}

/** The structural Better Auth options the provenance check reads. */
export interface BetterAuthCoreAuthOptionsLike {
	readonly database?: unknown;
	readonly secondaryStorage?: unknown;
	readonly hooks?: { readonly before?: unknown; readonly after?: unknown } | undefined;
	readonly plugins?: readonly BetterAuthCoreAuthPluginLike[] | undefined;
}

/** The parts of a Better Auth instance (`betterAuth(...)`) the binding reads. */
export interface BetterAuthCoreAuthLike {
	readonly options?: BetterAuthCoreAuthOptionsLike | undefined;
	readonly $context?:
		| PromiseLike<{ readonly options?: BetterAuthCoreAuthOptionsLike | undefined }>
		| undefined;
	readonly api: {
		readonly getSession?:
			| ((input: {
					readonly headers: Headers;
					readonly query?: { readonly disableCookieCache?: boolean };
			  }) => Promise<unknown>)
			| undefined;
		readonly getActiveMember?:
			| ((input: { readonly headers: Headers }) => Promise<unknown>)
			| undefined;
	};
}

/** What a trusted `resolveSession` returns for an authenticated request. */
export interface BetterAuthCoreSession {
	readonly userId: string;
	readonly activeOrganizationId: string | null | undefined;
}

/** What a trusted `getMember` returns: the member row, or nothing for a non-member. */
export interface BetterAuthCoreMember {
	readonly userId: string;
	readonly organizationId: string;
	readonly role: string;
}

export interface CreateBetterAuthCoreBindingOptions<TRole extends string = string> {
	/**
	 * The Better Auth instance. Required unless both `resolveSession` and `getMember` are supplied.
	 * Its default session and member reads are used only when nothing else in its configuration
	 * (another plugin's `getSession` or `getActiveMember`, `customSession`, a request hook, a
	 * plugin's auth-completion hook, or a stateless cookie-only session) could choose the session or
	 * the member.
	 */
	readonly auth?: BetterAuthCoreAuthLike | undefined;
	readonly roleMap: BetterAuthRoleMap<TRole>;
	readonly subjectType?: string | undefined;
	readonly workspaceResourceType?: string | undefined;
	readonly appliesTo?: "self" | "descendants" | undefined;
	readonly unknownRole?: "ignore" | "reject" | undefined;
	/**
	 * A trusted, authoritative session read. Required when the instance overrides `getSession`
	 * (`customSession` included), runs request hooks or a plugin's auth-completion hook (then
	 * `getMember` is required too), or keeps sessions only in the cookie.
	 */
	readonly resolveSession?:
		| ((headers: Headers) => Promise<BetterAuthCoreSession | null | undefined>)
		| undefined;
	/**
	 * A trusted, authoritative member lookup by organization and user. Without it the binding calls
	 * `auth.api.getActiveMember({ headers })`, whose own session read swallows session-store
	 * errors into a 401 and honours the cookie cache; pass `getMember` for strict store reads.
	 */
	readonly getMember?:
		| ((input: {
				readonly organizationId: string;
				readonly userId: string;
				readonly headers: Headers;
		  }) => Promise<BetterAuthCoreMember | null | undefined>)
		| undefined;
	/**
	 * Tenant-scoped additions for the verified member: application assignments, flat group
	 * principals, subject attributes, context. Called only after the session and member are
	 * verified; the caller is responsible for their authoritative provenance.
	 */
	readonly loadExtras?:
		| ((input: {
				readonly organizationId: string;
				readonly userId: string;
				readonly memberRoles: readonly string[];
				readonly headers: Headers;
		  }) => Promise<BetterAuthBindingExtras<TRole> | undefined>)
		| undefined;
}

/** What a binding reads its headers from: `Headers`, a `Request`, or a Hono `Context`. */
export type BetterAuthBindingSource =
	| Headers
	| Request
	| { readonly req: { readonly raw: Request } };

/** The headers of a binding source, or `undefined` when it has none. */
function headersOf(source: unknown): Headers | undefined {
	if (source instanceof Headers) return source;
	if (source instanceof Request) return source.headers;
	if (!isObject(source)) return;
	try {
		// Hono's `Context.req` is a getter: read it once, inside the boundary.
		const raw = (source as { readonly req?: { readonly raw?: unknown } }).req?.raw;
		return raw instanceof Request ? raw.headers : undefined;
	} catch {
		return;
	}
}

interface TrustFlags {
	readonly useDefaultSession: boolean;
	readonly useDefaultMember: boolean;
}

interface PluginView {
	readonly id: unknown;
	readonly endpoints: readonly (readonly [string, unknown])[];
	readonly hooks: unknown;
	/** Whether the plugin registers an auth-completion hook, whatever it registered. */
	readonly completion: boolean;
}

/**
 * The key a Better Auth plugin registers an auth-completion hook under, outside `hooks`. A release
 * that dispatches it runs the hook after every ordinary after-hook, with the same power to replace
 * an endpoint's answer.
 */
const AUTH_COMPLETION = Symbol.for("better-auth.internal.auth-completion");

/**
 * Whether a plugin registers an auth-completion hook. Presence alone counts, enumerable or not and
 * whatever the value is, on every Better Auth release: judging the value would have to repeat how a
 * release validates it. An accessor or an inherited registration is refused as in `own`.
 */
function registersCompletion(plugin: object, where: string): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(plugin, AUTH_COMPLETION);
	if (descriptor === undefined) {
		if (AUTH_COMPLETION in plugin)
			invalid(`${where} auth-completion hook must be an own data property`);
		return false;
	}
	if (!("value" in descriptor)) invalid(`${where} auth-completion hook must be a data property`);
	return true;
}

/** Endpoint names the provenance check must see even when they are non-enumerable own keys. */
const RESERVED_ENDPOINTS = ["getSession", "getActiveMember"] as const;

function pluginView(plugin: unknown, where: string): PluginView {
	// A plain object only: a class instance or a function could serve `endpoints` or `hooks` from
	// its prototype, out of sight of an own-property check.
	if (!isPlainObject(plugin)) invalid(`${where} must be a plain plugin object`);
	const endpoints: [string, unknown][] = [];
	const raw = own(plugin, "endpoints", where);
	// A function-valued `endpoints` is inspected too: Better Auth spreads its own keys.
	if (isObject(raw)) {
		const keys = Object.keys(raw);
		for (const name of RESERVED_ENDPOINTS)
			if (Object.hasOwn(raw, name) && !keys.includes(name)) keys.push(name);
		for (const key of keys) {
			const endpoint = own(raw, key, `${where}.endpoints`);
			endpoints.push([key, isObject(endpoint) ? own(endpoint, "path", key) : undefined]);
		}
	}
	return {
		id: own(plugin, "id", where),
		endpoints,
		hooks: own(plugin, "hooks", where),
		completion: registersCompletion(plugin, where),
	};
}

function nonEmptyHookList(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	return !Array.isArray(value) || value.length > 0;
}

/** How an error names a plugin: by its `id`, or by its position when that is not a string. */
function pluginLabel(plugin: PluginView, index: number): string {
	return typeof plugin.id === "string"
		? `plugin ${JSON.stringify(plugin.id)}`
		: `options.plugins[${index}]`;
}

/**
 * Every request hook (the instance's own, a plugin's, or a plugin's auth-completion hook) that can
 * rewrite an endpoint's answer, named for the refusal. A plugin's `id`, version or hook shape never exempts it: any plugin can claim them.
 */
function authHookSources(hooks: unknown, plugins: readonly PluginView[]): readonly string[] {
	const sources: string[] = [];
	if (hooks !== undefined && hooks !== null) {
		if (!isPlainObject(hooks)) sources.push("options.hooks");
		else
			for (const phase of ["before", "after"])
				if (own(hooks, phase, "options.hooks")) sources.push(`options.hooks.${phase}`);
	}
	plugins.forEach((plugin, index) => {
		const pluginHooks = plugin.hooks;
		const label = pluginLabel(plugin, index);
		if (pluginHooks !== undefined && pluginHooks !== null) {
			if (!isPlainObject(pluginHooks)) sources.push(`${label} hooks`);
			else
				for (const phase of ["before", "after"])
					if (nonEmptyHookList(own(pluginHooks, phase, "plugin.hooks")))
						sources.push(`${label} hooks.${phase}`);
		}
		if (plugin.completion) sources.push(`${label} auth-completion hook`);
	});
	return sources;
}

function defines(plugin: PluginView, key: string, path: string): boolean {
	return plugin.endpoints.some(([name, endpointPath]) => name === key || endpointPath === path);
}

/** One reason a default read is not trusted, and what an application can do about it. */
interface CustomSessionCause {
	readonly text: string;
	/** The default reads it can answer, each of which then needs its trusted option. */
	readonly reads: readonly ("resolveSession" | "getMember")[];
	/** The hooks or the one plugin a separate instance would leave out. */
	readonly without?: "hooks" | PluginView;
}

/** Every reason the default reads in use are not trusted, in a stable order. */
function customSessionCauses(
	plugins: readonly PluginView[],
	hookSources: readonly string[],
	flags: TrustFlags,
): readonly CustomSessionCause[] {
	const causes: CustomSessionCause[] = [];
	// A hook can rewrite both default reads, so one trusted read is not enough.
	if (hookSources.length > 0)
		causes.push({
			text: `request hooks can rewrite getSession and getActiveMember: ${hookSources.join(", ")}`,
			reads: ["resolveSession", "getMember"],
			without: "hooks",
		});
	if (flags.useDefaultSession)
		plugins.forEach((plugin, index) => {
			if (plugin.id === "custom-session" || defines(plugin, "getSession", GET_SESSION_PATH))
				causes.push({
					text: `${pluginLabel(plugin, index)} replaces getSession`,
					reads: ["resolveSession"],
					without: plugin,
				});
		});
	if (flags.useDefaultMember) {
		if (plugins.filter((plugin) => plugin.id === "organization").length > 1)
			causes.push({ text: 'more than one "organization" plugin', reads: ["getMember"] });
		plugins.forEach((plugin, index) => {
			// The organization plugin's own endpoint is the genuine one.
			if (
				plugin.id !== "organization" &&
				defines(plugin, "getActiveMember", GET_ACTIVE_MEMBER_PATH)
			)
				causes.push({
					text: `${pluginLabel(plugin, index)} replaces getActiveMember`,
					reads: ["getMember"],
					without: plugin,
				});
		});
	}
	return causes;
}

/** Refuse all causes in one error that asks for every trusted read they need together. */
function refuseCustomSession(causes: readonly CustomSessionCause[]): void {
	if (causes.length === 0) return;
	const reads = new Set(causes.flatMap((cause) => cause.reads));
	const trusted =
		reads.size > 1
			? "both a trusted resolveSession and a trusted getMember"
			: `a trusted ${[...reads][0]}`;
	const without = new Set(causes.flatMap((cause) => cause.without ?? []));
	const omitted: string[] = [];
	if (without.delete("hooks")) omitted.push("these hooks");
	if (without.size > 0) omitted.push(without.size > 1 ? "these plugins" : "this plugin");
	// A duplicate organization plugin alone has only the trusted read as its remedy.
	if (omitted.length > 0 && causes.some((cause) => cause.without === undefined))
		omitted.push("the duplicate organization plugin");
	const separate =
		omitted.length > 0 ? `, or bind a server auth instance without ${omitted.join(" and ")}` : "";
	throw new BetterAuthCoreConfigurationError(
		"CUSTOM_SESSION_UNSUPPORTED",
		`${causes.map((cause) => cause.text).join("; ")}; pass ${trusted}${separate}`,
	);
}

/**
 * Refuse any Better Auth configuration in which something other than Better Auth's own session
 * read (`getSession`) or the organization plugin's own member read (`getActiveMember`) could
 * answer them. Run on the static options at construction and again on the effective options a
 * plugin's `init()` may have extended.
 */
function assertTrustedAuthOptions(authOptions: unknown, flags: TrustFlags): void {
	if (!isPlainObject(authOptions)) invalid("auth.options must be a plain object");
	const rawPlugins = own(authOptions, "plugins", "options");
	if (rawPlugins !== undefined && !Array.isArray(rawPlugins))
		invalid("auth.options.plugins must be an array");
	const plugins = (rawPlugins === undefined ? [] : elements(rawPlugins, "options.plugins")).map(
		(plugin, index) => pluginView(plugin, `options.plugins[${index}]`),
	);
	const hookSources = authHookSources(own(authOptions, "hooks", "options"), plugins);
	// What the default reads need to exist at all comes first; then everything that could replace them.
	if (
		flags.useDefaultSession &&
		!(own(authOptions, "database", "options") || own(authOptions, "secondaryStorage", "options"))
	)
		throw new BetterAuthCoreConfigurationError(
			"STATELESS_SESSIONS_UNSUPPORTED",
			"sessions must be stored server-side (a database or secondary storage) so revocation is authoritative",
		);
	if (flags.useDefaultMember) {
		const organizations = plugins.filter((plugin) => plugin.id === "organization");
		if (organizations.length === 0)
			throw new BetterAuthCoreConfigurationError(
				"ORGANIZATION_PLUGIN_REQUIRED",
				"the Better Auth organization plugin supplies the member",
			);
		// Several organization plugins are refused below, whatever each of them serves.
		if (
			organizations.length === 1 &&
			!organizations[0]?.endpoints.some(
				([name, path]) => name === "getActiveMember" && path === GET_ACTIVE_MEMBER_PATH,
			)
		)
			throw new BetterAuthCoreConfigurationError(
				"ORGANIZATION_PLUGIN_REQUIRED",
				"the organization plugin does not serve getActiveMember",
			);
	}
	refuseCustomSession(customSessionCauses(plugins, hookSources, flags));
}

/** A Better Call `APIError` that means "no member for this session", not a fault. */
function noMember(error: unknown): boolean {
	if (!isObject(error) || (error as { readonly name?: unknown }).name !== "APIError") return false;
	const status = (error as { readonly statusCode?: unknown }).statusCode;
	if (status === 401 || status === 403 || status === 404) return true;
	if (status !== 400) return false;
	const body = (error as { readonly body?: unknown }).body;
	const code = isObject(body) ? (body as { readonly code?: unknown }).code : undefined;
	return code === undefined || code === "NO_ACTIVE_ORGANIZATION" || code === "MEMBER_NOT_FOUND";
}

function field(value: unknown, key: string): unknown {
	return isObject(value) ? (value as Readonly<Record<string, unknown>>)[key] : undefined;
}

/**
 * A `getBinding` for Core middleware (Hono, Express, Fastify) or `createAuthorizer().bind()`. A Hono
 * `Context` can be passed directly as the source; an Express or Fastify `getBinding` callback
 * converts `request.headers` to Web `Headers` first. For each request: read the headers, resolve the authoritative session (cookie cache bypassed), load
 * the active organization's member row, check both name the same user and organization, map the
 * member's roles, then add `loadExtras`. Anything missing or inconsistent is `undefined`.
 *
 * The configuration is verified twice before Better Auth's own reads are trusted: synchronously at
 * construction against `auth.options`, and once more, before the first request, against the
 * effective options of `await auth.$context`, which plugin `init()` may have extended with hooks
 * or plugins. A plugin that registers an auth-completion hook counts as one with request hooks. A
 * refused configuration throws `BetterAuthCoreConfigurationError`; the second check is retried on
 * the next request until it passes.
 */
export function createBetterAuthCoreBinding<TRole extends string>(
	options: CreateBetterAuthCoreBindingOptions<TRole>,
): (source: BetterAuthBindingSource) => Promise<BindInput<TRole> | undefined> {
	const config = captureConfig(options);
	const { resolveSession, getMember, loadExtras } = options;
	if (resolveSession !== undefined && typeof resolveSession !== "function")
		invalid("resolveSession must be a function");
	if (getMember !== undefined && typeof getMember !== "function")
		invalid("getMember must be a function");
	if (loadExtras !== undefined && typeof loadExtras !== "function")
		invalid("loadExtras must be a function");
	const flags: TrustFlags = {
		useDefaultSession: resolveSession === undefined,
		useDefaultMember: getMember === undefined,
	};
	let readSession: BetterAuthCoreAuthLike["api"]["getSession"];
	let readMember: BetterAuthCoreAuthLike["api"]["getActiveMember"];
	let verify: (() => Promise<void>) | undefined;
	if (flags.useDefaultSession || flags.useDefaultMember) {
		const auth = options.auth;
		if (!isObject(auth)) invalid("auth is required unless resolveSession and getMember are given");
		const api = auth.api;
		if (!isObject(api)) invalid("auth.api is required");
		if (flags.useDefaultSession) {
			readSession = api.getSession;
			if (typeof readSession !== "function") invalid("auth.api.getSession is required");
		}
		if (flags.useDefaultMember) {
			readMember = api.getActiveMember;
			if (typeof readMember !== "function")
				throw new BetterAuthCoreConfigurationError(
					"ORGANIZATION_PLUGIN_REQUIRED",
					"auth.api.getActiveMember is missing: the organization plugin supplies the member",
				);
		}
		const context = auth.$context;
		if (!isObject(context) || typeof (context as PromiseLike<unknown>).then !== "function")
			invalid("auth.$context must be the Better Auth instance's context promise");
		assertTrustedAuthOptions(auth.options, flags);
		verify = effectiveOptionsCheck(context, flags);
	}
	return async (source) => {
		const headers = headersOf(source);
		if (headers === undefined) return;
		if (verify !== undefined) await verify();
		// 1. The authoritative session's user and active organization.
		let userId: unknown;
		let organizationId: unknown;
		if (resolveSession !== undefined) {
			const session = await resolveSession(headers);
			if (session == null) return;
			userId = field(session, "userId");
			organizationId = field(session, "activeOrganizationId");
		} else {
			const result = await (readSession as NonNullable<typeof readSession>)({
				headers,
				query: { disableCookieCache: true },
			});
			const session = field(result, "session");
			userId = field(field(result, "user"), "id");
			if (!isObject(session)) return;
			const sessionUserId = field(session, "userId");
			if (sessionUserId !== undefined && sessionUserId !== userId) return;
			organizationId = field(session, "activeOrganizationId");
		}
		if (!opaqueId(userId) || !opaqueId(organizationId)) return;
		// 2. The member row of that user in that organization.
		let member: unknown;
		if (getMember !== undefined) member = await getMember({ organizationId, userId, headers });
		else {
			try {
				member = await (readMember as NonNullable<typeof readMember>)({ headers });
			} catch (error) {
				if (noMember(error)) return;
				throw error;
			}
		}
		if (member == null) return;
		if (field(member, "userId") !== userId || field(member, "organizationId") !== organizationId)
			return;
		// 3. The verified identity and its roles, fixed before any extras are loaded.
		const memberRoles = parseBetterAuthMemberRoles(field(member, "role"));
		if (memberRoles === undefined) return;
		const roles = mapRoles(config, memberRoles);
		if (roles === undefined) return;
		const extras =
			loadExtras === undefined
				? undefined
				: await loadExtras({ organizationId, userId, memberRoles, headers });
		return assemble(config, userId, organizationId, roles, extras);
	};
}

/**
 * The second, effective-options check: once `auth.$context` resolves, its `options` are what
 * Better Auth's endpoints and hooks actually run with. Shared by concurrent first requests and
 * remembered only once it passes.
 */
function effectiveOptionsCheck(
	context: PromiseLike<unknown>,
	flags: TrustFlags,
): () => Promise<void> {
	let verified = false;
	let pending: Promise<void> | undefined;
	return () => {
		if (verified) return Promise.resolve();
		pending ??= (async () => {
			try {
				const ctx = await context;
				if (!isPlainObject(ctx)) invalid("auth.$context must resolve to the auth context");
				assertTrustedAuthOptions(own(ctx, "options", "context"), flags);
				verified = true;
			} finally {
				pending = undefined;
			}
		})();
		return pending;
	};
}
