import type { SharingOperation } from "@rolebook/http";
import {
	createResponseHeaders,
	csrfAllowed,
	errorResponse,
	isJsonContentType,
} from "@rolebook/server/core";
import type { TenantContext } from "@rolebook/sharing";
import type { BetterAuthPlugin } from "better-auth";
import {
	createAuthEndpoint,
	createAuthMiddleware,
	getAuthoritativeSessionFromCtx,
	isAPIError,
	isStateful,
} from "better-auth/api";
import { RolebookConfigurationError } from "./errors.js";
import {
	type AnyBetterAuthSharingKit,
	type BetterAuthDelegatedOperation,
	type BoundBetterAuthSharingKit,
	type MembershipTableBetterAuthSharingKit,
	type OrganizationBetterAuthSharingKit,
	type SingleTenancyBetterAuthSharingKit,
	isKit,
	kitClosed,
	kitLifecycle,
	kitBetterAuthTables,
	kitOrmBinding,
} from "./factory.js";
import {
	MEMBER_REMOVAL_PATHS,
	memberRemovalEndpoints,
	routedPath,
	memberRemovalOrganizationProblem,
	removeMemberAccess,
	removedMember,
} from "./member-removal.js";
import {
	DRIZZLE_LABELS,
	type OrmBindingInternals,
	type OrmModelMapping,
	ormBindingDatabaseKind,
	PRISMA_LABELS,
} from "./orm-binding.js";
import {
	bindOrganizationPlugin,
	bindPlugin,
	boundClosed,
	boundInit,
	boundModeOf,
	boundOperation,
	boundScope,
	boundSession,
	checkModelCollisions,
	createBinding,
	isKitClosedError,
	jsonResponse,
	type KitModeOf,
	type ModeCarrier,
	type Mode,
	type ResolvedAuthTables,
	refuseBoundOnlyKeys,
	report,
	sealOrganizationSession,
	type ServerBinding,
	type TenancyPluginOptions,
	trustedOrigins,
} from "./tenancy-server.js";

/** The request header a client may send to refuse a request made for another actor. */
export const EXPECTED_ACTOR_HEADER = "x-rolebook-actor";
/** The request header a client may send to refuse a request made for another organization. */
export const EXPECTED_TENANT_HEADER = "x-rolebook-tenant";
/** The `ResourceRef.type` of a Better Auth user as a Rolebook actor. */
export const BETTER_AUTH_SUBJECT_TYPE = "user";

const PLUGIN_ID = "rolebook";
const SCOPE_LABEL = /^[\s\S]{1,128}$/;

type EndpointContext = Parameters<typeof getAuthoritativeSessionFromCtx>[0];

type OperationKey =
	| "rolebookAuthorize"
	| "rolebookPermissions"
	| "rolebookDescribeInheritedAccess"
	| "rolebookDescribeAccess"
	| "rolebookDescribeAccessDetails"
	| "rolebookListAccessible"
	| "rolebookAuditHistory"
	| "rolebookExecute"
	| "rolebookExecuteIfUnchanged"
	| "rolebookExplain";

const OPERATION_KEYS: Readonly<
	Record<Exclude<SharingOperation, `sharing.delegated.${string}`>, OperationKey>
> = Object.freeze({
	"sharing.authorize": "rolebookAuthorize",
	"sharing.permissions": "rolebookPermissions",
	"sharing.describeInheritedAccess": "rolebookDescribeInheritedAccess",
	"sharing.describeAccess": "rolebookDescribeAccess",
	"sharing.describeAccessDetails": "rolebookDescribeAccessDetails",
	"sharing.listAccessible": "rolebookListAccessible",
	"sharing.auditHistory": "rolebookAuditHistory",
	"sharing.execute": "rolebookExecute",
	"sharing.executeIfUnchanged": "rolebookExecuteIfUnchanged",
	"sharing.explain": "rolebookExplain",
});

/**
 * The endpoint key of each delegated operation. Registered, all seven, only for a kit with the
 * `delegated` option: one the kit's `delegated.operations` leaves out (always `resolveOutcome`)
 * answers `404 UNKNOWN_OPERATION` from the core after admission. Without that option no
 * `sharing.delegated.*` path exists, and Better Auth answers it 404 as before.
 */
const DELEGATED_KEYS: Readonly<Record<BetterAuthDelegatedOperation | "resolveOutcome", string>> =
	Object.freeze({
		check: "rolebookDelegatedCheck",
		issueRoot: "rolebookDelegatedIssueRoot",
		issueChild: "rolebookDelegatedIssueChild",
		narrow: "rolebookDelegatedNarrow",
		revoke: "rolebookDelegatedRevoke",
		listGrants: "rolebookDelegatedListGrants",
		resolveOutcome: "rolebookDelegatedResolveOutcome",
	});

/**
 * The authenticated actor and organization of one request, read from Better Auth's authoritative
 * session (the session store, not the cookie cache, whenever a store exists). Nothing from the
 * request body, a client-side scope or a custom session projection is consulted.
 */
