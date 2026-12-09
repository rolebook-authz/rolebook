import { AsyncLocalStorage } from "node:async_hooks";
import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import {
	createSharingCore,
	type SharingCore,
	type SharingCoreOptions,
} from "@rolebook/server/core";
import {
	type CreateSharingOptions,
	createDelegatedAttemptSealer,
	type DelegatedAttemptHandle,
	createDelegationGrantService,
	createSharing,
	createVersionedSharing,
	type DelegationFactRegistry,
	type DelegationGrantModel,
	type DelegationGrantService,
	defineSharing,
	type InvitationTokenProtector,
	type ResolvedOutcome,
	type ResourceSharing,
	type RestoreEpochAuthority,
	type SharingAdapter,
	type SharingResourceConfiguration,
	type SharingResourceConfigurations,
	type TenantContext,
	type TenantIdentityAdapter,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
	type BetterAuthIdentityAdapterOptions,
} from "@rolebook/sharing-better-auth";
import type {
	createPostgresProtectedWriteAdapter,
	ParameterizedSqlExecutor,
	PostgresResourceDescriptor,
	PostgresSharingAdapter,
	SerializablePostgresTransaction,
} from "@rolebook/sharing-postgres";
import type {
	ParameterizedSqliteExecutor,
	SqliteResourceDescriptor,
	SqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import type { QueryExecutor } from "./directory.js";
import { kitClosedError, migrationsPendingError, RolebookConfigurationError } from "./errors.js";
import { createKitIdentity, type KitPageResolver } from "./identity.js";
import { type KitTeams, loadKitTeams } from "./optional-teams.js";
import { type OrmBindingInternals, ormBindingInternals } from "./orm-binding.js";
import { assertNoRelationCollision, migrationRelations, proveOrmStartup } from "./orm-proof.js";
import {
	createMemberPageEligibility,
	createPostgresTeamPageEligibility,
} from "./page-eligibility.js";
import {
	type BunSqliteRawDatabase,
	verifySqliteConnectionPolicy,
	verifySqliteFile,
	workerMainFile,
} from "./sqlite-file.js";
import type {
	PostgresSqlExecutor,
	PostgresTableDescriptor,
	RolebookResourceAdapter,
	SqliteTableDescriptor,
} from "./storage-types.js";
import {
	type BetterAuthTables,
	qualified,
	quote,
	quotedTable,
	type ResolvedBetterAuthTables,
	resolveTables,
} from "./tables.js";

/** A sharing resource configuration without its storage adapter: the kit builds the adapter. */
export type BetterAuthSharingResource<
	TRole extends string = string,
	TPermission extends string = string,
> = Omit<SharingResourceConfiguration<TRole, TPermission>, "adapter">;

/** The resource configurations a kit is built from, keyed by resource type. */
export type BetterAuthSharingResources = Readonly<Record<string, BetterAuthSharingResource>>;

/**
 * The Sharing resource configurations of a kit built from `TResources`: each resource with the
 * storage adapter the kit adds. Its resource types and actions are exactly `TResources`'s.
 */
export type SharingResourcesOf<TResources extends BetterAuthSharingResources> = {
	readonly [K in keyof TResources]: TResources[K] & { readonly adapter: SharingAdapter };
};

/** PostgreSQL storage: `pool` is the very object passed to `betterAuth({ database })`. */
export interface PostgresStorage {
	readonly dialect: "postgres";
	readonly pool: object;
	/** An executor over that same pool, normally `createPgExecutor(pool)`. */
	readonly executor: PostgresSqlExecutor;
	/**
	 * Store published policy versions and tenant-local custom roles in this database, and build a
	 * versioned Sharing instance whose writes fence the policy generation.
	 */
	readonly policyStore?: {
		readonly tablePrefix?: string;
		readonly schema?: string;
		readonly seed?: "activate-if-empty" | "require-active";
		readonly refreshIntervalMs?: number;
		readonly maxStalenessMs?: number;
	};
}

/**
 * SQLite storage. `database` is the very raw `bun:sqlite` `Database` passed to
 * `betterAuth({ database })`: an existing file opened by its absolute canonical path and configured
 * by the application with WAL, `foreign_keys = ON`, `synchronous = FULL` and `busy_timeout = 0`.
 * Better Auth keeps that connection; the kit opens and owns separate Rolebook worker connections
 * to the same file (`@rolebook/sharing-sqlite/bun-query`), so the two never share a transaction.
 * There is no executor option: Rolebook never runs on the Better Auth connection.
 */
export interface SqliteStorage {
	readonly dialect: "sqlite";
	readonly database: BunSqliteRawDatabase;
	/** Rolebook worker connections, 1..32. Default 4. */
	readonly maxConnections?: number;
}

export type BetterAuthSharingStorage = PostgresStorage | SqliteStorage;

/** The delegated operations `delegated.operations` may enable, by their short name. */
export type BetterAuthDelegatedOperation =
	| "check"
	| "issueRoot"
	| "issueChild"
	| "narrow"
	| "revoke"
	| "listGrants"
	| "resolveOutcome";

const DELEGATED_OPERATIONS: ReadonlySet<string> = new Set<BetterAuthDelegatedOperation>([
	"check",
	"issueRoot",
	"issueChild",
	"narrow",
	"revoke",
	"listGrants",
	"resolveOutcome",
]);

/**
 * Delegated authority over HTTP (`sharing.delegated.*`). PostgreSQL on Better Auth's built-in
 * Kysely database only, with a versioned kit (`storage.policyStore`) and without teams. Every value
 * here must be the same on every instance and across restarts: grants, cursors and sealed attempt
 * handles are bound to them.
 */
export interface BetterAuthDelegatedOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> {
	/** The operations to serve, at least one. Any other is a 404, exactly as without this option. */
	readonly operations: readonly BetterAuthDelegatedOperation[];
	/** The resource type delegated checks and writes are about. Its descriptor's table is schema-qualified. */
	readonly resourceType: keyof TResources & string;
	readonly model: DelegationGrantModel;
	readonly registry: DelegationFactRegistry;
	/** The audience grants must name to be honored here. */
	readonly receivingAudience: string;
	/** This deployment's environment, bound into sealed attempt handles and receipts. */
	readonly environmentId: string;
	/** The current authority epoch; a sealed attempt from another epoch resolves as unavailable. */
	readonly authorityEpoch: string;
	/** Sealing of delegated attempt handles. */
	readonly attempts: {
		/** A `generateListingCursorKey()` string, or at least 32 random bytes. */
		readonly key: string | Uint8Array | readonly (string | Uint8Array)[];
		readonly application: string;
		readonly authoritySet: string;
		readonly source: RestoreEpochAuthority;
		/** Default `Date.now`. */
		readonly now?: () => number;
	};
	/**
	 * The live incarnation of an ancestor whose type has no descriptor in this kit (for example the
	 * workspace a project belongs to), read through the operation's own transaction. Required when
	 * the policy gives `resourceType` such an ancestor. `undefined` answers UNAVAILABLE.
	 */
	readonly resolveAnchor?: (input: {
		readonly executor: PostgresSqlExecutor;
		readonly tenantId: string;
		readonly resource: ResourceRef;
	}) => Promise<{ readonly incarnationId: string } | undefined>;
}

/**
 * Outcome recovery for one authenticated scope, from the kit's protected writer. Both methods are
 * fenced by current organization membership before either journal is read: a non-member gets
 * `{ status: "unknown" }`.
 */
export interface BetterAuthDelegatedWriter {
	/** The committed outcome of a sealed attempt, or an atomic terminal `void` when none committed. */
	resolveOutcome(handle: DelegatedAttemptHandle): Promise<ResolvedOutcome>;
	/** As `resolveOutcome`, but `conflict` when the attempt committed a different intent. */
	resolveOutcomeForIntent(
		handle: DelegatedAttemptHandle,
		intent: unknown,
	): Promise<ResolvedOutcome>;
}

/** `kit.delegated`: present only when `delegated` was given. */
export interface BetterAuthDelegatedKit {
	readonly operations: readonly BetterAuthDelegatedOperation[];
	/**
	 * Outcome recovery through the protected writer bound to this kit's grant store, attempt sealer
	 * and membership fence, for `scope` (the authenticated actor and active organization). Refused
	 * until `apply()` initialized the kit.
	 */
	forScope(scope: TenantContext): BetterAuthDelegatedWriter;
}

export interface CreateBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> {
	readonly storage: BetterAuthSharingStorage;
	readonly betterAuthTables?: BetterAuthTables;
	readonly definition: {
		readonly policy: RolebookPolicy;
		readonly resources: TResources;
	};
	/** One concrete table descriptor per resource type in `definition.resources`. */
	readonly descriptors: {
		readonly [K in keyof TResources]: PostgresTableDescriptor | SqliteTableDescriptor;
	};
	readonly invitationTokens: InvitationTokenProtector;
	/** Required: cursors must open on every instance and after restarts. */
	readonly listingCursorKey: string | Uint8Array | readonly (string | Uint8Array)[];
	/** Better Auth organization teams as flat group principals. PostgreSQL only. */
	readonly teams?: { readonly enabled: true };
	readonly mapWorkspaceAssignments?: BetterAuthIdentityAdapterOptions["mapWorkspaceAssignments"];
	/** Enables `sharing.explain`. */
	readonly inspection?: CreateSharingOptions["inspection"];
	/** Serve the listed `sharing.delegated.*` operations. Off by default. */
	readonly delegated?: BetterAuthDelegatedOptions<TResources>;
	/** 1..1_048_576, default 65_536. */
	readonly maxBodyBytes?: number;
	readonly onInternalError?: (error: unknown, request: Request) => void;
	/** Passed to the Sharing instance; tests use them for determinism. */
	readonly sharingOptions?: Pick<
		CreateSharingOptions,
		| "clock"
		| "ids"
		| "mutationRetries"
		| "mutationBackoffMs"
		| "mutationWait"
		| "maxInvitationTtlMs"
	>;
}

/** One reviewable statement of the explicit Rolebook migration plan. */
export interface RolebookMigrationStep {
	readonly name: string;
	readonly sql: string;
	/**
	 * PostgreSQL: the relations a step whose work runs in code (governance) creates by name,
	 * schema-qualified, since its `sql` is only a comment; `kind` tells a table from an index.
	 */
	readonly relations?: readonly {
		readonly schema: string;
		readonly name: string;
		readonly kind?: "table" | "index";
	}[];
}

export interface RolebookRollbackStep extends RolebookMigrationStep {
	readonly dataLoss?: string;
}

/**
 * The Rolebook tables, produced by the existing generators of `@rolebook/sharing-postgres` or
 * `@rolebook/sharing-sqlite`. Better Auth never creates them (they are registered with
 * `disableMigration`). Run `apply()` after Better Auth's own migration and after the application's
 * resource tables exist. Every step validates the existing schema and is idempotent.
 */
export interface RolebookMigrationPlan {
	readonly dialect: "postgres" | "sqlite";
	readonly steps: readonly RolebookMigrationStep[];
	compile(): string;
	apply(): Promise<void>;
	/** Destructive plan for review; audit tables are kept unless `dropAudit` is set. */
	rollback(options?: { readonly dropAudit?: boolean }): readonly RolebookRollbackStep[];
}

/** A Better Auth plugin schema entry for a table Better Auth must never create or diff. */
export interface DisabledModel {
	readonly modelName: string;
	readonly fields: Record<string, never>;
	readonly disableMigration: true;
}

/** Internal: the backend adapter the kit builds per descriptor. */
type StorageAdapter = PostgresSharingAdapter | SqliteSharingAdapter;

export interface BetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> {
	readonly dialect: "postgres" | "sqlite";
	/** Typed by the kit's own resources: their resource types and actions. */
	readonly sharing:
		| ResourceSharing<SharingResourcesOf<TResources>>
		| VersionedResourceSharing<SharingResourcesOf<TResources>>;
	/**
	 * The pool or database object, or with an ORM binding (Drizzle, Prisma) the binding's adapter;
	 * `rolebook(kit)` requires
	 * Better Auth's `database` to be it.
	 */
	readonly database: object;
	readonly core: SharingCore;
	readonly migrations: RolebookMigrationPlan;
	readonly schema: Readonly<Record<string, DisabledModel>>;
	readonly policyLabel: () => string;
	/**
	 * The storage adapter of each resource type, for the application's resource lifecycle. The
	 * dialect entries (`@rolebook/better-auth/postgres`, `/sqlite`) type it as the backend's own
	 * adapter, with its transaction-bound lifecycle methods.
	 */
	readonly adapters: { readonly [K in keyof TResources]: RolebookResourceAdapter };
	/**
	 * Read-only: true when every Rolebook table this kit needs exists (and, on SQLite, the Rolebook
	 * connections still open the verified file). Never writes.
	 */
	readonly ready: () => Promise<boolean>;
	/**
	 * Release what the kit owns. On SQLite it closes the kit's Rolebook worker connections (never the
	 * Better Auth database); later Rolebook work fails closed. On PostgreSQL there is nothing to
	 * close. Idempotent. Call it before disposing of the Better Auth instance and its database.
	 */
	readonly close: () => Promise<void>;
	readonly onInternalError: (error: unknown, request: Request) => void;
	/** The delegated operations this kit serves; absent unless `delegated` was given. */
	readonly delegated?: BetterAuthDelegatedKit;
}

/**
 * A kit of any resource set. A kit's Sharing type is invariant in its resources, so code that
 * accepts every kit (the plugin, `removeMemberAccess`, the helpers) takes this.
 */
// oxlint-disable-next-line typescript/no-explicit-any
export type AnyBetterAuthSharingKit = BetterAuthSharingKit<any>;

const KITS = new WeakSet<object>();

/** Internal: the ORM binding of each kit built on an ORM storage arm (Drizzle, Prisma). */
const ORM_KITS = new WeakMap<object, OrmBindingInternals>();

/** Internal (not a package export): the kit's ORM binding, if it was built on one. */
export function kitOrmBinding(kit: AnyBetterAuthSharingKit): OrmBindingInternals | undefined {
	return ORM_KITS.get(kit);
}

/** A kit's private lifecycle state. */
export type KitState = "pending" | "initializing" | "ready" | "closed";

/** Internal: each kit's lifecycle, read by the plugin and helpers on every admission. */
type ReadyProbeHook = (kit: object) => Promise<void>;
let readyProbeHook: ReadyProbeHook | undefined;

/**
 * Internal test seam (not a package export): awaited after each real readiness probe completes and
 * before its answer is returned, so a test can close the kit while a request awaits readiness, or
 * make the probe reject. Unset in production.
 */
export function useReadyProbeHook(next: ReadyProbeHook | undefined): void {
	readyProbeHook = next;
}

/** `probe`, then the test hook (if any) before its answer. */
function hooked(kit: () => object, probe: () => Promise<boolean>): () => Promise<boolean> {
	return async () => {
		const answer = await probe();
		const hook = readyProbeHook;
		if (hook !== undefined) await hook(kit());
		return answer;
	};
}

const LIFECYCLE = new WeakMap<
	object,
	{ readonly versioned: boolean; readonly state: () => KitState }
>();

/** Internal: the identity each kit gave Sharing, its page identity, and its raw member check. */
const BINDINGS = new WeakMap<
	object,
	{
		readonly sharingIdentity: TenantIdentityAdapter;
		readonly pageIdentity: PageIdentity;
		readonly hasOrganizationMember: (tenantId: string, userId: string) => Promise<boolean>;
	}
>();

/** Internal test seam (not a package export): the kit's Sharing identity and page identity. */
export function kitIdentityBinding(
	kit: AnyBetterAuthSharingKit,
): { readonly sharingIdentity: object; readonly pageSource: object } | undefined {
	const binding = BINDINGS.get(kit);
	return binding === undefined
		? undefined
		: { sharingIdentity: binding.sharingIdentity, pageSource: binding.pageIdentity.source };
}

/** Internal: per-call member-absence guard checked inside `applyMutation`'s write transaction. */
interface MemberRemovalAbsenceGuard {
	readonly kit: object;
	readonly tenantId: string;
	readonly userId: string;
	memberActive: boolean;
}

const MEMBER_REMOVAL_GUARD = new AsyncLocalStorage<MemberRemovalAbsenceGuard>();

/**
 * Internal (not a package export): run `work` so every adapter eligibility fence inside this kit's
 * write transaction also confirms no Better Auth `member` row exists for `(tenantId, userId)`.
 * On PostgreSQL, `applyMutation` acquires `LOCK TABLE member IN SHARE MODE` on its own connection
 * before taking its `SERIALIZABLE` snapshot so concurrent rejoins serialize against the mutation
 * transaction itself (safe on single-connection pools and atomic with commit/rollback).
 */
export async function runWithMemberRemovalAbsenceGuard<T>(
	kit: AnyBetterAuthSharingKit,
	tenantId: string,
	userId: string,
	work: () => Promise<T>,
): Promise<{ readonly value: T; readonly memberActive: boolean }> {
	if (!isKit(kit))
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"kit was not created by createBetterAuthSharing()",
		);
	const guard: MemberRemovalAbsenceGuard = { kit, tenantId, userId, memberActive: false };
	const value = await MEMBER_REMOVAL_GUARD.run(guard, work);
	return { value, memberActive: guard.memberActive };
}

