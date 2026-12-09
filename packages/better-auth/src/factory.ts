import { AsyncLocalStorage } from "node:async_hooks";
import type { RolebookPolicy } from "@rolebook/core";
import { createSharingCore, type SharingCore } from "@rolebook/server/core";
import {
	type CreateSharingOptions,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type InvitationTokenProtector,
	type ResourceSharing,
	type SharingAdapter,
	type SharingResourceConfiguration,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
	type BetterAuthIdentityAdapterOptions,
} from "@rolebook/sharing-better-auth";
import type {
	ParameterizedSqlExecutor,
	PostgresResourceDescriptor,
	PostgresSharingAdapter,
} from "@rolebook/sharing-postgres";
import type {
	ParameterizedSqliteExecutor,
	SqliteResourceDescriptor,
	SqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import type { QueryExecutor } from "./directory.js";
import {
	type DrizzleBindingInternals,
	type DrizzlePostgresAuthBinding,
	drizzleBindingInternals,
} from "./drizzle-binding.js";
import {
	assertNoTableCollision,
	proveSameDatabase,
	verifyIdentitySchema,
} from "./drizzle-proof.js";
import { kitClosedError, migrationsPendingError, RolebookConfigurationError } from "./errors.js";
import { createKitIdentity, type KitPageResolver } from "./identity.js";
import { type KitTeams, loadKitTeams } from "./optional-teams.js";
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
	/** Only with Drizzle: see `DrizzlePostgresStorage`. */
	readonly authBinding?: never;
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

/**
 * PostgreSQL storage for a Better Auth on Drizzle. `authBinding` comes from
 * `createDrizzlePostgresAuthBinding()` (`@rolebook/better-auth/drizzle`) and its `database` is what
 * `betterAuth({ database })` receives. `pool` is a `pg` pool to the same database: the kit builds its
 * own executor over it (`createPgExecutor(pool)`), so there is no `executor` option. At construction
 * and again before any migration DDL the kit proves that the Drizzle handle and `pool` reach the same
 * database (`DATABASE_MISMATCH`) and that the Drizzle schema, the live catalog and the pool role agree
 * about Better Auth's user and member tables (`IDENTITY_SCHEMA_MISMATCH`).
 */
export interface DrizzlePostgresStorage {
	readonly dialect: "postgres";
	readonly pool: object;
	readonly authBinding: DrizzlePostgresAuthBinding;
	readonly executor?: never;
	readonly policyStore?: PostgresStorage["policyStore"];
}

export type BetterAuthSharingStorage = PostgresStorage | DrizzlePostgresStorage | SqliteStorage;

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
	 * The pool or database object, or with Drizzle the binding's adapter; `rolebook(kit)` requires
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
}

/**
 * A kit of any resource set. A kit's Sharing type is invariant in its resources, so code that
 * accepts every kit (the plugin, `removeMemberAccess`, the helpers) takes this.
 */
// oxlint-disable-next-line typescript/no-explicit-any
export type AnyBetterAuthSharingKit = BetterAuthSharingKit<any>;

const KITS = new WeakSet<object>();

/** Internal: the Drizzle binding of each kit built on the Drizzle storage arm. */
const DRIZZLE_KITS = new WeakMap<object, DrizzleBindingInternals>();