async function sessionContext(
	ctx: EndpointContext,
): Promise<{ readonly actor: string; readonly tenant: string | undefined } | undefined> {
	const result = (await getAuthoritativeSessionFromCtx(ctx)) as
		| {
				readonly session?: {
					readonly userId?: unknown;
					readonly activeOrganizationId?: unknown;
				} | null;
				readonly user?: { readonly id?: unknown } | null;
		  }
		| null
		| undefined;
	const userId = result?.user?.id;
	if (result?.session == null || typeof userId !== "string" || !SCOPE_LABEL.test(userId))
		return undefined;
	// The user may come from a join (Better Auth's `advanced.database.joins`): it must be the very
	// user the session row names, or the request is unauthenticated.
	if (result.session.userId !== userId) return undefined;
	const active = result.session.activeOrganizationId;
	return {
		actor: userId,
		tenant: typeof active === "string" && SCOPE_LABEL.test(active) ? active : undefined,
	};
}

/**
 * One Sharing operation, admitted here and answered by the shared core. Admission order: request
 * present, Rolebook CSRF, JSON content type, authoritative session with an active organization,
 * expected-scope refusal, readiness. Only then does `core.run` decode, dispatch and map errors.
 * A session lookup that throws is reported through the kit's internal-error hook and answered
 * `500 INTERNAL`, before readiness or the core are consulted.
 */
function operationEndpoint(
	kit: AnyBetterAuthSharingKit,
	operation: SharingOperation,
	readiness: () => Promise<boolean>,
	binding?: ServerBinding,
) {
	return createAuthEndpoint(
		`/rolebook/v1/${operation}`,
		{ method: "POST", disableBody: true, metadata: { isAction: false } },
		async (ctx): Promise<Response> => {
			// A single or membership-table kit: the bound pipeline (`tenancy-server.ts`).
			if (binding !== undefined) return boundOperation(binding, operation as never, ctx);
			const headers = createResponseHeaders();
			const request = ctx.request;
			if (!(request instanceof Request))
				return errorResponse(400, "INVALID_REQUEST", "An HTTP request is required", headers);
			if (!csrfAllowed(request, trustedOrigins(ctx)))
				return errorResponse(403, "CSRF", "Cross-site request refused", headers);
			if (!isJsonContentType(request.headers.get("content-type")))
				return errorResponse(
					415,
					"UNSUPPORTED_MEDIA_TYPE",
					"Content-Type must be application/json",
					headers,
				);
			let session: Awaited<ReturnType<typeof sessionContext>>;
			try {
				session = await sessionContext(ctx);
			} catch (error) {
				// A failing session store is an internal error, as on `/rolebook/scope` and the
				// ordinary handler: reported once, answered generically, never as unauthenticated.
				report(kit, error, request);
				return errorResponse(500, "INTERNAL", "Internal error", headers);
			}
			if (session === undefined || session.tenant === undefined)
				return errorResponse(401, "UNAUTHENTICATED", "No authenticated tenant context", headers);
			const expectedActor = request.headers.get(EXPECTED_ACTOR_HEADER);
			const expectedTenant = request.headers.get(EXPECTED_TENANT_HEADER);
			if (
				(expectedActor !== null && expectedActor !== session.actor) ||
				(expectedTenant !== null && expectedTenant !== session.tenant)
			)
				return errorResponse(401, "UNAUTHENTICATED", "Session scope changed", headers);
			let ready: boolean;
			try {
				ready = await readiness();
			} catch (error) {
				report(kit, error, request);
				ready = false;
			}
			// The kit may close while the probe is awaited: check again before touching the core.
			if (!ready || kitClosed(kit)) return unavailable(kit, request, headers);
			let core: AnyBetterAuthSharingKit["core"];
			try {
				core = kit.core;
			} catch (error) {
				// A close between that check and this read: the same refusal. Anything else propagates.
				if (isKitClosedError(error)) return unavailable(kit, request, headers);
				throw error;
			}
			const context: TenantContext = Object.freeze({
				tenantId: session.tenant,
				actor: Object.freeze({ type: BETTER_AUTH_SUBJECT_TYPE, id: session.actor }),
			});
			return core.run({ operation, request, context, headers });
		},
	);
}

/** The exact schema-unavailable refusal, reported through the kit's internal-error hook. */
function unavailable(kit: AnyBetterAuthSharingKit, request: Request, headers: Headers): Response {
	report(kit, unavailableReason(kit), request);
	return errorResponse(503, "SHARING_SCHEMA_UNAVAILABLE", "Sharing schema unavailable", headers);
}

/** What the internal-error hook receives when admission refuses a kit that is not ready. */
function unavailableReason(kit: AnyBetterAuthSharingKit): Error {
	const { state } = kitLifecycle(kit);
	if (state === "closed")
		return new Error("Rolebook kit is closed; Sharing operations are refused");
	if (state === "pending" || state === "initializing")
		return new Error(
			"Rolebook versioned sharing is not initialized; run getRolebookMigrations(auth).apply()",
		);
	return new Error("Rolebook sharing tables are missing; run getRolebookMigrations(auth).apply()");
}