/**
 * Internal (not a package export): positively check whether Better Auth's `member` table still has
 * any row for `(tenantId, userId)` through the kit's own executor.
 */
export async function kitHasOrganizationMember(
	kit: AnyBetterAuthSharingKit,
	tenantId: string,
	userId: string,
): Promise<boolean> {
	const binding = BINDINGS.get(kit);
	if (binding === undefined)
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"kit was not created by createBetterAuthSharing()",
		);
	return binding.hasOrganizationMember(tenantId, userId);
}

/** True only for a kit `createBetterAuthSharing()` produced in this module instance. */
export function isKit(value: unknown): value is AnyBetterAuthSharingKit {
	return typeof value === "object" && value !== null && KITS.has(value);
}

/**
 * Internal (not a package export): true once `kit.close()` has been called on a kit that owns
 * connections (SQLite). Synchronous and I/O-free, so the plugin checks it on every admission.
 */
export function kitClosed(kit: AnyBetterAuthSharingKit): boolean {
	return LIFECYCLE.get(kit)?.state() === "closed";
}

/** Internal (not a package export): whether `kit` is versioned, and its current state. */
export function kitLifecycle(kit: AnyBetterAuthSharingKit): {
	readonly versioned: boolean;
	readonly state: KitState;
} {
	const lifecycle = LIFECYCLE.get(kit);
	return { versioned: lifecycle?.versioned === true, state: lifecycle?.state() ?? "closed" };
}