/** Internal (not a package export): the kit's Drizzle binding, if it was built on Drizzle. */
export function kitDrizzleBinding(
	kit: AnyBetterAuthSharingKit,
): DrizzleBindingInternals | undefined {
	return DRIZZLE_KITS.get(kit);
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
	if (typeof options !== "object" || options === null) invalid("options are required");
	const storage = options.storage;
	if (storage?.dialect !== "postgres" && storage?.dialect !== "sqlite")
		invalid('storage.dialect must be "postgres" or "sqlite"');
	const bindingValue = (storage as { readonly authBinding?: unknown }).authBinding;
	const drizzle = bindingValue === undefined ? undefined : drizzleBindingInternals(bindingValue);
	if (bindingValue !== undefined && drizzle === undefined)
		throw new RolebookConfigurationError(
			"ADAPTER_UNSUPPORTED",
			"storage.authBinding must be a binding createDrizzlePostgresAuthBinding() returned",
		);
	if (drizzle !== undefined && storage.dialect !== "postgres")
		throw new RolebookConfigurationError(
			"ADAPTER_UNSUPPORTED",
			'a Drizzle auth binding is PostgreSQL only: storage.dialect must be "postgres"',
		);
	const storagePool = storage.dialect === "postgres" ? storage.pool : storage.database;
	if (typeof storagePool !== "object" || storagePool === null)
		invalid("storage must name the database object passed to betterAuth({ database })");
	if (drizzle !== undefined) {
		if ((storage as { readonly executor?: unknown }).executor !== undefined)
			invalid("with storage.authBinding the kit builds its own executor over storage.pool");
		if (typeof (storagePool as { readonly connect?: unknown }).connect !== "function")
			invalid("storage.pool must be a pg pool to the database Better Auth's Drizzle db uses");
		if (options.betterAuthTables !== undefined)
			invalid("with storage.authBinding the Better Auth tables come from the Drizzle schema");
		if (options.teams !== undefined) invalid("teams are not supported with a Drizzle auth binding");
	} else if (
		storage.dialect === "postgres" &&
		(typeof storage.executor?.query !== "function" ||
			typeof storage.executor.transaction !== "function")
	)
		invalid("storage.executor must be a Rolebook SQL executor over the same pool");
	// With Drizzle, Better Auth's `database` is the binding's adapter, not the pool.
	const database: object = drizzle?.database ?? storagePool;
	const tables = drizzle?.tables ?? resolveTables(options.betterAuthTables);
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
	// Drizzle: the kit's own checked executor over the pool, exactly as `createPgExecutor(pool)`.
	const postgresStorage: PostgresStorage | undefined =
		storage.dialect !== "postgres"
			? undefined
			: drizzle === undefined
				? (storage as PostgresStorage)
				: {
						dialect: "postgres",
						pool: storage.pool,
						executor: (await import("@rolebook/sharing-postgres")).createPgExecutor(
							storage.pool as never,
						) as unknown as PostgresSqlExecutor,
						...(storage.policyStore === undefined ? {} : { policyStore: storage.policyStore }),
					};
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
					options as CreateBetterAuthSharingOptions,
					postgresStorage,
					tables,
					kitTeams,
					pageIdentity,
					guardAbsence,
					beforeMutationSnapshot,
				)
			: await buildSqlite(
					options as CreateBetterAuthSharingOptions,
					sqliteFile as SqliteFile,
					tables,
					pageIdentity,
					guardAbsence,
				);
	// Drizzle: prove the shared database and the identity schema now, and again before any DDL.
	const built: Built =
		drizzle === undefined
			? constructed
			: await guardDrizzle(constructed, drizzle, storagePool, executor as unknown as QueryExecutor);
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
		if (drizzle !== undefined) DRIZZLE_KITS.set(kit, drizzle);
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
		const core = buildCore(versioned);
		const label = () => {
			const policy = versioned.current();
			return `${policy.generation}:${policy.digest ?? "none"}`;
		};
		// A close while initializing is terminal: nothing is published.
		if (state !== "initializing") throw kitClosedError();
		// One synchronous publication of Sharing, core and label.
		active = Object.freeze({ sharing: versioned, core, label });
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
	if (drizzle !== undefined) DRIZZLE_KITS.set(kit, drizzle);
	BINDINGS.set(kit, {
		sharingIdentity: shared.identity,
		pageIdentity,
		hasOrganizationMember,
	});
	LIFECYCLE.set(kit, { versioned: true, state: () => state });
	return kit;

	function buildCore(
		sharing:
			| ResourceSharing<SharingResourceConfigurations>
			| VersionedResourceSharing<SharingResourceConfigurations>,
	): SharingCore {
		return createSharingCore({
			sharing,
			...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
			onInternalError: reporter,
		});
	}
}

/** The strict listing identity given to every adapter: the kit's identity and its page resolver. */
interface PageIdentity {
	readonly source: TenantIdentityAdapter;
	readonly resolver: KitPageResolver;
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
}

/**
 * The Drizzle arm's guarantees around a built PostgreSQL kit: no Rolebook table named like a table
 * of the Drizzle schema, the same-database proof and the identity-schema checks now, and the proof
 * and checks again immediately before `migrations.apply()` runs any DDL. Nothing here writes.
 */
async function guardDrizzle(
	built: Built,
	drizzle: DrizzleBindingInternals,
	pool: object,
	executor: QueryExecutor,
): Promise<Built> {
	assertNoTableCollision(
		Object.values(built.schema).map((model) => model.modelName),
		drizzle,
	);
	const prove = async (): Promise<void> => {
		await proveSameDatabase(pool as never, drizzle);
		await verifyIdentitySchema((sql, values) => executor.query(sql, values as never), drizzle);
	};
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
		steps.map((step) => Object.freeze({ name: step.name, sql: step.sql })),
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
	let revalidateAuthorizationFacts = facts;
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
	const descriptors = Object.entries(options.descriptors) as [string, PostgresResourceDescriptor][];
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
	const steps: RolebookMigrationStep[] = [
		...(policy === undefined ? [] : pg.createPolicyStoreMigrations({ tablePrefix: policyPrefix })),
		...descriptors.flatMap(([, descriptor]) => pg.createResourceSharingMigrations(descriptor)),
	];
	const migrations = plan(
		"postgres",
		steps,
		() => pg.applyPostgresMigrations(executor, steps),
		(dropAudit) => [
			...descriptors.flatMap(([, descriptor]) =>
				pg.createResourceSharingRollbackMigrations(descriptor, { dropAudit }),
			),
			...(policy === undefined
				? []
				: pg.createPolicyStoreRollbackMigrations({ tablePrefix: policyPrefix })),
		],
	);
	const tableList = [...names];
	const ready = async (): Promise<boolean> => {
		for (const name of tableList) {
			const { rows } = await executor.query<{ readonly present?: unknown }>(
				"SELECT to_regclass($1::text) IS NOT NULL AS present",
				[`"${name}"`],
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