/**
 * `GET /rolebook/scope`: who the authoritative session is, in which organization, under which
 * policy. It ignores the expected-scope headers, so a client holding a stale scope can always
 * learn the current one. For a static kit it does not depend on the Rolebook tables. A versioned
 * kit's label exists only while the kit is ready, so for a session with an active organization a
 * versioned kit that is not initialized, is closed, or whose readiness probe fails or rejects
 * answers `503 SHARING_SCHEMA_UNAVAILABLE`.
 */
function scopeEndpoint(
	kit: AnyBetterAuthSharingKit,
	readiness: () => Promise<boolean>,
	binding?: ServerBinding,
) {
	return createAuthEndpoint(
		"/rolebook/scope",
		{ method: "GET", disableBody: true, metadata: { isAction: false } },
		async (ctx): Promise<Response> => {
			if (binding !== undefined) return boundScope(binding, ctx);
			const headers = createResponseHeaders();
			const request = ctx.request;
			if (!(request instanceof Request))
				return errorResponse(400, "INVALID_REQUEST", "An HTTP request is required", headers);
			if (!csrfAllowed(request, trustedOrigins(ctx)))
				return errorResponse(403, "CSRF", "Cross-site request refused", headers);
			try {
				const session = await sessionContext(ctx);
				if (session === undefined)
					return errorResponse(401, "UNAUTHENTICATED", "No authenticated session", headers);
				if (session.tenant === undefined)
					return jsonResponse(200, { status: "no_active_organization" });
				// A versioned kit has a policy label only once `apply()` has initialized it: until then
				// (and after close, or with its tables gone) the scope is schema-unavailable, never a
				// provisional label. A static kit's label needs no table, so it is not probed.
				if (kitLifecycle(kit).versioned) {
					let ready: boolean;
					try {
						ready = await readiness();
					} catch (error) {
						// A rejected probe is the schema-unavailable condition, not an internal error.
						report(kit, error, request);
						ready = false;
					}
					// The versioned policyLabel getter below checks for closure when it reads the label.
					if (!ready) return unavailable(kit, request, headers);
				}
				let policy: string;
				try {
					policy = kit.policyLabel();
				} catch (error) {
					// A close between that check and this read: the same refusal. Anything else is 500.
					if (isKitClosedError(error)) return unavailable(kit, request, headers);
					throw error;
				}
				if (typeof policy !== "string" || policy.length < 1 || policy.length > 512)
					throw new Error("Rolebook policy label is not a 1 to 512 character string");
				return jsonResponse(200, {
					status: "ready",
					scope: { actor: session.actor, tenant: session.tenant, policy },
				});
			} catch (error) {
				report(kit, error, request);
				return errorResponse(500, "INTERNAL", "Internal error", headers);
			}
		},
	);
}

/**
 * Server-only (never routed over HTTP): the authoritative session's actor and active organization
 * for `getRolebook(auth).forRequest()`. It is this plugin's own endpoint, so no other plugin's
 * replacement of `getSession` (a `customSession` projection) can choose the actor or the tenant.
 * Its answer is sealed to the `forRequest` call that asked, so a hook cannot replace or replay it.
 * `owner` seals it: this plugin object's organization owner, or the binding of a bound kit.
 */
function sessionEndpoint(owner: object, binding?: ServerBinding) {
	return createAuthEndpoint(
		"/rolebook/session",
		{ method: "GET", metadata: { SERVER_ONLY: true, isAction: false } },
		async (ctx) => {
			// A bound kit answers a sealed `{ actor }` that only its own helper can open once.
			if (binding !== undefined) return boundSession(binding, ctx) as Promise<never>;
			const session = await sessionContext(ctx);
			return session === undefined ? null : sealOrganizationSession(owner, ctx, session);
		},
	);
}

type RolebookEndpoints = { readonly [K in OperationKey]: ReturnType<typeof operationEndpoint> } & {
	readonly rolebookScope: ReturnType<typeof scopeEndpoint>;
	readonly rolebookSession: ReturnType<typeof sessionEndpoint>;
};

/** Options of `rolebook(kit, options)`. */
export interface RolebookPluginOptions {
	/**
	 * What happens to a user's resource memberships when Better Auth removes them from an
	 * organization (`/organization/remove-member` or `/organization/leave`). `"revoke"` (the default)
	 * revokes them with `removeMemberAccess()` once the removal has committed, so a later re-add does
	 * not bring them back. `"retain"` keeps them: access still ends with the membership, because every
	 * operation rechecks it, and returns if the same user is added again.
	 */
	readonly memberRemoval?: "revoke" | "retain";
}

/** A placeholder for the internal-error hook when the removal came from `auth.api`, not HTTP. */
const NO_REQUEST_URL = "http://rolebook.invalid/organization/member-removed";

/** Reported when an after-hook sees a removal answer that names no removed member. */
const MEMBER_REMOVAL_UNIDENTIFIED =
	"Member-removal cleanup skipped because the response did not identify a removed member.";