function defaultReporter(error: unknown): void {
	console.error(error);
}

function invalid(message: string): never {
	throw new RolebookConfigurationError("INVALID_OPTIONS", message);
}

function captureListingKey(
	key: CreateBetterAuthSharingOptions["listingCursorKey"],
): CreateBetterAuthSharingOptions["listingCursorKey"] {
	const ok = (value: unknown) =>
		(typeof value === "string" && value.length > 0) || value instanceof Uint8Array;
	if (ok(key)) return key;
	if (Array.isArray(key) && key.length > 0 && key.every(ok)) return key;
	return invalid("listingCursorKey is required: a key or a non-empty ordered list of keys");
}

/** The validated `delegated` option, with the grant service it names. */
interface DelegatedConfig {
	readonly operations: readonly BetterAuthDelegatedOperation[];
	readonly resourceType: string;
	readonly service: DelegationGrantService;
	readonly environmentId: string;
	readonly authorityEpoch: string;
	readonly attempts: {
		readonly key: BetterAuthDelegatedOptions["attempts"]["key"];
		readonly application: string;
		readonly authoritySet: string;
		readonly source: RestoreEpochAuthority;
		readonly now: () => number;
	};
	readonly resolveAnchor: BetterAuthDelegatedOptions["resolveAnchor"];
}

const opaque = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= 128;

/**
 * Validate `delegated` before anything is opened: PostgreSQL on the built-in Kysely database, a
 * versioned kit, no teams, a known non-empty allowlist, a schema-qualified resource table, every
 * restart-stable value present and well formed, and an anchor for every ancestor without a
 * descriptor. Every refusal is `INVALID_OPTIONS`.
 */