/**
 * After Better Auth answered a member removal: revoke the removed user's resource memberships. A
 * cleanup failure is reported through the kit's internal-error hook and never changes Better Auth's
 * answer; nothing here throws.
 *
 * The removed member is read from the response this hook sees, which is not proof of what Better
 * Auth committed: an earlier after-hook can replace the response. An `APIError` (checked first,
 * before any other field is read) is a refused removal and stays quiet. Any other response that
 * names no removed member is reported as a skipped cleanup, including a refused removal whose
 * `APIError` an earlier hook replaced with plain JSON (nothing was removed then). A response that
 * names a member, genuine or not, starts the cleanup for the organization and user it names. Each
 * direct resource membership's revocation rechecks the membership through its fence and is refused
 * for an active member; without direct resource memberships (and without delegated operations)
 * nothing is attempted or reported. Reading the response is inside the `try`: an accessor that
 * throws is reported, not propagated.
 *
 * The hook acts only on a dispatch of the organization plugin's own handler: one at a member-removal
 * path whose `operationId` (which Better Auth's endpoint wrapper sets on every HTTP and `auth.api`
 * dispatch) is one `init` recorded for that handler in `operations`. Another endpoint at the same path
 * (a `GET`, say, which `init` accepted) is not matched, so it starts no cleanup and reports nothing.
 * Before `init` has recorded anything, nothing is matched.
 */
function memberRemovalHook(
	kit: AnyBetterAuthSharingKit,
	operations: ReadonlyMap<string, ReadonlySet<unknown>>,
) {
	return {
		matcher: (context: { readonly path?: string; readonly operationId?: unknown }) => {
			// Better Auth gives the after-hooks the endpoint's declared path; read as its router files
			// paths (routedPath), so a trailing-slash spelling of a removal path is the same path.
			const path = routedPath(context.path);
			return (
				path !== undefined &&
				MEMBER_REMOVAL_PATHS.has(path) &&
				operations.get(path)?.has(context.operationId) === true
			);
		},
		handler: createAuthMiddleware(async (ctx) => {
			let request: Request;
			try {
				request = ctx.request instanceof Request ? ctx.request : new Request(NO_REQUEST_URL);
			} catch {
				request = new Request(NO_REQUEST_URL);
			}
			try {
				const returned = (ctx.context as { readonly returned?: unknown }).returned;
				if (isAPIError(returned)) return;
				const removed = removedMember(returned);
				if (removed === undefined) {
					report(kit, new Error(MEMBER_REMOVAL_UNIDENTIFIED), request);
					return;
				}
				const summary = await removeMemberAccess(kit, removed);
				if (Object.keys(summary.refused).length > 0) {
					const error = new Error(
						`Member access removal had refused revocations for ${removed.userId} in ${removed.organizationId}: ${JSON.stringify(summary.refused)}`,
					) as Error & { readonly result: typeof summary };
					Object.defineProperty(error, "result", { value: summary, enumerable: true });
					report(kit, error, request);
				}
			} catch (error) {
				report(kit, error, request);
			}
		}),
	};
}

function isAdapter(database: unknown): boolean {
	return (
		typeof database === "function" ||
		(typeof database === "object" && database !== null && "updateMany" in database)
	);
}

/**
 * A Kysely kit with delegated operations: the tables and columns its membership fence and identity
 * read (`betterAuthTables`) must be the ones Better Auth itself reads and writes. On the built-in
 * Kysely database Better Auth names each table by its model's resolved `modelName` (no plural
 * form) and each column by its field's resolved `fieldName`, from `betterAuth({ user })` and the
 * organization plugin's `schema.member`. Otherwise, with the old table left in place, the fence
 * would read a member row Better Auth no longer has. `id` is never renamed. I/O-free; the schema
 * a qualified `betterAuthTables.schema` resolves to is checked against the pool's resolution by
 * the kit itself, before `migrations.apply()` and on every readiness probe.
 */
function checkDelegatedModels(
	kitTables: ReturnType<typeof kitBetterAuthTables>,
	tables: ResolvedAuthTables,
): void {
	const models = {
		user: {
			table: kitTables.user,
			fields: {
				id: kitTables.userId,
				email: kitTables.userEmail,
				emailVerified: kitTables.userEmailVerified,
				name: kitTables.userName,
			},
		},
		member: {
			table: kitTables.member,
			fields: {
				id: kitTables.memberId,
				organizationId: kitTables.memberOrganizationId,
				userId: kitTables.memberUserId,
				role: kitTables.memberRole,
			},
		},
	} as const;
	for (const model of ["user", "member"] as const) {
		const table = tables[model];
		const modelName = typeof table?.modelName === "string" ? table.modelName : model;
		const expected = models[model];
		if (modelName !== expected.table)
			throw new RolebookConfigurationError(
				"IDENTITY_SCHEMA_MISMATCH",
				`Better Auth stores its ${model} model in "${modelName}" but the kit's betterAuthTables name "${expected.table}"; delegated operations require betterAuthTables to match Better Auth's model and field names`,
			);
		for (const [field, column] of Object.entries(expected.fields)) {
			const fieldName = field === "id" ? "id" : table?.fields?.[field]?.fieldName;
			const resolved = typeof fieldName === "string" && fieldName.length > 0 ? fieldName : field;
			if (resolved !== column)
				throw new RolebookConfigurationError(
					"IDENTITY_SCHEMA_MISMATCH",
					`Better Auth stores ${model}.${field} in "${resolved}" but the kit's betterAuthTables name "${column}"; delegated operations require betterAuthTables to match Better Auth's model and field names`,
				);
		}
	}
}

/**
 * ORM kits (Drizzle, Prisma): the model and field names Better Auth resolved (its `ctx.tables`, with
 * every `modelName` and `fields` rename and the adapter's `usePlural`) must be exactly the model and
 * field keys (Drizzle schema keys, Prisma client properties and fields) the binding derived
 * Rolebook's physical tables and columns from.
 */
function checkOrmModels(
	orm: OrmBindingInternals,
	tables: Readonly<
		Record<
			string,
			| {
					readonly modelName?: unknown;
					readonly fields?: Readonly<Record<string, { readonly fieldName?: unknown }>>;
			  }
			| undefined
		>
	>,
): void {
	const labels = orm.labels;
	const check = (model: "user" | "member", mapping: OrmModelMapping) => {
		const table = tables[model];
		const modelName = typeof table?.modelName === "string" ? table.modelName : model;
		const key = orm.usePlural ? `${modelName}s` : modelName;
		if (key !== mapping.key)
			throw new RolebookConfigurationError(
				"IDENTITY_SCHEMA_MISMATCH",
				`Better Auth addresses its ${model} model as "${key}" but the ${labels.orm} auth binding mapped "${mapping.key}"; pass the same renames to ${labels.bindingFactory}({ models })`,
			);
		for (const [field, columnKey] of Object.entries(mapping.fieldKeys)) {
			// Better Auth never renames `id`.
			const fieldName = field === "id" ? "id" : table?.fields?.[field]?.fieldName;
			const resolved = typeof fieldName === "string" && fieldName.length > 0 ? fieldName : field;
			if (resolved !== columnKey)
				throw new RolebookConfigurationError(
					"IDENTITY_SCHEMA_MISMATCH",
					`Better Auth addresses ${model}.${field} as "${resolved}" but the ${labels.orm} auth binding mapped "${columnKey}"; pass the same renames to ${labels.bindingFactory}({ models })`,
				);
		}
	};
	check("user", orm.user);
	check("member", orm.member);
	// Every model Better Auth addresses through a Drizzle binding (session, account, organization,
	// invitation, ... and plugins' models) must be a plain base table: with an alias, a view or a
	// subquery under the key, Better Auth's adapter selects through one relation and deletes through
	// another, so a session it deleted could stay readable. A key the schema lacks fails in Better
	// Auth's adapter itself.
	if (orm.nonBaseTables !== undefined)
		for (const [model, table] of Object.entries(tables)) {
			const modelName = typeof table?.modelName === "string" ? table.modelName : model;
			const key = orm.usePlural ? `${modelName}s` : modelName;
			const problem = orm.nonBaseTables.get(key);
			if (problem !== undefined)
				throw new RolebookConfigurationError(
					"IDENTITY_SCHEMA_MISMATCH",
					`Better Auth addresses its ${model} model as schema.${key} of the Drizzle auth binding, which ${problem}; Better Auth's adapter would read and delete through different relations. Give the base pgTable() itself`,
				);
		}
}

/** How each member-removal handler problem reads in the startup refusal. */
const MEMBER_REMOVAL_PROBLEM = {
	missing: "the organization plugin has no handler at that path",
	unsupported:
		"the organization plugin's handler at that path does not accept POST: this Better Auth version's organization plugin is not supported for memberRemoval: \"revoke\"",
	replaced: "a later plugin replaced it",
	ambiguous:
		"another endpoint declares the same path and could serve POST or has the same operation id",
} as const;

/**
 * The Better Auth plugin. It accepts only a kit from `createBetterAuthSharing()`,
 * `createPostgresBetterAuthSharing()`, `createSqliteBetterAuthSharing()`,
 * `createDrizzleBetterAuthSharing()` or `createPrismaBetterAuthSharing()`. Its `init` runs no
 * DDL and no I/O: it refuses a different database object, adapter-backed (ORM) databases other than
 * the kit's own ORM auth binding, stateless sessions, a missing organization plugin, plugins with
 * which Better Auth would not run the organization plugin's own member-removal handlers (unless
 * `options.memberRemoval` is `"retain"`), Better Auth model names that disagree with an ORM binding, and model-name
 * collisions. Unless
 * `options.memberRemoval` is `"retain"`, it revokes a removed member's resource memberships (and,
 * with delegated operations, their delegation grants) after Better Auth's
 * `/organization/remove-member` and `/organization/leave`. It serves the ten direct operations
 * and, for a kit with delegated operations, the seven `sharing.delegated.*` routes, of which those
 * `delegated.operations` leaves out answer `404 UNKNOWN_OPERATION`; those routes are HTTP-only
 * (not typed on `auth.api`).
 */