function captureDelegated(
	options: CreateBetterAuthSharingOptions,
	ormArm: OrmArm | undefined,
	listingCursorKey: CreateBetterAuthSharingOptions["listingCursorKey"],
): DelegatedConfig | undefined {
	const given = options.delegated;
	if (given === undefined) return undefined;
	if (typeof given !== "object" || given === null) invalid("delegated must be an object");
	if (options.storage.dialect !== "postgres" || ormArm !== undefined)
		invalid(
			"delegated operations are PostgreSQL-only for now: build the kit with createBetterAuthSharing() over Better Auth's built-in Kysely database on PostgreSQL (not SQLite, Drizzle or Prisma)",
		);
	if (typeof options.storage.policyStore?.schema !== "string")
		invalid(
			"delegated operations require a versioned kit whose policy store names its schema (storage.policyStore.schema)",
		);
	if (options.teams !== undefined) invalid("delegated operations do not support teams yet");
	const operations = given.operations;
	if (!Array.isArray(operations) || operations.length === 0)
		invalid("delegated.operations must list at least one operation");
	for (const operation of operations)
		if (typeof operation !== "string" || !DELEGATED_OPERATIONS.has(operation))
			invalid(`delegated.operations names an unknown operation: ${String(operation)}`);
	if (new Set(operations).size !== operations.length)
		invalid("delegated.operations lists an operation twice");
	const resourceType = given.resourceType;
	const descriptors = options.descriptors as Record<string, PostgresTableDescriptor | undefined>;
	if (typeof resourceType !== "string" || !Object.hasOwn(descriptors, resourceType))
		invalid("delegated.resourceType must be a resource type of this kit");
	const table = descriptors[resourceType]?.table;
	if (!Array.isArray(table) || table.length !== 2)
		invalid(
			`delegated operations need descriptors.${resourceType}.table schema-qualified as [schema, table]`,
		);
	for (const [name, value] of [
		["receivingAudience", given.receivingAudience],
		["environmentId", given.environmentId],
		["authorityEpoch", given.authorityEpoch],
		["attempts.application", given.attempts?.application],
		["attempts.authoritySet", given.attempts?.authoritySet],
	] as const)
		if (!opaque(value)) invalid(`delegated.${name} is required: a 1 to 128 character string`);
	const attempts = given.attempts;
	if (typeof attempts.source?.admitLease !== "function")
		invalid("delegated.attempts.source must be a RestoreEpochAuthority");
	const now = attempts.now ?? Date.now;
	if (typeof now !== "function") invalid("delegated.attempts.now must be a function");
	if (given.resolveAnchor !== undefined && typeof given.resolveAnchor !== "function")
		invalid("delegated.resolveAnchor must be a function");
	// Every ancestor type without a descriptor needs the application's anchor.
	const resources = options.definition.policy.resources as Readonly<
		Record<string, { readonly parent?: unknown } | undefined>
	>;
	let parent = resources[resourceType]?.parent;
	for (let depth = 0; typeof parent === "string" && depth < 64; depth += 1) {
		if (!Object.hasOwn(descriptors, parent) && given.resolveAnchor === undefined)
			invalid(
				`delegated.resolveAnchor is required: the policy gives ${resourceType} the ancestor type "${parent}", which has no descriptor in this kit`,
			);
		parent = resources[parent]?.parent;
	}
	let service: DelegationGrantService;
	try {
		// Both fail closed on a weak or malformed key, model, registry or audience.
		createDelegatedAttemptSealer({
			key: attempts.key,
			source: attempts.source,
			authority: undefined as never,
			now,
		});
		service = createDelegationGrantService({
			model: given.model,
			registry: given.registry,
			receivingAudience: given.receivingAudience,
			listingCursorKey,
		});
	} catch (cause) {
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			`delegated is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
	return Object.freeze({
		operations: Object.freeze([...operations]),
		resourceType,
		service,
		environmentId: given.environmentId,
		authorityEpoch: given.authorityEpoch,
		attempts: Object.freeze({
			key: attempts.key,
			application: attempts.application,
			authoritySet: attempts.authoritySet,
			source: attempts.source,
			now,
		}),
		resolveAnchor: given.resolveAnchor,
	});
}

/** Internal: the delegation-grant cleanup of each kit that serves delegated operations. */
const DELEGATION_CLEANUP = new WeakMap<
	object,
	(
		tenantId: string,
		userId: string,
	) => Promise<{ readonly revoked: number; readonly memberActive: boolean }>
>();

/**
 * Internal (not a package export): revoke every live delegation grant in which `userId` is the
 * represented subject, the issuer or the delegate in `tenantId`, unless they are a member again.
 * `undefined` for a kit without delegated operations.
 */
export function kitDelegationCleanup(kit: AnyBetterAuthSharingKit) {
	return DELEGATION_CLEANUP.get(kit);
}

/**
 * Build the Sharing kit for one Better Auth deployment, before `betterAuth()` is called. Nothing
 * here needs the `auth` object. Construction order: Better Auth directory, identity (with teams),
 * transaction fences, one storage adapter per descriptor, Sharing (static or versioned), the shared
 * server core, then the migration plan, schema registration and policy label. The result is frozen
 * and registered so `rolebook(kit)` accepts only kits built here. Nothing here runs DDL.
 */
export async function createBetterAuthSharing<const TResources extends BetterAuthSharingResources>(
	options: CreateBetterAuthSharingOptions<TResources>,
): Promise<BetterAuthSharingKit<TResources>> {
	if (
		typeof options === "object" &&
		options !== null &&
		typeof options.storage === "object" &&
		options.storage !== null &&
		"authBinding" in options.storage
	)
		invalid(
			ormBindingInternals((options.storage as { readonly authBinding?: unknown }).authBinding)
				?.labels.kind === "prisma"
				? "a Prisma auth binding goes to createPrismaBetterAuthSharing() from @rolebook/better-auth/prisma"
				: "a Drizzle auth binding goes to createDrizzleBetterAuthSharing() from @rolebook/better-auth/drizzle",
		);
	return buildBetterAuthSharing(options, undefined);
}

/** The ORM arm of a kit: the binding's private state and the pool read once by its factory. */
export interface OrmArm {
	readonly internals: OrmBindingInternals;
	readonly pool: object;
}

/**
 * Internal (not a package export): the kit construction behind `createBetterAuthSharing()`,
 * `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()`. With `ormArm`,
 * `options.storage` is the PostgreSQL storage that factory froze (its captured pool and the
 * executor it built over that pool).
 */
export async function buildBetterAuthSharing<const TResources extends BetterAuthSharingResources>(
	options: CreateBetterAuthSharingOptions<TResources>,
	ormArm: OrmArm | undefined,
): Promise<BetterAuthSharingKit<TResources>> {
	if (typeof options !== "object" || options === null) invalid("options are required");
	const storage = options.storage;
	if (storage?.dialect !== "postgres" && storage?.dialect !== "sqlite")
		invalid('storage.dialect must be "postgres" or "sqlite"');
	const orm = ormArm?.internals;
	const storagePool = storage.dialect === "postgres" ? storage.pool : storage.database;
	if (typeof storagePool !== "object" || storagePool === null)
		invalid("storage must name the database object passed to betterAuth({ database })");
	if (
		storage.dialect === "postgres" &&
		(typeof storage.executor?.query !== "function" ||
			typeof storage.executor.transaction !== "function")
	)
		invalid("storage.executor must be a Rolebook SQL executor over the same pool");
	// With an ORM binding, Better Auth's `database` is the binding's adapter, not the pool.
	const database: object = orm?.database ?? storagePool;
	const tables = orm?.tables ?? resolveTables(options.betterAuthTables);
	if (storage.dialect === "sqlite" && tables.schema !== undefined)
		invalid("betterAuthTables.schema is PostgreSQL only");
	if (options.teams !== undefined && options.teams.enabled !== true)
		invalid("teams must be { enabled: true } or omitted");
	const teams = options.teams?.enabled === true;
	if (teams && storage.dialect !== "postgres")
		throw new RolebookConfigurationError(
			"TEAMS_REQUIRE_POSTGRES",
			"team fences exist for PostgreSQL only",
		);
	const listingCursorKey = captureListingKey(options.listingCursorKey);
	const delegated = captureDelegated(
		options as unknown as CreateBetterAuthSharingOptions,
		ormArm,
		listingCursorKey,
	);
	const resourceTypes = Object.keys(options.definition?.resources ?? {});
	if (resourceTypes.length === 0) invalid("definition.resources must name at least one resource");
	for (const type of resourceTypes) {
		const descriptor = (options.descriptors as Record<string, { resourceType?: unknown }>)[type];
		if (descriptor?.resourceType !== type)
			invalid(`descriptors.${type} must be the table descriptor of resource type "${type}"`);
	}
	const reporter = options.onInternalError ?? defaultReporter;
	if (typeof reporter !== "function") invalid("onInternalError must be a function");

	// SQLite: verify the raw Better Auth connection's file and policy, then open Rolebook's own
	// worker connections to that file. Nothing here writes or runs DDL.
	const sqliteFile = storage.dialect === "sqlite" ? await openSqlite(storage) : undefined;
	const postgresStorage: PostgresStorage | undefined =
		storage.dialect === "postgres" ? storage : undefined;
	const executor = postgresStorage?.executor ?? sqliteFile?.executor;
	// Teams is an optional peer, loaded and validated here only when enabled (a missing or malformed
	// peer is a construction error, never a silently team-less kit).
	const kitTeams: KitTeams | undefined = teams
		? await loadKitTeams({
				...(tables.schema === undefined ? {} : { schema: tables.schema }),
				...(options.betterAuthTables?.team === undefined
					? {}
					: { teamTable: options.betterAuthTables.team }),
				...(options.betterAuthTables?.teamMember === undefined
					? {}
					: { teamMemberTable: options.betterAuthTables.teamMember }),
			})
		: undefined;
	// 1 and 2. Directory and identity over Better Auth's member and user rows (and, with teams, its
	// team rows), through the kit's executor. Every member lookup names the organization and the
	// user. The same resolution, bound to a strict page's transaction, is the page identity.
	const kitIdentity = createKitIdentity({
		executor: executor as unknown as QueryExecutor,
		tables,
		dialect: storage.dialect,
		...(options.mapWorkspaceAssignments === undefined
			? {}
			: { mapWorkspaceAssignments: options.mapWorkspaceAssignments }),
		...(kitTeams === undefined ? {} : { teams: kitTeams }),
	});
	const identity: TenantIdentityAdapter = kitIdentity.identity;
	const pageIdentity: PageIdentity = Object.freeze({
		source: identity,
		resolver: kitIdentity.resolver,
	});
	let kitRef: object | undefined;
	const memberCheckSql =
		storage.dialect === "postgres"
			? `SELECT 1 FROM ${quotedTable(tables, tables.member)} WHERE ${quote(tables.memberOrganizationId)} = $1 AND ${quote(tables.memberUserId)} = $2 LIMIT 1`
			: `SELECT 1 FROM ${quotedTable(tables, tables.member)} WHERE ${quote(tables.memberOrganizationId)} = ? AND ${quote(tables.memberUserId)} = ? LIMIT 1`;
	const hasOrganizationMember = async (tenantId: string, userId: string): Promise<boolean> => {
		const { rows } = await (executor as unknown as QueryExecutor).query(memberCheckSql, [
			tenantId,
			userId,
		]);
		return rows.length > 0;
	};
	const lockMemberTableSql = `LOCK TABLE ${quotedTable(tables, tables.member)} IN SHARE MODE`;
	const beforeMutationSnapshot = async (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}): Promise<void> => {
		const guard = MEMBER_REMOVAL_GUARD.getStore();
		if (guard !== undefined && guard.kit === kitRef && guard.tenantId === input.tenantId) {
			// Acquire SHARE on `member` inside `applyMutation`'s own SERIALIZABLE transaction BEFORE
			// any snapshot-taking query executes: single pool connection (safe on max: 1 pools), lock
			// owned by the mutation transaction itself, and conflicts with concurrent
			// INSERT/UPDATE/DELETE (`ROW EXCLUSIVE`) on `member`.
			await input.executor.query(lockMemberTableSql);
			// Prove PostgreSQL has not yet taken a transaction snapshot (FirstSnapshotSet === false).
			// Unlike `SET TRANSACTION ISOLATION LEVEL` (which PostgreSQL skips when unchanged),
			// `SET TRANSACTION NOT DEFERRABLE` checks `FirstSnapshotSet` unconditionally and rejects
			// with SQLSTATE 25001 if a custom executor ran any snapshot-taking query (e.g.,
			// `SELECT set_config(...)`) after BEGIN and before invoking our callback.
			await input.executor.query("SET TRANSACTION NOT DEFERRABLE");
		}
	};
	const guardAbsence = async (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}): Promise<boolean> => {
		const guard = MEMBER_REMOVAL_GUARD.getStore();
		if (guard === undefined || guard.kit !== kitRef || guard.tenantId !== input.tenantId)
			return true;
		guard.memberActive = false;
		const { rows } = await input.executor.query(memberCheckSql, [guard.tenantId, guard.userId]);
		if (rows.length > 0) {
			guard.memberActive = true;
			return false;
		}
		return true;
	};
	// 3 and 4. Fences and storage adapters for the dialect, each given the page identity.
	const constructed =
		postgresStorage !== undefined
			? await buildPostgres(
					options as unknown as CreateBetterAuthSharingOptions,
					postgresStorage,
					tables,
					kitTeams,
					pageIdentity,
					guardAbsence,
					beforeMutationSnapshot,
					delegated,
				)
			: await buildSqlite(
					options as unknown as CreateBetterAuthSharingOptions,
					sqliteFile as SqliteFile,
					tables,
					pageIdentity,
					guardAbsence,
				);
	// ORM binding: prove the shared database and the identity schema now, and again before any DDL.
	const built: Built =
		orm === undefined ? constructed : await guardOrm(constructed, orm, ormArm?.pool as object);
	const resources: Record<string, SharingResourceConfiguration> = {};
	for (const type of resourceTypes) {
		const configuration = options.definition.resources[type] as BetterAuthSharingResource;
		resources[type] = { ...configuration, adapter: built.adapters[type] as SharingAdapter };
	}
	const definition = defineSharing({ policy: options.definition.policy, resources });
	const shared = {
		definition,
		identity,
		invitationTokens: options.invitationTokens,
		listingCursorKey,
		...(options.inspection === undefined ? {} : { inspection: options.inspection }),
		...options.sharingOptions,
	} as CreateSharingOptions<SharingResourceConfigurations>;
	// 5–7, static: Sharing, the shared server core (decoding, dispatch and error mapping live only
	// there), then the frozen kit with its migration plan, schema registration and readiness.
	if (built.policyStore === undefined) {
		const sharing = createSharing(shared);
		const version = options.definition.policy.version;
		const kit: BetterAuthSharingKit<TResources> = Object.freeze({
			dialect: storage.dialect,
			sharing,
			database,
			core: buildCore(sharing),
			migrations: built.migrations,
			schema: built.schema,
			policyLabel: () => `static:${version}`,
			adapters: Object.freeze({
				...built.adapters,
			}) as BetterAuthSharingKit<TResources>["adapters"],
			ready: hooked(() => kit, built.ready),
			close: built.close,
			onInternalError: reporter,
		});
		// 8. Register.
		kitRef = kit;
		KITS.add(kit);
		if (orm !== undefined) ORM_KITS.set(kit, orm);
		BINDINGS.set(kit, {
			sharingIdentity: shared.identity,
			pageIdentity,
			hasOrganizationMember,
		});
		LIFECYCLE.set(kit, {
			versioned: false,
			state: () => (built.closed() ? "closed" : "ready"),
		});
		return kit;
	}
	// 5–7, versioned (PostgreSQL policy store): a structural kit in state `pending`. Nothing here
	// reads, seeds or migrates the policy store; `migrations.apply()` is the only transition to
	// `ready`.
	const store = built.policyStore;
	let state: KitState = "pending";
	let active:
		| {
				readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
				readonly core: SharingCore;
				readonly label: () => string;
				readonly writer?: ReturnType<typeof createPostgresProtectedWriteAdapter>;
		  }
		| undefined;
	let applying: Promise<void> | undefined;
	const current = () => {
		if (state === "closed") throw kitClosedError();
		if (state !== "ready" || active === undefined) throw migrationsPendingError();
		return active;
	};
	const initialize = async (): Promise<void> => {
		// The existing idempotent policy-store and resource steps, then (once) versioned Sharing.
		await built.migrations.apply();
		if (state === "closed") throw kitClosedError();
		if (state === "ready") return;
		const versioned = await createVersionedSharing({
			...shared,
			policyStore: store.store,
			...store.options,
		});
		const served =
			delegated === undefined || built.delegated === undefined
				? undefined
				: await serveDelegated(delegated, built.delegated, versioned);
		const core = served === undefined ? buildCore(versioned) : routeDelegated(versioned, served);
		const label = () => {
			const policy = versioned.current();
			return `${policy.generation}:${policy.digest ?? "none"}`;
		};
		// A close while initializing is terminal: nothing is published.
		if (state !== "initializing") throw kitClosedError();
		// One synchronous publication of Sharing, core and label.
		active = Object.freeze({
			sharing: versioned,
			core,
			label,
			...(served === undefined ? {} : { writer: served.writer }),
		});
		state = "ready";
	};
	const apply = (): Promise<void> => {
		if (state === "closed") return Promise.reject(kitClosedError());
		if (applying !== undefined) return applying;
		if (state === "pending") state = "initializing";
		const attempt = initialize().then(
			() => {
				applying = undefined;
			},
			(error: unknown) => {
				applying = undefined;
				// A failed initialization publishes nothing and returns to pending (unless closed).
				if (state === "initializing") state = "pending";
				// An apply that was in flight when the kit closed answers KIT_CLOSED (cause kept).
				if (state === "closed" && !(error instanceof RolebookConfigurationError)) {
					const closed = kitClosedError();
					(closed as { cause?: unknown }).cause = error;
					throw closed;
				}
				throw error;
			},
		);
		applying = attempt;
		return attempt;
	};
	const kit = Object.freeze({
		dialect: storage.dialect,
		get sharing() {
			return current().sharing;
		},
		database,
		get core() {
			return current().core;
		},
		...(delegated === undefined
			? {}
			: {
					delegated: Object.freeze({
						operations: delegated.operations,
						forScope: (scope: TenantContext): BetterAuthDelegatedWriter => {
							const writer = (
								current().writer as ReturnType<typeof createPostgresProtectedWriteAdapter>
							).forScope(scope);
							return Object.freeze({
								resolveOutcome: (handle: DelegatedAttemptHandle) => writer.resolveOutcome(handle),
								resolveOutcomeForIntent: (handle: DelegatedAttemptHandle, intent: unknown) =>
									writer.resolveOutcomeForIntent(handle, intent),
							});
						},
					}),
				}),
		migrations: Object.freeze({ ...built.migrations, apply }),
		schema: built.schema,
		policyLabel: () => current().label(),
		adapters: Object.freeze({ ...built.adapters }) as BetterAuthSharingKit<TResources>["adapters"],
		ready: hooked(
			() => kit,
			(): Promise<boolean> => (state === "ready" ? built.ready() : Promise.resolve(false)),
		),
		close: async (): Promise<void> => {
			state = "closed";
			await built.close();
		},
		onInternalError: reporter,
	}) as BetterAuthSharingKit<TResources>;
	// 8. Register.
	kitRef = kit;
	KITS.add(kit);
	if (orm !== undefined) ORM_KITS.set(kit, orm);
	BINDINGS.set(kit, {
		sharingIdentity: shared.identity,
		pageIdentity,
		hasOrganizationMember,
	});
	LIFECYCLE.set(kit, { versioned: true, state: () => state });
	if (built.delegated !== undefined) DELEGATION_CLEANUP.set(kit, built.delegated.cleanup);
	return kit;

	function buildCore(
		sharing:
			| ResourceSharing<SharingResourceConfigurations>
			| VersionedResourceSharing<SharingResourceConfigurations>,
		delegatedDispatch?: DelegatedDispatchHandler,
	): SharingCore {
		return createSharingCore({
			sharing,
			...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
			onInternalError: reporter,
			...(delegatedDispatch === undefined ? {} : { delegatedDispatch }),
		});
	}

	/**
	 * Two cores over one Sharing instance: the enabled delegated operations go to the core with the
	 * fenced dispatch, everything else (direct operations, and delegated operations left out of the
	 * allowlist, which answer `404 UNKNOWN_OPERATION` after authentication) to the core without it.
	 */
	function routeDelegated(
		sharing: VersionedResourceSharing<SharingResourceConfigurations>,
		served: ServedDelegated,
	): SharingCore {
		const plain = buildCore(sharing);
		const withDispatch = buildCore(sharing, served.dispatch);
		const enabled = new Set(
			(delegated as DelegatedConfig).operations.map(
				(operation) => `sharing.delegated.${operation}`,
			),
		);
		return Object.freeze({
			inspectionEnabled: plain.inspectionEnabled,
			maxBodyBytes: plain.maxBodyBytes,
			run: (input: Parameters<SharingCore["run"]>[0]) =>
				enabled.has(input.operation) ? withDispatch.run(input) : plain.run(input),
		});
	}
}

/** The strict listing identity given to every adapter: the kit's identity and its page resolver. */
interface PageIdentity {
	readonly source: TenantIdentityAdapter;
	readonly resolver: KitPageResolver;
}

/** The delegated dispatch handler `createSharingCore` accepts. */
type DelegatedDispatchHandler = NonNullable<SharingCoreOptions["delegatedDispatch"]>;

/** What `buildPostgres` prepared for delegated operations, before Sharing exists. */
interface BuiltDelegated {
	readonly adapter: PostgresSharingAdapter;
	readonly executor: ParameterizedSqlExecutor;
	readonly journalPrefix: string;
	/** The kit's guarded membership fence, the one every adapter of this kit uses. */
	readonly fence: (input: {
		readonly executor: ParameterizedSqlExecutor;
		readonly tenantId: string;
		readonly subjects: readonly ResourceRef[];
	}) => Promise<boolean>;
	readonly identity: import("@rolebook/sharing-postgres").TransactionalTenantIdentityResolver;
	readonly resolveAnchor: (
		tx: SerializablePostgresTransaction,
		tenantId: string,
		ref: ResourceRef,
	) => Promise<{ readonly incarnationId: string } | undefined>;
	readonly cleanup: (
		tenantId: string,
		userId: string,
	) => Promise<{ readonly revoked: number; readonly memberActive: boolean }>;
}

interface ServedDelegated {
	readonly writer: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	readonly dispatch: DelegatedDispatchHandler;
}

/** Thrown inside an operation's transaction when the actor is not a member: answered REFUSED. */
class NotAMember extends Error {}

/**
 * The protected writer over the kit's own adapter, Sharing, identity and grant store, and the
 * delegated dispatch with the kit's membership fence first in every operation's transaction:
 * before grant discovery in a strict check (`loadCheck`), and before any grant row in the five
 * grant operations (`grantSession`). `resolveOutcome` is fenced by the writer itself, through the
 * same adapter fence, before either journal. A writer the options cannot build (an executor that
 * is not `createPgExecutor(pool)`, for example) is `INVALID_OPTIONS`.
 */
async function serveDelegated(
	config: DelegatedConfig,
	built: BuiltDelegated,
	sharing: VersionedResourceSharing<SharingResourceConfigurations>,
): Promise<ServedDelegated> {
	const pg = await import("@rolebook/sharing-postgres");
	const { createDelegatedDispatch } = await import("@rolebook/server");
	let writer: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	let base: ReturnType<
		ReturnType<typeof createPostgresProtectedWriteAdapter>["delegatedDispatchOptions"]
	>;
	try {
		writer = pg.createPostgresProtectedWriteAdapter({
			adapter: built.adapter,
			sharing,
			identity: built.identity,
			environmentId: config.environmentId,
			authorityEpoch: config.authorityEpoch,
			journalPrefix: built.journalPrefix,
			delegatedWriteAuthority: { service: config.service, resolveAnchor: built.resolveAnchor },
			delegatedAttempts: config.attempts,
		});
		base = writer.delegatedDispatchOptions();
	} catch (cause) {
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			"delegated operations could not be served: storage.executor must be createPgExecutor(pool) over the Better Auth pool",
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
	const member = async (tx: ParameterizedSqlExecutor, context: TenantContext) =>
		(await built.fence({ executor: tx, tenantId: context.tenantId, subjects: [context.actor] })) ===
		true;
	const dispatch: DelegatedDispatchHandler = async (operation, context, input, report) => {
		const refused = new NotAMember("The actor is not a member of the organization");
		let fenced = false;
		const run = createDelegatedDispatch({
			...base,
			async grantSession(tx) {
				if (!(await member(tx, context))) {
					fenced = true;
					throw refused;
				}
				return base.grantSession(tx);
			},
			async loadCheck(tx, scope, resource) {
				return (await member(tx, scope)) ? base.loadCheck(tx, scope, resource) : undefined;
			},
		});
		const answer = await run(operation, context, input, (error) => {
			if (error !== refused) report?.(error);
		});
		return fenced ? { ok: false, code: "REFUSED" } : answer;
	};
	return { writer, dispatch };
}

interface Built {
	readonly adapters: Record<string, StorageAdapter>;
	readonly migrations: RolebookMigrationPlan;
	readonly schema: Readonly<Record<string, DisabledModel>>;
	readonly ready: () => Promise<boolean>;
	readonly close: () => Promise<void>;
	/** Synchronous: whether `close()` has been called (always false on PostgreSQL). */
	readonly closed: () => boolean;
	readonly policyStore?: {
		readonly store: import("@rolebook/sharing").PolicyStore;
		readonly options: Record<string, unknown>;
	};
	readonly delegated?: BuiltDelegated;
}

/**
 * An ORM arm's guarantees around a built PostgreSQL kit: no relation the Rolebook migrations create
 * is named like a relation of the ORM's schema, the same-database proof and the identity-schema
 * checks now, and both again immediately before `migrations.apply()` runs any DDL, on the same
 * captured pool the DDL then runs through, all within one startup budget. Nothing here writes.
 */
async function guardOrm(built: Built, orm: OrmBindingInternals, pool: object): Promise<Built> {
	assertNoRelationCollision(migrationRelations(built.migrations.steps), orm);
	// One startup budget for the same-database proof and every catalog and model check.
	const prove = (): Promise<void> => proveOrmStartup(pool as never, orm);
	await prove();
	const apply = built.migrations.apply;
	return {
		...built,
		migrations: Object.freeze({
			...built.migrations,
			apply: async (): Promise<void> => {
				await prove();
				await apply();
			},
		}),
	};
}

/** Better Auth schema entries: every Rolebook table, registered so Better Auth never creates it. */
function registerTables(names: Iterable<string>): Readonly<Record<string, DisabledModel>> {
	const schema: Record<string, DisabledModel> = {};
	for (const name of names) {
		schema[`rolebook_${name}`] = Object.freeze({
			modelName: name,
			fields: Object.freeze({}) as Record<string, never>,
			disableMigration: true as const,
		});
	}
	return Object.freeze(schema);
}

function plan(
	dialect: "postgres" | "sqlite",
	steps: readonly RolebookMigrationStep[],
	apply: () => Promise<void>,
	rollback: (dropAudit: boolean) => readonly RolebookRollbackStep[],
): RolebookMigrationPlan {
	const frozen = Object.freeze(
		steps.map((step) =>
			Object.freeze({
				name: step.name,
				sql: step.sql,
				...(step.relations === undefined ? {} : { relations: step.relations }),
			}),
		),
	);
	return Object.freeze({
		dialect,
		steps: frozen,
		compile: () => frozen.map((step) => `-- ${step.name}\n${step.sql.trim()};`).join("\n\n"),
		apply,
		rollback: (o?: { readonly dropAudit?: boolean }) =>
			Object.freeze(rollback(o?.dropAudit === true).map((step) => Object.freeze({ ...step }))),
	});
}

async function buildPostgres(
	options: CreateBetterAuthSharingOptions,
	storage: PostgresStorage,
	tables: ResolvedBetterAuthTables,
	teams: KitTeams | undefined,
	pageIdentity: PageIdentity,
	guardAbsence: (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}) => Promise<boolean>,
	beforeMutationSnapshot: (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}) => Promise<void>,
	delegated: DelegatedConfig | undefined,
): Promise<Built> {
	const pg = await import("@rolebook/sharing-postgres");
	// The public executor type is a structural copy (src/storage-types.ts); the backend's branded
	// transaction type is compile-time only, and the object is the application's own executor.
	const executor = storage.executor as unknown as ParameterizedSqlExecutor;
	const memberTable = qualified(tables, tables.member);
	const eligibility = pg.createPostgresMembershipEligibilityFence({
		table: memberTable,
		tenantColumn: tables.memberOrganizationId,
		subjectIdColumn: tables.memberUserId,
	});
	const facts =
		options.mapWorkspaceAssignments === undefined
			? undefined
			: pg.createPostgresWorkspaceRoleAuthorizationFactFence({
					table: memberTable,
					tenantColumn: tables.memberOrganizationId,
					subjectIdColumn: tables.memberUserId,
					factType: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
					memberIdColumn: tables.memberId,
					roleColumn: tables.memberRole,
				});
	const recipient = pg.createPostgresEmailInvitationRecipientFence({
		membershipTable: memberTable,
		membershipTenantColumn: tables.memberOrganizationId,
		membershipSubjectIdColumn: tables.memberUserId,
		userTable: qualified(tables, tables.user),
		userIdColumn: tables.userId,
		userEmailColumn: tables.userEmail,
		userEmailVerifiedColumn: tables.userEmailVerified,
	});
	let lockEligibleSubjects = eligibility;
	// The protected writer behind delegated operations requires a fact fence; with no mapped
	// workspace assignments there are no facts, and this fence confirms the empty set.
	let revalidateAuthorizationFacts =
		facts ??
		(delegated === undefined
			? undefined
			: pg.createPostgresWorkspaceRoleAuthorizationFactFence({
					table: memberTable,
					tenantColumn: tables.memberOrganizationId,
					subjectIdColumn: tables.memberUserId,
					factType: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
					memberIdColumn: tables.memberId,
					roleColumn: tables.memberRole,
				}));
	// Without teams the membership fence carries its own read-only equivalent for strict pages.
	let readEligibleSubjects: ReturnType<typeof createPostgresTeamPageEligibility> | undefined;
	if (teams !== undefined) {
		const fences = teams.createBetterAuthTeamFences({
			eligibility,
			...(facts === undefined ? {} : { authorizationFacts: facts }),
			...teams.tableOptions,
		});
		lockEligibleSubjects = fences.lockEligibleSubjects as typeof eligibility;
		revalidateAuthorizationFacts = fences.revalidateAuthorizationFacts as typeof facts;
		readEligibleSubjects = createPostgresTeamPageEligibility(
			tables,
			options.betterAuthTables?.team ?? "team",
		);
	}
	const policy = storage.policyStore;
	const policyPrefix = policy?.tablePrefix ?? "rolebook";
	const fencePolicy =
		policy === undefined
			? undefined
			: pg.createPostgresPolicyFence({
					tablePrefix: policyPrefix,
					...(policy.schema === undefined ? {} : { schema: policy.schema }),
				});
	const given = Object.entries(options.descriptors) as [string, PostgresResourceDescriptor][];
	// Delegated: the resource type's descriptor gains the grant store, under a prefix derived from
	// its own sharing prefix, in its own (explicit) schema; the protected-write journal likewise.
	let naming:
		| {
				readonly schema: string;
				readonly delegation: ReturnType<typeof pg.postgresDelegationTables>;
				readonly delegationPrefix: string;
				readonly journalPrefix: string;
				readonly journal: readonly string[];
				readonly steps: readonly RolebookMigrationStep[];
		  }
		| undefined;
	if (delegated !== undefined) {
		const own = options.descriptors[delegated.resourceType] as PostgresResourceDescriptor;
		const delegationPrefix = `${own.sharingTablePrefix}_rolebook`;
		const journalPrefix = `${own.sharingTablePrefix}_rolebook_protected`;
		try {
			const schema = (own.table as readonly string[])[0] as string;
			naming = {
				schema,
				delegation: pg.postgresDelegationTables(delegationPrefix),
				delegationPrefix,
				journalPrefix,
				journal: ["receipt_v1", "outbox_v1", "dead_v1", "actions_v1"].map(
					(suffix) => `${journalPrefix}_${suffix}`,
				),
				steps: [
					...pg.createPostgresDecisionEventMigrations({ tablePrefix: delegationPrefix, schema }),
					...pg.createProtectedWriteMigrations({ tablePrefix: journalPrefix }),
				],
			};
		} catch (cause) {
			const error = new RolebookConfigurationError(
				"INVALID_OPTIONS",
				`descriptors.${delegated.resourceType}.sharingTablePrefix is too long for the delegated tables`,
			);
			(error as { cause?: unknown }).cause = cause;
			throw error;
		}
	}
	const descriptors: [string, PostgresResourceDescriptor][] = given.map(([type, descriptor]) =>
		naming !== undefined && type === delegated?.resourceType
			? [type, { ...descriptor, delegation: { tablePrefix: naming.delegationPrefix } }]
			: [type, descriptor],
	);
	const adapters: Record<string, StorageAdapter> = {};
	const names = new Set<string>();
	const baseLockEligibleSubjects = lockEligibleSubjects;
	const guardedLockEligibleSubjects: typeof lockEligibleSubjects = async (input) => {
		if ((await baseLockEligibleSubjects(input)) !== true) return false;
		return guardAbsence({
			executor: input.executor as unknown as QueryExecutor,
			tenantId: input.tenantId,
		});
	};
	const pageEligibility = readEligibleSubjects ?? createMemberPageEligibility(tables, "postgres");
	for (const [type, descriptor] of descriptors) {
		adapters[type] = pg.createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: guardedLockEligibleSubjects,
			beforeMutationSnapshot: (input) =>
				beforeMutationSnapshot({
					executor: input.executor as unknown as QueryExecutor,
					tenantId: input.tenantId,
				}),
			readEligibleSubjects: pageEligibility as never,
			lockInvitationRecipient: recipient,
			...(revalidateAuthorizationFacts === undefined ? {} : { revalidateAuthorizationFacts }),
			...(fencePolicy === undefined ? {} : { fencePolicy }),
			pageIdentity: pageIdentity as never,
		});
		for (const name of Object.values(pg.sharingTables(descriptor))) names.add(name);
	}
	if (policy !== undefined)
		for (const name of Object.values(pg.policyStoreTables(policyPrefix))) names.add(name);
	// Delegated: the grant store's tables (schema-qualified for the readiness probe) and the journal.
	const delegatedTables =
		naming === undefined
			? []
			: [
					naming.delegation.grant,
					naming.delegation.outcome,
					naming.delegation.audit,
					naming.delegation.writeIdempotency,
					naming.delegation.decisionEvent,
				];
	if (naming !== undefined)
		for (const name of [...delegatedTables, ...naming.journal]) names.add(name);
	const steps: RolebookMigrationStep[] = [
		...(policy === undefined ? [] : pg.createPolicyStoreMigrations({ tablePrefix: policyPrefix })),
		...descriptors.flatMap(([, descriptor]) => pg.createResourceSharingMigrations(descriptor)),
		...(naming?.steps ?? []),
	];
	const migrations = plan(
		"postgres",
		steps,
		() => pg.applyPostgresMigrations(executor, steps),
		(dropAudit) => [
			...(naming === undefined ? [] : delegatedRollback(naming, dropAudit)),
			...descriptors.flatMap(([, descriptor]) =>
				pg.createResourceSharingRollbackMigrations(descriptor, { dropAudit }),
			),
			...(policy === undefined
				? []
				: pg.createPolicyStoreRollbackMigrations({ tablePrefix: policyPrefix })),
		],
	);
	const qualifiedDelegation = new Set(delegatedTables);
	const tableList = [...names].map((name) =>
		naming !== undefined && qualifiedDelegation.has(name)
			? `${quote(naming.schema)}.${quote(name)}`
			: quote(name),
	);
	const ready = async (): Promise<boolean> => {
		for (const name of tableList) {
			const { rows } = await executor.query<{ readonly present?: unknown }>(
				"SELECT to_regclass($1::text) IS NOT NULL AS present",
				[name],
			);
			if (rows[0]?.present !== true) return false;
		}
		return true;
	};
	const store =
		policy === undefined
			? undefined
			: {
					store: pg.createPostgresPolicyStore({
						executor,
						tablePrefix: policyPrefix,
						...(policy.schema === undefined ? {} : { schema: policy.schema }),
					}),
					options: {
						...(policy.seed === undefined ? {} : { seed: policy.seed }),
						...(policy.refreshIntervalMs === undefined
							? {}
							: { refreshIntervalMs: policy.refreshIntervalMs }),
						...(policy.maxStalenessMs === undefined
							? {}
							: { maxStalenessMs: policy.maxStalenessMs }),
					},
				};
	return {
		adapters,
		migrations,
		schema: registerTables(names),
		ready,
		close: async () => {},
		closed: () => false,
		...(store === undefined ? {} : { policyStore: store }),
		...(delegated === undefined || naming === undefined
			? {}
			: {
					delegated: delegatedParts(
						pg,
						delegated,
						naming,
						adapters[delegated.resourceType] as PostgresSharingAdapter,
						executor,
						guardedLockEligibleSubjects,
						pageIdentity,
						tables,
						descriptors,
					),
				}),
	};
}

/**
 * Rollback of the delegated tables, before the resource tables: the grant store's live tables. The
 * evidence (grant audit, decision events) and the protected-write journal, whose outbox, quarantine
 * and action history reference its receipts, go only with `dropAudit`, dependents first.
 */
function delegatedRollback(
	naming: {
		readonly schema: string;
		readonly delegation: {
			readonly [K in "grant" | "outcome" | "audit" | "writeIdempotency" | "decisionEvent"]: string;
		};
		readonly journal: readonly string[];
	},
	dropAudit: boolean,
): RolebookRollbackStep[] {
	const inSchema = (name: string) => `${quote(naming.schema)}.${quote(name)}`;
	const [receipt, outbox, dead, actions] = naming.journal as [string, string, string, string];
	const steps: [string, string, string][] = [
		[naming.delegation.grant, inSchema(naming.delegation.grant), "Delegation grants are removed."],
		[
			naming.delegation.outcome,
			inSchema(naming.delegation.outcome),
			"Delegated attempt outcomes are removed; sealed attempt handles no longer resolve.",
		],
		[
			naming.delegation.writeIdempotency,
			inSchema(naming.delegation.writeIdempotency),
			"Grant write replay protection is removed.",
		],
	];
	if (dropAudit)
		steps.push(
			[
				naming.delegation.audit,
				inSchema(naming.delegation.audit),
				"Delegation audit history is permanently removed; export it before running this step.",
			],
			[
				naming.delegation.decisionEvent,
				inSchema(naming.delegation.decisionEvent),
				"Delegated decision events are permanently removed; export them before running this step.",
			],
			[actions, quote(actions), "Protected-write operator history is permanently removed."],
			[dead, quote(dead), "Quarantined protected-write events are removed."],
			[outbox, quote(outbox), "Undelivered protected-write events are removed."],
			[
				receipt,
				quote(receipt),
				"Protected-write receipts are removed; a retried write can no longer replay its receipt.",
			],
		);
	return steps.map(([name, table, dataLoss]) => ({
		name: `${name}:drop`,
		sql: `DROP TABLE IF EXISTS ${table};`,
		dataLoss,
	}));
}

/**
 * The parts of delegated operations that exist before Sharing: the kit's identity bound to one
 * transaction, the live incarnation of a resource (the kit's owner rows, else the application's
 * anchor), and the grant cleanup after a member removal.
 */
function delegatedParts(
	pg: typeof import("@rolebook/sharing-postgres"),
	config: DelegatedConfig,
	naming: {
		readonly schema: string;
		readonly delegation: { readonly grant: string };
		readonly journalPrefix: string;
	},
	adapter: PostgresSharingAdapter,
	executor: ParameterizedSqlExecutor,
	fence: BuiltDelegated["fence"],
	pageIdentity: PageIdentity,
	tables: ResolvedBetterAuthTables,
	descriptors: readonly [string, PostgresResourceDescriptor][],
): BuiltDelegated {
	const owners = new Map(
		descriptors.map(([type, descriptor]) => [type, quote(pg.sharingTables(descriptor).owner)]),
	);
	const anchor = config.resolveAnchor;
	const resolveAnchor: BuiltDelegated["resolveAnchor"] = async (tx, tenantId, ref) => {
		const owner = owners.get(ref.type);
		const live =
			owner !== undefined
				? (
						await tx.query<{ readonly incarnation_id?: unknown }>(
							`SELECT incarnation_id FROM ${owner} WHERE tenant_id = $1 AND resource_id = $2`,
							[tenantId, ref.id],
						)
					).rows[0]?.incarnation_id
				: (
						await anchor?.({
							executor: tx as unknown as PostgresSqlExecutor,
							tenantId,
							resource: Object.freeze({ type: ref.type, id: ref.id }),
						})
					)?.incarnationId;
		return typeof live === "string" && live.length > 0 ? { incarnationId: live } : undefined;
	};
	const identity: BuiltDelegated["identity"] = {
		resolvePrincipalInTransaction: (input) =>
			pageIdentity.resolver.resolveQueryPrincipalInTransaction({
				executor: input.executor as unknown as QueryExecutor,
				tenantId: input.tenantId,
				subject: input.subject,
				evaluatedAt: new Date().toISOString(),
			}),
	};
	const store = adapter.delegation as NonNullable<PostgresSharingAdapter["delegation"]>;
	const grantTable = `${quote(naming.schema)}.${quote(naming.delegation.grant)}`;
	const memberTable = quotedTable(tables, tables.member);
	const involved = `tenant_id = $1 AND revoked_at IS NULL AND ((root_subject_type = 'user' AND root_subject_id = $2) OR (issuer_type = 'user' AND issuer_id = $2) OR (delegate_type = 'user' AND delegate_id = $2))`;
	const cleanup: BuiltDelegated["cleanup"] = (tenantId, userId) =>
		pg.withSerializableRetry(executor, async (tx) => {
			// Before any snapshot: SHARE on the member table, so a re-add waits for this transaction,
			// and NOT DEFERRABLE fails (25001) if anything took a snapshot first.
			await tx.query(`LOCK TABLE ${memberTable} IN SHARE MODE`);
			await tx.query("SET TRANSACTION NOT DEFERRABLE");
			const present = await tx.query(
				`SELECT 1 FROM ${memberTable} WHERE ${quote(tables.memberOrganizationId)} = $1 AND ${quote(tables.memberUserId)} = $2 LIMIT 1`,
				[tenantId, userId],
			);
			if (present.rows.length > 0) return { revoked: 0, memberActive: true };
			const session = await store.grantSession(tx);
			const count = async () =>
				Number(
					(
						await tx.query<{ readonly n?: unknown }>(
							`SELECT count(*)::int AS n FROM ${grantTable} WHERE ${involved}`,
							[tenantId, userId],
						)
					).rows[0]?.n ?? 0,
				);
			const before = await count();
			const failed: string[] = [];
			for (let round = 0; round <= before; round += 1) {
				// Shallowest first: revoking a root sweeps its subtree.
				const next = (
					await tx.query<{
						readonly id: string;
						readonly issuer_type: string;
						readonly issuer_id: string;
					}>(
						`SELECT id, issuer_type, issuer_id FROM ${grantTable} WHERE ${involved} AND NOT (id = ANY($3::text[])) ORDER BY depth, id LIMIT 1`,
						[tenantId, userId, failed],
					)
				).rows[0];
				if (next === undefined) break;
				// As the grant's issuer, whom the grant model always allows to revoke it.
				const result = await config.service.revoke({
					session,
					tenantId,
					trustedActor: { type: next.issuer_type, id: next.issuer_id },
					dispatch: { mode: "direct" },
					grantId: next.id,
				});
				if (!result.ok) failed.push(next.id);
			}
			if (failed.length > 0)
				throw new Error(`Delegation grant cleanup refused ${failed.length} grant(s)`);
			return { revoked: before - (await count()), memberActive: false };
		});
	return {
		adapter,
		executor,
		journalPrefix: naming.journalPrefix,
		fence: fence as BuiltDelegated["fence"],
		identity,
		resolveAnchor,
		cleanup,
	};
}

interface SqliteFile {
	readonly raw: BunSqliteRawDatabase;
	readonly file: string;
	readonly executor: import("@rolebook/sharing-sqlite/bun-query").SqliteQueryExecutor;
}

/**
 * Verify the raw Better Auth database (canonical main file, connection policy), then create the
 * kit-owned Rolebook worker executor over that file. The raw connection is only read.
 */
async function openSqlite(storage: SqliteStorage): Promise<SqliteFile> {
	const file = verifySqliteFile(storage.database);
	verifySqliteConnectionPolicy(storage.database);
	const maxConnections = storage.maxConnections ?? 4;
	if (!Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 32)
		invalid("storage.maxConnections must be an integer from 1 to 32");
	const { createBunSqliteQueryExecutor } = await import("@rolebook/sharing-sqlite/bun-query");
	const executor = createBunSqliteQueryExecutor({ filename: file, maxConnections });
	return { raw: storage.database, file, executor };
}

async function buildSqlite(
	options: CreateBetterAuthSharingOptions,
	sqliteFile: SqliteFile,
	tables: ResolvedBetterAuthTables,
	pageIdentity: PageIdentity,
	guardAbsence: (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}) => Promise<boolean>,
): Promise<Built> {
	const sqlite = await import("@rolebook/sharing-sqlite");
	const executor: ParameterizedSqliteExecutor = sqliteFile.executor;
	let closed: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closed ??= sqliteFile.executor.close();
		return closed;
	};
	/** The Rolebook connections are open and still open the verified file. */
	const sameFile = async (): Promise<boolean> =>
		closed === undefined && (await workerMainFile(sqliteFile.executor)) === sqliteFile.file;
	const eligibility = sqlite.createSqliteMembershipEligibilityFence({
		table: tables.member,
		tenantColumn: tables.memberOrganizationId,
		subjectIdColumn: tables.memberUserId,
	});
	const facts =
		options.mapWorkspaceAssignments === undefined
			? undefined
			: sqlite.createSqliteWorkspaceRoleAuthorizationFactFence({
					table: tables.member,
					tenantColumn: tables.memberOrganizationId,
					subjectIdColumn: tables.memberUserId,
					factType: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
					memberIdColumn: tables.memberId,
					roleColumn: tables.memberRole,
				});
	const recipient = sqlite.createSqliteEmailInvitationRecipientFence({
		membershipTable: tables.member,
		membershipTenantColumn: tables.memberOrganizationId,
		membershipSubjectIdColumn: tables.memberUserId,
		userTable: tables.user,
		userIdColumn: tables.userId,
		userEmailColumn: tables.userEmail,
		userEmailVerifiedColumn: tables.userEmailVerified,
	});
	const descriptors = Object.entries(options.descriptors) as [string, SqliteResourceDescriptor][];
	const adapters: Record<string, StorageAdapter> = {};
	const names = new Set<string>();
	const guards: [string, string][] = [];
	const guardedEligibility: typeof eligibility = async (input) => {
		if ((await eligibility(input)) !== true) return false;
		return guardAbsence({
			executor: input.executor as unknown as QueryExecutor,
			tenantId: input.tenantId,
		});
	};
	const pageEligibility = createMemberPageEligibility(tables, "sqlite");
	for (const [type, descriptor] of descriptors) {
		adapters[type] = sqlite.createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: guardedEligibility,
			readEligibleSubjects: pageEligibility as never,
			lockInvitationRecipient: recipient,
			...(facts === undefined ? {} : { revalidateAuthorizationFacts: facts }),
			pageIdentity: pageIdentity as never,
		});
		for (const name of Object.values(sqlite.sharingTables(descriptor))) names.add(name);
		guards.push(
			[`${descriptor.sharingTablePrefix}_rolebook_key_guard`, descriptor.table],
			[`${descriptor.sharingTablePrefix}_rolebook_delete_cleanup`, descriptor.table],
		);
	}
	const steps = descriptors.flatMap(([, descriptor]) =>
		sqlite.createResourceSharingMigrations(descriptor),
	);
	const migrations = plan(
		"sqlite",
		steps,
		async () => {
			// Explicit and reviewed: re-verify both connections before any DDL.
			verifySqliteFile(sqliteFile.raw);
			verifySqliteConnectionPolicy(sqliteFile.raw);
			if (!(await sameFile()))
				throw new RolebookConfigurationError(
					"SQLITE_FILE_IDENTITY",
					"the Rolebook connections do not open the verified database file",
				);
			for (const [, descriptor] of descriptors)
				await sqlite.applyResourceSharingMigrations(executor, descriptor);
		},
		(dropAudit) =>
			descriptors.flatMap(([, descriptor]) =>
				sqlite.createResourceSharingRollbackMigrations(descriptor, { dropAudit }),
			),
	);
	const tableList = [...names];
	const ready = async (): Promise<boolean> => {
		if (!(await sameFile())) return false;
		for (const name of tableList) {
			const { rows } = await executor.query(
				"SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = ?",
				[name],
			);
			if (rows.length !== 1) return false;
		}
		for (const [name, table] of guards) {
			const { rows } = await executor.query(
				"SELECT 1 AS present FROM main.sqlite_master WHERE type = 'trigger' AND name = ? AND tbl_name = ?",
				[name, table],
			);
			if (rows.length !== 1) return false;
		}
		return true;
	};
	return {
		adapters,
		migrations,
		schema: registerTables(names),
		ready,
		close,
		closed: () => closed !== undefined,
	};
}