// oxlint-disable-next-line typescript/no-explicit-any
export function rolebook<TKit extends OrganizationBetterAuthSharingKit<any>>(
	kit: TKit,
	options?: RolebookPluginOptions,
): RolebookPlugin<TKit>;
// oxlint-disable-next-line typescript/no-explicit-any
export function rolebook<TKit extends SingleTenancyBetterAuthSharingKit<any>>(
	kit: TKit,
	options?: RolebookSinglePluginOptions,
): RolebookTenancyPlugin<TKit, "single">;
// oxlint-disable-next-line typescript/no-explicit-any
export function rolebook<TKit extends MembershipTableBetterAuthSharingKit<any>>(
	kit: TKit,
	options?: RolebookMembershipTablePluginOptions,
): RolebookTenancyPlugin<TKit, "membership-table">;
// oxlint-disable-next-line typescript/no-explicit-any
export function rolebook<TKit extends BoundBetterAuthSharingKit<any>>(
	kit: TKit,
	options?: RolebookSinglePluginOptions,
): RolebookTenancyPlugin<TKit, "single" | "membership-table">;
// oxlint-disable-next-line typescript/no-explicit-any
export function rolebook<TKit extends OrganizationBetterAuthSharingKit<any>>(
	kit: TKit,
	options?: RolebookPluginOptions,
): RolebookPlugin<TKit>;
export function rolebook(kit: AnyBetterAuthSharingKit, options?: RolebookPluginOptions) {
	return rolebookPlugin(kit, options);
}

/** The plugin object `rolebook(kit, options)` builds (the one implementation of every arm). */
function rolebookPlugin<TKit extends AnyBetterAuthSharingKit>(
	kit: TKit,
	options: RolebookPluginOptions = {},
) {
	// A single or membership-table kit is registered only in the tenancy registry (private).
	const boundMode = boundModeOf(kit);
	if (!isKit(kit) && boundMode === undefined)
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"rolebook(kit) requires a kit from createBetterAuthSharing(), createPostgresBetterAuthSharing(), createSqliteBetterAuthSharing(), createDrizzleBetterAuthSharing() or createPrismaBetterAuthSharing()",
		);
	if (boundMode === undefined) refuseBoundOnlyKeys(options);
	const memberRemoval = boundMode === undefined ? (options?.memberRemoval ?? "revoke") : "retain";
	if (memberRemoval !== "revoke" && memberRemoval !== "retain")
		throw new TypeError('options.memberRemoval must be "revoke" or "retain"');
	const closed =
		boundMode === undefined ? (): boolean => kitClosed(kit) : (): boolean => boundClosed(kit);
	// Readiness is checked on every admission. Only a probe still in flight is shared (concurrent
	// requests await the same answer); no answer, positive or negative, outlives it, so a kit that
	// closes or loses its tables after serving requests is refused from then on.
	let probing: Promise<boolean> | undefined;
	const readiness = (): Promise<boolean> => {
		if (closed()) return Promise.resolve(false);
		if (probing !== undefined) return probing;
		const attempt = Promise.resolve()
			.then(() => kit.ready())
			.finally(() => {
				if (probing === attempt) probing = undefined;
			});
		probing = attempt;
		return attempt;
	};
	// The options of a bound kit, captured once into this plugin object's frozen binding.
	const binding =
		boundMode === undefined ? undefined : createBinding(kit, boundMode, options, readiness);
	const endpoints = {} as Record<string, unknown>;
	for (const operation of Object.keys(OPERATION_KEYS) as (keyof typeof OPERATION_KEYS)[])
		endpoints[OPERATION_KEYS[operation]] = operationEndpoint(kit, operation, readiness, binding);
	if (binding === undefined && kit.delegated !== undefined)
		for (const operation of Object.keys(DELEGATED_KEYS) as (keyof typeof DELEGATED_KEYS)[])
			endpoints[DELEGATED_KEYS[operation]] = operationEndpoint(
				kit,
				`sharing.delegated.${operation}`,
				readiness,
			);
	endpoints.rolebookScope = scopeEndpoint(kit, readiness, binding);
	// An organization kit's owner is this plugin object's own token: another `rolebook()` call on the
	// same kit has another one, and instances that share this plugin object share it.
	const organizationOwner = Object.freeze({});
	endpoints.rolebookSession = sessionEndpoint(binding ?? organizationOwner, binding);
	const ownModels = new Set(Object.values(kit.schema).map((model) => model.modelName));
	// Each member-removal path's genuine operation ids, recorded by `init` for the hook.
	const removalOperations = new Map<string, ReadonlySet<unknown>>();
	const plugin = {
		id: PLUGIN_ID,
		schema: kit.schema,
		endpoints: endpoints as RolebookEndpoints,
		hooks: {
			after:
				binding === undefined && memberRemoval === "revoke"
					? [memberRemovalHook(kit, removalOperations)]
					: [],
		},
		options: { kit } as { readonly kit: TKit },
		rateLimit: [
			{
				window: 60,
				max: 10,
				pathMatcher: (path: string) => path === "/rolebook/v1/sharing.explain",
			},
			{
				window: 60,
				max: 120,
				pathMatcher: (path: string) => path.startsWith("/rolebook/v1/"),
			},
		],
		init(ctx) {
			if (binding !== undefined) {
				boundInit(binding, ctx as never, ownModels);
				return;
			}
			const database = ctx.options.database as unknown;
			const orm = kitOrmBinding(kit);
			const stateless = () =>
				new RolebookConfigurationError(
					"STATELESS_SESSIONS_UNSUPPORTED",
					"sessions must be stored server-side so revocation is authoritative",
				);
			if (orm === undefined) {
				// A kit from createBetterAuthSharing(): only the full `better-auth` build with its
				// built-in Kysely database. An ORM adapter is a function or adapter object;
				// `better-auth/minimal` has no Kysely adapter (with a direct database it throws before
				// plugins initialize; with an adapter it reaches here and is refused as one).
				const bound = ormBindingDatabaseKind(database);
				const boundLabels =
					bound === "drizzle" ? DRIZZLE_LABELS : bound === "prisma" ? PRISMA_LABELS : undefined;
				const unsupported = () =>
					new RolebookConfigurationError(
						"ADAPTER_UNSUPPORTED",
						boundLabels !== undefined
							? `betterAuth({ database }) is a ${boundLabels.orm} auth binding's database, but this kit was built by createBetterAuthSharing() for Better Auth's built-in Kysely database; build it with ${boundLabels.kitFactory}({ storage: { pool, authBinding } }) from ${boundLabels.entry}`
							: "Better Auth must be the full 'better-auth' build with its built-in Kysely database (a pg Pool or bun:sqlite Database); ORM adapters are supported only through @rolebook/better-auth/drizzle (Drizzle on PostgreSQL) and @rolebook/better-auth/prisma (Prisma on PostgreSQL)",
					);
				if (isAdapter(database)) throw unsupported();
				if (!isStateful({ context: ctx } as never)) throw stateless();
				if ((ctx.adapter as { readonly id?: unknown } | undefined)?.id !== "kysely")
					throw unsupported();
				if (database !== kit.database)
					throw new RolebookConfigurationError(
						"DATABASE_MISMATCH",
						"betterAuth({ database }) must be the same object as the kit's storage pool or database",
					);
			} else {
				// An ORM kit accepts exactly the adapter its binding built: not an adapter the
				// application built itself, not a wrapper around the binding's, not a raw pool.
				const labels = orm.labels;
				if (database !== kit.database) {
					if (isAdapter(database))
						throw new RolebookConfigurationError(
							"ADAPTER_UNSUPPORTED",
							`betterAuth({ database }) must be the ${labels.orm} auth binding's own database (binding.database); an application-built or wrapped adapter is refused`,
						);
					throw new RolebookConfigurationError(
						"DATABASE_MISMATCH",
						`betterAuth({ database }) must be the ${labels.orm} auth binding's database (binding.database)`,
					);
				}
				if (!isStateful({ context: ctx } as never)) throw stateless();
				if ((ctx.adapter as { readonly id?: unknown } | undefined)?.id !== labels.adapterId)
					throw new RolebookConfigurationError(
						"ADAPTER_UNSUPPORTED",
						`Better Auth did not build the ${labels.orm} auth binding's adapter`,
					);
				// Better Auth's native joins are refused on both ORM arms. On Prisma, its adapter reads a
				// joined user or member through a Prisma relation field picked by name; the generated
				// client's data model does not record a relation's fields, referenced fields or
				// cardinality, so Rolebook cannot prove that the relation is the one Better Auth's schema
				// means. On Drizzle, its adapter reads a session and its joined user through `db.query`,
				// keyed by the schema given to `drizzle()`, but writes and deletes sessions through the
				// binding's schema; the two can map the session model to different tables, so a session
				// revoked in one table could still be read from the other. Without native joins Better
				// Auth joins by its own schema's fields, in separate queries. Any truthy value is refused.
				if (
					(
						ctx.options as {
							readonly advanced?: { readonly database?: { readonly joins?: unknown } };
						}
					).advanced?.database?.joins
				)
					throw new RolebookConfigurationError(
						"ADAPTER_UNSUPPORTED",
						labels.kind === "prisma"
							? "advanced.database.joins is not supported with the Prisma auth binding: Rolebook cannot verify which Prisma relation Better Auth's native joins follow; leave it unset"
							: "advanced.database.joins is not supported with the Drizzle auth binding: Better Auth's native joins read sessions through the schema given to drizzle(), which Rolebook cannot prove is the binding's schema for every model; leave it unset",
					);
			}
			const organizationPlugins = (ctx.options.plugins ?? []).filter(
				(plugin) => plugin.id === "organization",
			);
			if (organizationPlugins.length === 0)
				throw new RolebookConfigurationError(
					"ORGANIZATION_PLUGIN_REQUIRED",
					"the Better Auth organization plugin supplies the tenant",
				);
			// The cleanup is an after-hook matched by path: unless the organization plugin's own handlers
			// for those paths are the ones Better Auth keeps (and no other function claims the path), a
			// removal could run without the hook, or the hook after something that removed nobody.
			if (memberRemoval === "revoke") {
				// Exactly one organization plugin: with two, Better Auth's endpoint merge and its plugin
				// lookup can pick different instances, so there is no single handler to check.
				const duplicate = memberRemovalOrganizationProblem(ctx.options.plugins ?? []);
				if (duplicate !== undefined)
					throw new RolebookConfigurationError("BETTER_AUTH_INCOMPATIBLE", duplicate);
				// Every plugin, in order: a later plugin can replace an organization endpoint by key. This is
				// the plugin list visible at initialization (1.7.14 to 1.8.0-beta.13 pass the same plugin objects,
				// in order, that they merge); a plugin rewriting options during init could make them differ.
				const { problems, operations } = memberRemovalEndpoints(ctx.options.plugins ?? []);
				if (problems.length > 0)
					throw new RolebookConfigurationError(
						"BETTER_AUTH_INCOMPATIBLE",
						`Better Auth would not run the organization plugin's own handler for ${problems
							.map(({ path, reason }) => `${path} (${MEMBER_REMOVAL_PROBLEM[reason]})`)
							.join(
								" and ",
							)} with these plugins, which member-removal cleanup depends on; use a supported better-auth version, remove the plugin that replaces it, or memberRemoval: "retain"`,
					);
				// One plugin object, one set of genuine operations: the hook is shared by every Better Auth
				// instance this object is registered in, so a second one that dispatches the handlers under
				// other operation ids is refused rather than letting either instance's hook miss them.
				const same = (left: ReadonlySet<unknown> | undefined, right: ReadonlySet<unknown>) =>
					left !== undefined && left.size === right.size && [...right].every((id) => left.has(id));
				if (
					removalOperations.size > 0 &&
					[...operations].some(([path, ids]) => !same(removalOperations.get(path), ids))
				)
					throw new RolebookConfigurationError(
						"BETTER_AUTH_INCOMPATIBLE",
						"this rolebook(kit) plugin object is already registered in another Better Auth instance whose member-removal endpoints have other operation ids; call rolebook(kit) once per betterAuth()",
					);
				for (const [path, ids] of operations) removalOperations.set(path, ids);
			}
			if (orm !== undefined) checkOrmModels(orm, ctx.tables as never);
			else if (kit.delegated !== undefined)
				checkDelegatedModels(kitBetterAuthTables(kit), ctx.tables as ResolvedAuthTables);
			checkModelCollisions(kit.schema, ownModels, ctx.tables as ResolvedAuthTables);
		},
	} satisfies BetterAuthPlugin;
	if (binding === undefined) bindOrganizationPlugin(plugin, organizationOwner);
	else bindPlugin(plugin, binding);
	return plugin;
}

/**
 * The plugin `rolebook(kit)` returns. Its `options.kit` keeps the kit's type, so
 * `getRolebook(auth)` types `can()` and `forTenant()` by the kit's resources and actions.
 */
export type RolebookPlugin<TKit extends AnyBetterAuthSharingKit = AnyBetterAuthSharingKit> =
	ReturnType<typeof rolebookPlugin<TKit>>;

/**
 * The plugin `rolebook(kit)` returns for a `single` or `membership-table` kit: the same plugin
 * object, typed with the kit's mode (a declaration-only marker), so `getRolebook(auth)` offers
 * `forRequest(headers, { tenantId })` only for a `membership-table` kit.
 */
export type RolebookTenancyPlugin<
	TKit extends AnyBetterAuthSharingKit,
	TMode extends "single" | "membership-table",
> = RolebookPlugin<TKit> & ModeCarrier<TMode>;

/**
 * The application's tenant choice for an authenticated actor, in `membership-table` mode: a
 * tenant ID, or `null`/`undefined` for none. Rolebook still verifies that the actor holds an
 * eligible membership of that tenant; the answer is a candidate, never a grant.
 */
export type RolebookResolveTenant = (
	input: Readonly<{ actor: string }>,
) => string | null | undefined | Promise<string | null | undefined>;

/** Options of `rolebook(kit, options)` for a `single` kit: none of the organization options. */
export interface RolebookSinglePluginOptions {
	readonly memberRemoval?: never;
	readonly resolveTenant?: never;
}

/** Options of `rolebook(kit, options)` for a `membership-table` kit. */
export interface RolebookMembershipTablePluginOptions {
	readonly memberRemoval?: never;
	/**
	 * The active workspace of an authenticated actor, read from the application's own record keyed
	 * by that actor. Called at most once per request. Without it, only
	 * `getRolebook(auth).forRequest(headers, { tenantId })` selects a tenant.
	 */
	readonly resolveTenant?: RolebookResolveTenant;
}

/**
 * Internal (no package export): `rolebook` under its private tenancy type. The options are derived
 * from the kit's mode alone: `memberRemoval` for an organization kit, `authorizeReconciliation` for
 * a bound kit, and `resolveTenant` only for a `membership-table` kit. The same runtime function.
 */
export const rolebookTenancy = rolebookPlugin as unknown as <K extends AnyBetterAuthSharingKit>(
	kit: K,
	...options: [] | [TenancyPluginOptions<KitModeOf<K>>]
) => TenancyPlugin<K, KitModeOf<K>>;

/** Internal: a plugin typed with its kit's tenancy mode (a declaration-only marker). */
export type TenancyPlugin<K extends AnyBetterAuthSharingKit, M extends Mode> = RolebookPlugin<K> &
	ModeCarrier<M>;
