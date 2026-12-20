import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { definePolicy, type ResourceRef, type RolebookPolicy } from "@rolebook/core";
import {
	createSharingCore,
	type SharingCore,
	type SharingCoreOptions,
} from "@rolebook/server/core";
import {
	type CreateSharingOptions,
	createDelegationGrantService,
	createSharing,
	createVersionedSharing,
	type DelegationFactRegistry,
	type DelegationGrantModel,
	type DelegationGrantService,
	defineSharing,
	type InvitationTokenProtector,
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
import {
	type OrmBindingInternals,
	ormBindingDatabaseKind,
	ormBindingInternals,
} from "./orm-binding.js";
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
import {
	assertOrganizationOnlyOptions,
	assertOrganizationOnlySnapshot,
	boundTenancyMode,
	captureTenancyOptions,
} from "./tenancy-options.js";
import { tenancyOrmDatabaseOf, tenancyOrmOf } from "./tenancy-orm.js";
import type {
	PostgresBoundOptions as CreatePostgresTenancyBetterAuthSharingOptions,
	Single as BetterAuthSingleTenancy,
	SqliteBoundOptions as CreateSqliteTenancyBetterAuthSharingOptions,
	SqliteTable as BetterAuthSqliteMembershipTableTenancy,
	Table as BetterAuthMembershipTableTenancy,
} from "./tenancy-types.js";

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

/**
 * The delegated operations `delegated.operations` may enable, by their short name. The seventh,
 * `resolveOutcome`, is not available through the plugin yet: nothing in a Better Auth deployment
 * seals an attempt the kit could recover.
 */
export type BetterAuthDelegatedOperation =
	| "check"
	| "issueRoot"
	| "issueChild"
	| "narrow"
	| "revoke"
	| "listGrants";

const DELEGATED_OPERATIONS: ReadonlySet<string> = new Set<BetterAuthDelegatedOperation>([
	"check",
	"issueRoot",
	"issueChild",
	"narrow",
	"revoke",
	"listGrants",
]);

/**
 * Delegated authority over HTTP (`sharing.delegated.*`). PostgreSQL on Better Auth's built-in
 * Kysely database only, with a versioned kit (`storage.policyStore`) and without teams.
 * `receivingAudience`, like the kit's `listingCursorKey`, must be the same on every instance and
 * across restarts: grants and grant cursors are bound to them.
 */
export interface BetterAuthDelegatedOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> {
	/**
	 * The operations to serve, at least one. Every `sharing.delegated.*` path is routed; one left out
	 * answers `404 UNKNOWN_OPERATION`.
	 */
	readonly operations: readonly BetterAuthDelegatedOperation[];
	/** The resource type delegated checks are about. Its descriptor's table is schema-qualified. */
	readonly resourceType: keyof TResources & string;
	readonly model: DelegationGrantModel;
	readonly registry: DelegationFactRegistry;
	/** The audience grants must name to be honored here. */
	readonly receivingAudience: string;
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

/** `kit.delegated`: present only when `delegated` was given. */
export interface BetterAuthDelegatedKit {
	readonly operations: readonly BetterAuthDelegatedOperation[];
}

export interface CreateBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> {
	/**
	 * Omit it, or name the default explicitly: the tenant is the session's active Better Auth
	 * organization. `single` and `membership-table` kits take their own option types
	 * (`CreatePostgresTenancyBetterAuthSharingOptions`, `CreateSqliteTenancyBetterAuthSharingOptions`).
	 */
	readonly tenancy?: {
		readonly mode: "organization";
		activation?: never;
		lifecycle?: never;
		runtimeRole?: never;
	};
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

/**
 * How a kit selects the tenant of a request: `"organization"` (the session's active Better Auth
 * organization, the default), `"single"` (one fixed tenant) or `"membership-table"` (an
 * application membership table).
 */
export type BetterAuthTenancyMode = "organization" | "single" | "membership-table";

declare const tenancyModeBrand: unique symbol;

/**
 * Internal (not a root export): the required, declaration-only mode marker of a `single` or
 * `membership-table` kit. No runtime property exists; the kit's mode is decided by the registry.
 */
export type BoundTenancyMarker<TMode extends "single" | "membership-table"> = {
	readonly [tenancyModeBrand]: TMode;
};

export interface BetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
	TMode extends BetterAuthTenancyMode = "organization",
> {
	/**
	 * Declaration only (no runtime property): the kit's tenancy mode. Optional, so an organization
	 * kit written before tenancy modes existed keeps its shape; `single` and `membership-table` kits
	 * carry it as a required marker.
	 */
	readonly [tenancyModeBrand]?: TMode;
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
	 * connections still open the verified file). Bound kits also verify their activation marker.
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
export type AnyBetterAuthSharingKit = BetterAuthSharingKit<any, any>;

/** A kit whose tenant is the session's active Better Auth organization. */
export type OrganizationBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = BetterAuthSharingKit<TResources, "organization">;

/** A kit with one fixed tenant (`tenancy: { mode: "single" }`). */
export type SingleTenancyBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = BetterAuthSharingKit<TResources, "single"> & BoundTenancyMarker<"single">;

/** A kit whose tenants come from an application membership table. */
export type MembershipTableBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = BetterAuthSharingKit<TResources, "membership-table"> & BoundTenancyMarker<"membership-table">;

/** A `single` or `membership-table` kit. */
export type BoundBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
	TMode extends "single" | "membership-table" = "single" | "membership-table",
> = BetterAuthSharingKit<TResources, TMode> & BoundTenancyMarker<TMode>;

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
		/** The Better Auth tables and columns the kit's fences and identity read. */
		readonly tables: ResolvedBetterAuthTables;
	}
>();

/** Internal (not a package export): the Better Auth tables and columns the kit reads. */
export function kitBetterAuthTables(kit: AnyBetterAuthSharingKit): ResolvedBetterAuthTables {
	const binding = BINDINGS.get(kit);
	if (binding === undefined)
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"kit was not created by createBetterAuthSharing()",
		);
	return binding.tables;
}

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
	/** Set when a revocation transaction found Better Auth's tables resolved to other relations. */
	relationMismatch: BetterAuthRelationMismatchError | undefined;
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
	const guard: MemberRemovalAbsenceGuard = {
		kit,
		tenantId,
		userId,
		memberActive: false,
		relationMismatch: undefined,
	};
	let value: T;
	try {
		value = await MEMBER_REMOVAL_GUARD.run(guard, work);
	} catch (error) {
		// A relation mismatch found inside the transaction is the answer, whatever wrapped it.
		throw guard.relationMismatch ?? error;
	}
	// Sharing may answer a failed transaction as a result rather than throw: the mismatch still wins.
	if (guard.relationMismatch !== undefined) throw guard.relationMismatch;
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

/**
 * Internal (not a package export): the one registered-auth classifier, shared by the factory guards
 * and the bound kit's Better Auth database check (`tenancy-kit.ts`). `"organization"` names an
 * organization ORM auth binding or its database, `"tenancy"` a bound tenancy ORM binding or its
 * database (an organization registration wins, so a binding is never both), `"adapter"` any other
 * Better Auth adapter (a function or an adapter object), and `"direct"` everything else: a pool or a
 * raw database for Better Auth's built-in Kysely adapter. I/O-free; nothing is called or enumerated.
 */
export function classifyRegisteredAuth(
	value: unknown,
): "organization" | "tenancy" | "adapter" | "direct" {
	if (ormBindingInternals(value) !== undefined || ormBindingDatabaseKind(value) !== undefined)
		return "organization";
	if (tenancyOrmOf(value) !== undefined || tenancyOrmDatabaseOf(value) !== undefined)
		return "tenancy";
	return typeof value === "function" ||
		(typeof value === "object" && value !== null && "updateMany" in value)
		? "adapter"
		: "direct";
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

/** More keys than this is not a rotation list; refused before reading its entries. */
const MAX_LISTING_KEYS = 1024;

/**
 * A private copy of a `Uint8Array` key's bytes. Only a genuine `Uint8Array` (any realm or subclass)
 * is accepted, recognised by its internal slots (`util.types.isUint8Array`), so a Proxy is refused
 * without any of its traps running; the copy is `new Uint8Array(value)`, which reads the bytes
 * through those slots and never consults a subclass's species constructor. `undefined` when the
 * value is not one, or its buffer is detached.
 */
function copyKeyBytes(value: unknown): Uint8Array | undefined {
	if (!types.isUint8Array(value)) return undefined;
	try {
		return new Uint8Array(value);
	} catch {
		return undefined;
	}
}

/**
 * `listingCursorKey`, read once and copied: a string as is, a `Uint8Array` as a fresh copy of its
 * bytes (copyKeyBytes), a list as a frozen dense copy of its entries. Only the copy is handed to
 * Sharing, so the key that was checked is the key that seals and opens cursors, and a caller that
 * mutates its key or list afterwards changes nothing.
 *
 * `strict` (a kit with `delegated`): each list entry must be an own data property, read through its
 * property descriptor, so a getter is refused without being invoked, and so is a hole. Without
 * `delegated` the list is read as `@rolebook/better-auth` 1.1.0 read it, with ordinary property
 * reads (a getter runs once, and its value is used).
 */
function captureListingKey(
	key: unknown,
	strict: boolean,
): CreateBetterAuthSharingOptions["listingCursorKey"] {
	const refuse = (): never =>
		invalid("listingCursorKey is required: a key or a non-empty ordered list of keys");
	const one = (value: unknown): string | Uint8Array => {
		if (typeof value === "string" && value.length > 0) return value;
		return copyKeyBytes(value) ?? refuse();
	};
	if (!Array.isArray(key)) return one(key);
	const length = strict ? ownData(key, "length", "listingCursorKey") : key.length;
	if (typeof length !== "number" || length === 0 || length > MAX_LISTING_KEYS) return refuse();
	const copy: (string | Uint8Array)[] = [];
	for (let index = 0; index < length; index += 1) {
		if (!strict) {
			// One ordinary read per entry; a hole reads as undefined and is refused.
			copy.push(one((key as readonly unknown[])[index]));
			continue;
		}
		// One property descriptor per index: the density check and the value are the same read.
		const entry = Object.getOwnPropertyDescriptor(key, index);
		if (entry === undefined) invalid("listingCursorKey must be a dense list");
		if (!("value" in entry)) invalid(`listingCursorKey.${index} must be a data property`);
		copy.push(one(entry.value));
	}
	return Object.freeze(copy);
}

/**
 * An own data property, read without invoking a getter. Absent is `undefined`; an accessor or an
 * inherited property is refused, since its value could change between two reads.
 */
function ownData(target: object, key: string, where: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (descriptor === undefined) {
		if (key in target) invalid(`${where}.${key} must be an own data property`);
		return undefined;
	}
	if (!("value" in descriptor)) invalid(`${where}.${key} must be a data property`);
	return descriptor.value;
}

/** A thrown value as text, for a message; a value that cannot be formatted is named as such. */
function thrownText(thrown: unknown): string {
	try {
		return thrown instanceof Error ? String(thrown.message) : String(thrown);
	} catch {
		return "a value that could not be formatted";
	}
}

/** Whether a thrown value is a configuration error; a value that cannot be inspected is not. */
function isConfigurationError(thrown: unknown): thrown is RolebookConfigurationError {
	try {
		return thrown instanceof RolebookConfigurationError;
	} catch {
		return false;
	}
}

/**
 * Run `read` over caller-supplied options: a configuration error passes through, and any other throw
 * (a Proxy trap, a revoked Proxy) is `INVALID_OPTIONS` with the error as its cause.
 */
function readingOptions<T>(read: () => T): T {
	try {
		return read();
	} catch (cause) {
		if (isConfigurationError(cause)) throw cause;
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			`options could not be read: ${thrownText(cause)}`,
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
}

/** Keys a captured record never carries: each could reach a prototype or a constructor. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The one capture rule of the delegated path for a caller-supplied record (an option object, a
 * descriptor, a resource configuration and its nested records): it must be an object whose prototype
 * is `Object.prototype` or `null` (not an array, a class instance or `null`), and every own key a
 * string naming an enumerable data property. Each property is read once through its descriptor, so
 * an accessor is refused without being invoked; `__proto__`, `constructor` and `prototype` are
 * refused as keys. The copy is a frozen null-prototype record, so no key of the caller's can give it
 * a prototype or any property the caller did not own. Every refusal is `INVALID_OPTIONS`.
 */
function captureOwnData(
	value: unknown,
	where: string,
	/** Descriptors already read from `value` (by key), each used instead of a second read. */
	known?: ReadonlyMap<string, PropertyDescriptor | undefined>,
): Readonly<Record<string, unknown>> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		invalid(`${where} must be a plain object`);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		invalid(`${where} must be a plain object`);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string") invalid(`${where} must have only string keys`);
		if (RESERVED_KEYS.has(key)) invalid(`${where}.${key} is a reserved key`);
		const field =
			known?.has(key) === true ? known.get(key) : Object.getOwnPropertyDescriptor(value, key);
		if (field === undefined) continue;
		if (!("value" in field)) invalid(`${where}.${key} must be a data property`);
		if (field.enumerable !== true) invalid(`${where}.${key} must be enumerable`);
		copy[key] = field.value;
	}
	return Object.freeze(copy);
}

/** A field of a captured record (captureOwnData): no prototype, so only the caller's own fields. */
function field(record: Readonly<Record<string, unknown>>, key: string): unknown {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** `storage.policyStore`, read once: every later use (store, fence, DDL, readiness) sees these. */
export interface CapturedPolicyStore {
	readonly tablePrefix: string;
	readonly schema?: string;
	readonly seed?: unknown;
	readonly refreshIntervalMs?: unknown;
	readonly maxStalenessMs?: unknown;
}

const POLICY_STORE_KEYS = [
	"tablePrefix",
	"schema",
	"seed",
	"refreshIntervalMs",
	"maxStalenessMs",
] as const;

/**
 * Capture `storage.policyStore` once, each field read once, so the store, the fence, the
 * migrations, the rollback and the readiness probe all see the same schema and prefix. The policy
 * store's own constructors validate the values.
 *
 * `strict` (a kit with `delegated`): `policyStore` and each field must be an own data property; a
 * getter could answer one schema or prefix when the store is built and another when the fence, the
 * migrations or the readiness probe are, so an accessor is refused without being invoked. Without
 * `delegated` they are read as `@rolebook/better-auth` 1.1.0 read them, with ordinary property reads
 * (a getter runs once, and its value is used everywhere).
 */
export function capturePolicyStore(
	storage: object,
	strict: boolean,
): CapturedPolicyStore | undefined {
	const given = strict
		? ownData(storage, "policyStore", "storage")
		: (storage as { readonly policyStore?: unknown }).policyStore;
	if (given === undefined) return undefined;
	if (typeof given !== "object" || given === null || Array.isArray(given))
		invalid("storage.policyStore must be an object");
	const own = strict ? captureOwnData(given, "storage.policyStore") : undefined;
	const read: Partial<Record<(typeof POLICY_STORE_KEYS)[number], unknown>> = {};
	for (const key of POLICY_STORE_KEYS) {
		const value =
			own !== undefined ? field(own, key) : (given as Readonly<Record<string, unknown>>)[key];
		if (value !== undefined) read[key] = value;
	}
	if (read.tablePrefix !== undefined && typeof read.tablePrefix !== "string")
		invalid("storage.policyStore.tablePrefix must be a string");
	if (read.schema !== undefined && typeof read.schema !== "string")
		invalid("storage.policyStore.schema must be a string");
	return Object.freeze({
		...read,
		tablePrefix: (read.tablePrefix as string | undefined) ?? "rolebook",
	}) as CapturedPolicyStore;
}

type RevokeOfAnyAudience =
	typeof import("@rolebook/sharing/internal/delegation").revokeDelegationGrantOfAnyAudience;

/**
 * Sharing 2's cross-audience cleanup entry, or `undefined` on Sharing 1.x, whose
 * `@rolebook/sharing/internal/delegation` lacks it. Loaded only for a kit with `delegated`, and read
 * as a property of the module: a static named import would fail to link on Sharing 1.x and refuse
 * the whole plugin, though only delegated operations need it.
 */
async function loadRevokeOfAnyAudience(): Promise<unknown> {
	const entry: { readonly [name: string]: unknown } =
		await import("@rolebook/sharing/internal/delegation");
	return entry.revokeDelegationGrantOfAnyAudience;
}

type ExecutorPoolPredicate =
	typeof import("@rolebook/sharing-postgres/internal/executor-identity").isPgExecutorForPool;

/**
 * Refuse (`INVALID_OPTIONS`) unless `executor` is the very object `createPgExecutor(pool)` returned
 * for exactly this `pool`. A copy, a wrapper, or a genuine executor of another pool is refused: its
 * membership fences and grant writes would run on another database than Better Auth's. The
 * predicate's entry point is loaded only here, for a kit with `delegated`, so the plugin without it
 * still works on a `@rolebook/sharing-postgres` that lacks the entry point.
 */
async function assertExecutorOfPool(executor: unknown, pool: unknown): Promise<void> {
	let predicate: unknown;
	try {
		const entry: { readonly [name: string]: unknown } =
			await import("@rolebook/sharing-postgres/internal/executor-identity");
		predicate = entry.isPgExecutorForPool;
	} catch (cause) {
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			"delegated operations need @rolebook/sharing-postgres 1.2.0 or later (the installed version cannot prove that storage.executor belongs to storage.pool)",
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
	if (typeof predicate !== "function")
		invalid(
			"delegated operations need @rolebook/sharing-postgres 1.2.0 or later (the installed version cannot prove that storage.executor belongs to storage.pool)",
		);
	if ((predicate as ExecutorPoolPredicate)(executor, pool) !== true)
		invalid(
			"delegated operations require storage.executor to be the very object createPgExecutor(pool) returns for storage.pool, the pool passed to betterAuth({ database })",
		);
}

/** The validated `delegated` option, with the grant service it names. */
interface DelegatedConfig {
	readonly operations: readonly BetterAuthDelegatedOperation[];
	readonly resourceType: string;
	/**
	 * The resource type's descriptor, captured once (captureDelegatedDescriptor). The adapter, the
	 * delegated table names, the migrations and the rollback are built from it alone.
	 */
	readonly descriptor: PostgresResourceDescriptor;
	/** The schema of `descriptor.table`, the delegated tables' schema. */
	readonly schema: string;
	readonly service: DelegationGrantService;
	readonly resolveAnchor: BetterAuthDelegatedOptions["resolveAnchor"];
	/** Sharing 2's cross-audience cleanup entry, read once when the kit was built. */
	readonly revokeOfAnyAudience: RevokeOfAnyAudience;
}

const DELEGATED_KEYS: ReadonlySet<string> = new Set([
	"operations",
	"resourceType",
	"model",
	"registry",
	"receivingAudience",
	"resolveAnchor",
]);

const opaque = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= 128;

/**
 * `delegated`, read once: the option itself, a dense copy of its operation list and each field, all
 * own data properties. Validation and the kit use only this snapshot, so a getter cannot answer one
 * audience or operation list when it is checked and another when the kit is built from it, and a
 * caller that mutates its options afterwards changes nothing.
 */
interface DelegatedInput {
	/** Every own enumerable string key of the option, for the unknown-key check. */
	readonly keys: readonly string[];
	readonly operations: unknown;
	readonly resourceType: unknown;
	readonly model: unknown;
	readonly registry: unknown;
	readonly receivingAudience: unknown;
	readonly resolveAnchor: unknown;
}

/** More entries than this cannot be a list of distinct known operations; refused before reading. */
const MAX_DELEGATED_OPERATIONS = 64;

/**
 * Capture the `delegated` option (the value of the factory's one read of it, captureStorage) and
 * its fields once, synchronously, before anything is awaited. A getter or an inherited property is
 * refused (`INVALID_OPTIONS`) without being invoked; a hole in `operations` is refused too.
 */
function captureDelegatedInput(option: unknown): DelegatedInput {
	const given = captureOwnData(option, "delegated");
	const keys = Object.keys(given);
	const read = (key: string) => field(given, key);
	const list = read("operations");
	let operations: unknown = list;
	if (Array.isArray(list)) {
		const length = ownData(list, "length", "delegated.operations");
		if (typeof length !== "number" || length > MAX_DELEGATED_OPERATIONS)
			invalid("delegated.operations lists more operations than exist");
		const copy: unknown[] = [];
		for (let index = 0; index < length; index += 1) {
			// One property descriptor per index: the density check and the value are the same read.
			const entry = Object.getOwnPropertyDescriptor(list, index);
			if (entry === undefined) invalid("delegated.operations must be a dense list");
			if (!("value" in entry)) invalid(`delegated.operations.${index} must be a data property`);
			copy.push(entry.value);
		}
		operations = Object.freeze(copy);
	}
	return Object.freeze({
		keys: Object.freeze(keys),
		operations,
		resourceType: read("resourceType"),
		model: read("model"),
		registry: read("registry"),
		receivingAudience: read("receivingAudience"),
		resolveAnchor: read("resolveAnchor"),
	});
}

/** More entries than this is not a list of column names; refused before reading. */
const MAX_DESCRIPTOR_LIST = 1024;

/**
 * A dense, frozen copy of an array of own data entries. A string (a table name) is returned as is,
 * `undefined` stays absent, and any other value is refused: an object that is not an array could
 * carry getters a later reader would invoke.
 */
function ownDataList(value: unknown, where: string): unknown {
	if (value === undefined || typeof value === "string") return value;
	if (!Array.isArray(value)) invalid(`${where} must be a list`);
	const length = ownData(value, "length", where);
	if (typeof length !== "number" || length > MAX_DESCRIPTOR_LIST)
		invalid(`${where} lists too many entries`);
	const copy: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		// One property descriptor per index: the density check and the value are the same read.
		const entry = Object.getOwnPropertyDescriptor(value, index);
		if (entry === undefined) invalid(`${where} must be a dense list`);
		if (!("value" in entry)) invalid(`${where}.${index} must be a data property`);
		copy.push(entry.value);
	}
	return Object.freeze(copy);
}

/** The nested records of a resource configuration a delegated kit copies before any await. */
const NESTED_RESOURCE_RECORDS = ["management", "actions", "memberRoles"] as const;

/**
 * The fields each nested descriptor record may have: `true` when required. Every field is a string.
 */
const NESTED_DESCRIPTOR_FIELDS = {
	hierarchyControl: { schema: true, prefix: false },
	governance: { tablePrefix: true },
	delegation: { tablePrefix: true, schema: false },
} as const satisfies Record<string, Record<string, boolean>>;

/**
 * A frozen copy of a nested descriptor record (`hierarchyControl`, `governance`, `delegation`), or
 * `undefined` when it is absent. Anything else must be a plain object: not an array, not `null`,
 * with `Object.prototype` or `null` as its prototype, and only own enumerable data properties under
 * the field names `@rolebook/sharing-postgres` defines for that record, each a string (an unknown
 * key, a missing required field or a non-string is refused). Every property is read once through
 * its descriptor, so a getter is refused without being invoked. The copy is a null-prototype record
 * holding only those named fields, so no key of the caller's (an own `__proto__` among them) can
 * give it a prototype or any other property.
 */
function ownDataRecord(
	value: unknown,
	where: string,
	fields: Readonly<Record<string, boolean>>,
): unknown {
	if (value === undefined) return undefined;
	const own = captureOwnData(value, where);
	const read = new Map<string, string>();
	for (const key of Object.keys(own)) {
		if (!Object.hasOwn(fields, key)) invalid(`${where}.${key} is not an option`);
		const entry = own[key];
		if (entry === undefined) continue;
		if (typeof entry !== "string") invalid(`${where}.${key} must be a string`);
		read.set(key, entry);
	}
	const copy: Record<string, string> = Object.create(null);
	for (const [key, required] of Object.entries(fields)) {
		const field = read.get(key);
		if (field === undefined) {
			if (required) invalid(`${where}.${key} is required`);
			continue;
		}
		copy[key] = field;
	}
	return Object.freeze(copy);
}

/**
 * The descriptor `delegated.resourceType` selects, read once, synchronously, before anything is
 * awaited: every field (and its table tuple, column list and nested options) an own data property,
 * copied into a frozen snapshot. A getter or an inherited field is refused (`INVALID_OPTIONS`)
 * without being invoked. Validation, the storage adapter, the delegated table names, the migrations
 * and the rollback all use only this snapshot, so they can never name different schemas.
 * `undefined` when the option names no descriptor of `descriptors` (validation refuses that later).
 */
function captureDelegatedDescriptor(
	descriptors: unknown,
	resourceType: unknown,
): PostgresResourceDescriptor | undefined {
	if (
		typeof descriptors !== "object" ||
		descriptors === null ||
		typeof resourceType !== "string" ||
		!Object.hasOwn(descriptors, resourceType)
	)
		return undefined;
	const given = ownData(descriptors, resourceType, "descriptors");
	if (typeof given !== "object" || given === null) return undefined;
	const where = `descriptors.${resourceType}`;
	// Every own field, under the one capture rule (captureOwnData); an absent field stays absent.
	const own = captureOwnData(given, where);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(own)) if (own[key] !== undefined) copy[key] = own[key];
	copy.table = ownDataList(copy.table, `${where}.table`);
	copy.resourceColumns = ownDataList(copy.resourceColumns, `${where}.resourceColumns`);
	if (copy.resourceColumns === undefined) delete copy.resourceColumns;
	for (const nested of ["hierarchyControl", "governance", "delegation"] as const) {
		copy[nested] = ownDataRecord(
			copy[nested],
			`${where}.${nested}`,
			NESTED_DESCRIPTOR_FIELDS[nested],
		);
		if (copy[nested] === undefined) delete copy[nested];
	}
	return Object.freeze(copy) as unknown as PostgresResourceDescriptor;
}

/**
 * Validate `delegated` before anything is opened: PostgreSQL on the built-in Kysely database, a
 * versioned kit, no teams, only known keys, a known non-empty allowlist without `resolveOutcome`, a
 * schema-qualified resource table, a well-formed receiving audience, and an anchor for every
 * ancestor without a descriptor. Runs after the definition and descriptors were validated. Every
 * refusal is `INVALID_OPTIONS`.
 */
function captureDelegated(
	read: {
		/** Each read once by the factory: the values the kit is built from. */
		readonly dialect: "postgres" | "sqlite";
		readonly teams: unknown;
		/** The descriptors, each entry read once (the selected one is its snapshot). */
		readonly descriptors: ReadonlyMap<string, unknown>;
		/** The canonical (frozen) policy's resources. */
		readonly policyResources: Readonly<Record<string, { readonly parent?: unknown } | undefined>>;
		/** The selected descriptor's snapshot (captureDelegatedDescriptor). */
		readonly descriptor: PostgresResourceDescriptor | undefined;
	},
	given: DelegatedInput | undefined,
	ormArm: OrmArm | undefined,
	listingCursorKey: CreateBetterAuthSharingOptions["listingCursorKey"],
	policyStore: CapturedPolicyStore | undefined,
	revokeOfAnyAudience: unknown,
): DelegatedConfig | undefined {
	if (given === undefined) return undefined;
	// Sharing before 2.0.0 has no audience-bound grant service and no cross-audience cleanup entry.
	// Never fall back to `service.revoke`: there it is not bound to the receiving audience.
	if (typeof revokeOfAnyAudience !== "function")
		invalid(
			"delegated operations need @rolebook/sharing 2.0.0 or later (the installed version does not bind delegation grant writes to the receiving audience)",
		);
	if (read.dialect !== "postgres" || ormArm !== undefined)
		invalid(
			"delegated operations are PostgreSQL-only for now: build the kit with createBetterAuthSharing() over Better Auth's built-in Kysely database on PostgreSQL (not SQLite, Drizzle or Prisma)",
		);
	if (typeof policyStore?.schema !== "string")
		invalid(
			"delegated operations require a versioned kit whose policy store names its schema (storage.policyStore.schema)",
		);
	if (read.teams !== undefined) invalid("delegated operations do not support teams yet");
	for (const key of given.keys)
		if (!DELEGATED_KEYS.has(key)) invalid(`delegated.${key} is not an option`);
	const operations = given.operations;
	if (!Array.isArray(operations) || operations.length === 0)
		invalid("delegated.operations must list at least one operation");
	for (const operation of operations) {
		if (operation === "resolveOutcome")
			invalid(
				"delegated.operations: resolveOutcome is not available through the Better Auth plugin yet (no delegated write in a Better Auth deployment seals an attempt it could recover)",
			);
		if (typeof operation !== "string" || !DELEGATED_OPERATIONS.has(operation))
			invalid(`delegated.operations names an unknown operation: ${String(operation)}`);
	}
	if (new Set(operations).size !== operations.length)
		invalid("delegated.operations lists an operation twice");
	const resourceType = given.resourceType;
	const descriptors = read.descriptors;
	if (typeof resourceType !== "string" || !descriptors.has(resourceType))
		invalid("delegated.resourceType must be a resource type of this kit");
	// Only the snapshot is read: its table tuple is a frozen copy of two own data entries.
	const descriptor = read.descriptor;
	const table = descriptor?.table;
	if (
		descriptor === undefined ||
		descriptor.resourceType !== resourceType ||
		!Array.isArray(table) ||
		table.length !== 2 ||
		typeof table[0] !== "string" ||
		typeof table[1] !== "string"
	)
		invalid(
			`delegated operations need descriptors.${resourceType}.table schema-qualified as [schema, table]`,
		);
	if (!opaque(given.receivingAudience))
		invalid("delegated.receivingAudience is required: a 1 to 128 character string");
	const resolveAnchor = given.resolveAnchor;
	if (resolveAnchor !== undefined && typeof resolveAnchor !== "function")
		invalid("delegated.resolveAnchor must be a function");
	// Every ancestor type without a descriptor needs the application's anchor.
	const resources = read.policyResources;
	let parent = resources[resourceType]?.parent;
	for (let depth = 0; typeof parent === "string" && depth < 64; depth += 1) {
		if (!descriptors.has(parent) && resolveAnchor === undefined)
			invalid(
				`delegated.resolveAnchor is required: the policy gives ${resourceType} the ancestor type "${parent}", which has no descriptor in this kit`,
			);
		parent = resources[parent]?.parent;
	}
	let service: DelegationGrantService;
	try {
		// Fails closed on a malformed model, registry or audience.
		service = createDelegationGrantService({
			model: given.model as DelegationGrantModel,
			registry: given.registry as DelegationFactRegistry,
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
		// Already a frozen dense copy (captureDelegatedInput).
		operations: operations as readonly BetterAuthDelegatedOperation[],
		resourceType,
		descriptor,
		schema: table[0] as string,
		service,
		resolveAnchor: resolveAnchor as BetterAuthDelegatedOptions["resolveAnchor"],
		revokeOfAnyAudience: revokeOfAnyAudience as RevokeOfAnyAudience,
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
): Promise<BetterAuthSharingKit<TResources>>;
export async function createBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
	const TTenancy extends BetterAuthSingleTenancy | BetterAuthMembershipTableTenancy,
>(
	options: CreatePostgresTenancyBetterAuthSharingOptions<TResources> & {
		readonly tenancy: TTenancy;
	},
): Promise<BoundBetterAuthSharingKit<TResources, TTenancy["mode"]>>;
export async function createBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
	const TTenancy extends BetterAuthSingleTenancy | BetterAuthSqliteMembershipTableTenancy,
>(
	options: CreateSqliteTenancyBetterAuthSharingOptions<TResources> & {
		readonly tenancy: TTenancy;
	},
): Promise<BoundBetterAuthSharingKit<TResources, TTenancy["mode"]>>;
export async function createBetterAuthSharing<const TResources extends BetterAuthSharingResources>(
	options: CreateBetterAuthSharingOptions<TResources>,
): Promise<BetterAuthSharingKit<TResources>>;
export async function createBetterAuthSharing(options: unknown): Promise<unknown> {
	// A single or membership-table tenancy goes to the tenancy composition root, loaded only on
	// that arm; everything else is the organization kit, exactly as before.
	if (boundTenancyMode(options) !== undefined) return buildBuiltInTenancyKit(options, undefined);
	return createKyselyBetterAuthSharing(
		options as CreateBetterAuthSharingOptions<BetterAuthSharingResources>,
		captureStorage(options),
	);
}

/**
 * Internal (not a package export): a `single` or `membership-table` kit on the built-in storage.
 * The options are captured synchronously (before any await), the dialect a dialect entry
 * requires is checked on that capture, and only then is the composition root loaded.
 */
export function buildBuiltInTenancyKit(
	options: unknown,
	dialect: "postgres" | "sqlite" | undefined,
): Promise<unknown> {
	let captured: ReturnType<typeof captureTenancyOptions>;
	try {
		captured = captureTenancyOptions(options);
	} catch (error) {
		return Promise.reject(error);
	}
	if (dialect !== undefined && captured.mode !== "organization" && captured.dialect !== dialect)
		return Promise.reject(
			new RolebookConfigurationError(
				"INVALID_OPTIONS",
				`this entry point requires storage.dialect "${dialect}"`,
			),
		);
	if (captured.mode === "organization")
		return Promise.reject(
			new RolebookConfigurationError("INVALID_OPTIONS", "expected bound tenancy"),
		);
	const bound = captured;
	return import("./tenancy-runtime.js").then((runtime) => runtime.buildCapturedTenancyKit(bound));
}

/**
 * `options.storage` and its `dialect`, each read once by the first factory that looks at them (a
 * dialect entry such as `createPostgresBetterAuthSharing()` included): the storage and dialect it
 * checked are the ones the kit is built from, whatever a getter would answer on a later read. It
 * also carries the factory's one answer to whether `delegated` is given (`delegated`): every later
 * step follows it and never reads `delegated` from the caller's object again.
 */
export type CapturedStorage =
	| {
			/** Without `delegated`: the kit is built with delegated operations off. */
			readonly delegated: false;
			readonly storage: unknown;
			readonly dialect: unknown;
	  }
	| {
			/** With `delegated`: the strict path. */
			readonly delegated: true;
			readonly storage: unknown;
			readonly dialect: unknown;
			/**
			 * The options themselves, captured under the one capture rule (captureOwnData) before any
			 * other read, with `storage` replaced by its own capture and `delegated` by the value of the
			 * first read. Every later read of an option is a read of this copy.
			 */
			readonly options: Readonly<Record<string, unknown>>;
	  };

/**
 * Internal (not a package export): read `options.storage` and `storage.dialect` once.
 *
 * Whether `delegated` is given is answered first, from its own property descriptor, so a getter is
 * refused without being invoked (ownData), and that one read decides the path for the whole factory.
 * With `delegated`, the options object and `storage` are each captured under the one capture rule
 * (captureOwnData) before anything else is read: an accessor anywhere on them is refused unread,
 * and the kit is built from the copies only. The options' capture reuses the first read for
 * `delegated` (no top-level descriptor is read twice), and a throw while reading the options or
 * `storage` is `INVALID_OPTIONS`. Without `delegated`, `storage` and
 * `dialect` are read as `@rolebook/better-auth` 1.1.0 read them, with one ordinary property read
 * each (a getter runs once, and its value is used); a getter that adds `delegated` then is never
 * seen, and the kit is built without delegated operations.
 */
export function captureStorage(options: unknown): CapturedStorage {
	// The organization-only guard, first: a bound or unknown tenancy, or an orphaned bound-only
	// field, is refused before any getter, spread or await. A top-level Proxy is left unread here
	// ("deferred") and checked below over this capture's own single descriptor pass.
	const checked = assertOrganizationOnlyOptions(options);
	if (typeof options !== "object" || options === null) invalid("options are required");
	// The one read of `delegated`'s descriptor: it decides the path and, with `delegated`, is the
	// descriptor the capture of the options uses for that key (never read a second time).
	const first = readingOptions(() => {
		const descriptor = Object.getOwnPropertyDescriptor(options, "delegated");
		if (descriptor === undefined && "delegated" in options)
			invalid("options.delegated must be an own data property");
		return descriptor;
	});
	if (first !== undefined && !("value" in first))
		invalid("options.delegated must be a data property");
	const delegated: unknown = first?.value;
	if (delegated !== undefined) {
		// One `Reflect.ownKeys` and one descriptor per key of the options and of `storage`; a throw
		// while reading them (a Proxy trap) is INVALID_OPTIONS, never the trap's own error.
		return readingOptions(() => {
			const own = captureOwnData(options, "options", new Map([["delegated", first]]));
			if (checked === "deferred") assertOrganizationOnlySnapshot(own);
			const given = field(own, "storage");
			if (given === undefined) invalid("storage is required");
			const storage = captureOwnData(given, "storage");
			const copy: Record<string, unknown> = Object.create(null);
			for (const key of Object.keys(own)) copy[key] = own[key];
			copy.storage = storage;
			copy.delegated = delegated;
			return Object.freeze({
				delegated: true as const,
				storage,
				dialect: field(storage, "dialect"),
				options: Object.freeze(copy),
			});
		});
	}
	if (checked === "deferred") assertOrganizationOnlySnapshot(reservedSnapshot(options));
	const storage: unknown = (options as { readonly storage?: unknown }).storage;
	const dialect: unknown =
		typeof storage === "object" && storage !== null
			? (storage as { readonly dialect?: unknown }).dialect
			: undefined;
	return Object.freeze({ delegated: false, storage, dialect });
}

/** The bound-only and discriminant keys the organization guard reads. */
const TENANCY_KEYS = ["tenancy", "deploymentId", "ledger", "catalog", "families"] as const;

/**
 * A top-level Proxy's reserved keys, read once: one `Reflect.ownKeys` and one descriptor per
 * reserved key present, inside `readingOptions` (a trap's error is `INVALID_OPTIONS`). An accessor
 * among them is refused unread. Every other legacy read stays exactly as 1.1.0 made it.
 */
function reservedSnapshot(options: object): Readonly<Record<string, unknown>> {
	return readingOptions(() => {
		const keys = Reflect.ownKeys(options);
		const copy: Record<string, unknown> = Object.create(null);
		for (const key of TENANCY_KEYS) {
			if (!keys.includes(key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(options, key);
			if (descriptor === undefined) continue;
			if (!("value" in descriptor)) invalid(`options.${key} must be a data property`);
			copy[key] = descriptor.value;
		}
		return Object.freeze(copy);
	});
}

/**
 * `betterAuthTables` of a kit with `delegated`: the record and its `fields` captured under the one
 * capture rule (captureOwnData), so an accessor is refused unread and `resolveTables` reads each
 * name from a frozen copy that cannot answer differently on a second read.
 */
function captureBetterAuthTables(value: unknown): BetterAuthTables | undefined {
	if (value === undefined) return undefined;
	const own = captureOwnData(value, "betterAuthTables");
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(own)) copy[key] = own[key];
	if (copy.fields !== undefined)
		copy.fields = captureOwnData(copy.fields, "betterAuthTables.fields");
	return Object.freeze(copy) as BetterAuthTables;
}

/**
 * Internal (not a package export): `createBetterAuthSharing()` over a storage already captured by
 * `captureStorage()`, for the dialect entries.
 */
export async function createKyselyBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreateBetterAuthSharingOptions<TResources>,
	captured: CapturedStorage,
): Promise<BetterAuthSharingKit<TResources>> {
	// The same guard as the capture, before any read of `options`. A top-level Proxy was checked
	// over the capture's own snapshot already.
	assertOrganizationOnlyOptions(options);
	const storage = captured.storage;
	if (
		typeof storage === "object" &&
		storage !== null &&
		"authBinding" in storage &&
		classifyRegisteredAuth((storage as { readonly authBinding?: unknown }).authBinding) ===
			"tenancy"
	)
		throw new RolebookConfigurationError(
			"ADAPTER_UNSUPPORTED",
			"bound tenancy bindings are not available through this entry point",
		);
	if (typeof storage === "object" && storage !== null && "authBinding" in storage)
		invalid(
			ormBindingInternals((storage as { readonly authBinding?: unknown }).authBinding)?.labels
				.kind === "prisma"
				? "a Prisma auth binding goes to createPrismaBetterAuthSharing() from @rolebook/better-auth/prisma"
				: "a Drizzle auth binding goes to createDrizzleBetterAuthSharing() from @rolebook/better-auth/drizzle",
		);
	return buildBetterAuthSharing(options, undefined, captured);
}

/** The ORM arm of a kit: the binding's private state and the pool read once by its factory. */
export interface OrmArm {
	readonly internals: OrmBindingInternals;
	readonly pool: object;
	/** `storage.policyStore` as the ORM factory captured it from the caller's storage. */
	readonly policyStore: CapturedPolicyStore | undefined;
}

/**
 * Internal (not a package export): the private bound arm of a kit. Only the tenancy composition
 * root (`tenancy-runtime.ts`) builds one and seals it (`sealBoundArm`); a structurally equal object
 * is refused. It carries everything the bound adapters are built with, by identity, and the two
 * steps that run before any reference to the kit escapes: attachment and registration.
 */
export interface BoundArm {
	activationReady(): Promise<boolean>;
	/** The bound identity (`createBoundKitIdentity`) Sharing resolves principals through. */
	readonly identity: TenantIdentityAdapter;
	/**
	 * The one frozen page identity every bound adapter is built and attached with (the kit's
	 * `PageIdentity`, opaque here so the declarations reach no internal module).
	 */
	readonly pageIdentity: object;
	/** One fresh fence closure per adapter, handed to the backend as its eligibility callback. */
	fenceFor(resourceType: string): (...args: never[]) => Promise<unknown>;
	/** The bound strict-page reader (`createBoundPageEligibility`), handed to the backend as is. */
	readonly readEligibleSubjects: (...args: never[]) => Promise<unknown>;
	/** Attach every adapter and the Sharing runtime; runs before any reference escapes. */
	attach(built: {
		readonly adapters: Readonly<Record<string, object>>;
		readonly sharing: object;
		readonly executor: object;
	}): void | Promise<void>;
	/** Register the built kit with the tenancy registry (never `KITS`). */
	register(kit: object): void;
	/** Called once when the kit closes, before its workers are released. */
	onClose(): void;
	/** An ORM proof to repeat immediately before migration DDL, if any. */
	readonly beforeApply: (() => Promise<void>) | undefined;
	/** The relations outside Sharing that migrations and readiness check. */
	readonly relations: BoundRelations;
}

/** The bound kit's own relations beyond its Sharing tables, as readiness and migrations see them. */
export interface BoundRelations {
	/**
	 * PostgreSQL built-in kits: Better Auth's user table as its queries name it (bare, through the
	 * pool's `search_path`) and as the kit qualifies it; the two must be one relation. `undefined`
	 * on SQLite and for ORM kits, which qualify every table.
	 */
	readonly user: { readonly bare: string; readonly qualified: string } | undefined;
	/** The three ledger tables: PostgreSQL qualified SQL, SQLite `main` names. */
	readonly ledger: readonly string[];
	/** SQLite: the names no TEMP table or view may shadow (the user and ledger tables). */
	readonly shadowed: readonly string[];
}

/** Whether `user.bare` resolves, through this connection's `search_path`, to `user.qualified`. */
async function liveUserMatches(
	executor: Pick<ParameterizedSqlExecutor, "query">,
	user: BoundRelations["user"],
): Promise<boolean> {
	if (user === undefined) return true;
	const { rows } = await executor.query<{ readonly same?: unknown }>(
		"SELECT COALESCE(pg_catalog.to_regclass($1::pg_catalog.text) = pg_catalog.to_regclass($2::pg_catalog.text), false) AS same",
		[user.bare, user.qualified],
	);
	return rows[0]?.same === true;
}

/** Bound arms sealed by the composition root, by identity. */
const BOUND_ARMS = new WeakSet<object>();

/** Internal: seal a frozen bound arm so `buildBetterAuthSharing` accepts it. */
export function sealBoundArm<T extends BoundArm>(arm: T): T {
	if (typeof arm !== "object" || arm === null || !Object.isFrozen(arm) || BOUND_ARMS.has(arm))
		invalid("a bound arm is a frozen record, sealed once");
	BOUND_ARMS.add(arm);
	return arm;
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
	capturedStorage: CapturedStorage,
	boundArm?: BoundArm,
): Promise<BetterAuthSharingKit<TResources>> {
	if (typeof options !== "object" || options === null) invalid("options are required");
	if (boundArm !== undefined && !BOUND_ARMS.has(boundArm))
		invalid("the bound arm was not sealed by the tenancy runtime");
	// `options.storage` and its dialect, read once by the entry point (captureStorage, or the ORM
	// factory), with its one answer to whether `delegated` is given. With `delegated`, every option
	// below is read from the captured copy, never from the caller's object; without it, `delegated`
	// is never read again, so the kit is built with delegated operations off whatever the caller's
	// object holds by now.
	const { storage: storageOption, dialect } = capturedStorage;
	const source = (capturedStorage.delegated
		? capturedStorage.options
		: options) as unknown as CreateBetterAuthSharingOptions<TResources>;
	// `delegated` and its fields, read once from the copy and before anything is awaited
	// (captureDelegatedInput).
	const delegatedInput = capturedStorage.delegated
		? captureDelegatedInput(field(capturedStorage.options, "delegated"))
		: undefined;
	// Every option the kit is built from is read once, here, before anything is awaited: what is
	// validated is what every adapter, fence, migration and cleanup then uses. With `delegated`, the
	// descriptor map is captured too (captureOwnData), so its keys and entries are read once.
	const descriptorMap: unknown =
		delegatedInput === undefined
			? source.descriptors
			: captureOwnData(source.descriptors, "descriptors");
	// The descriptor `delegated` selects, as a frozen snapshot of own data properties, taken before
	// any other entry of the map is read (captureDelegatedDescriptor).
	const delegatedDescriptor =
		delegatedInput === undefined
			? undefined
			: captureDelegatedDescriptor(descriptorMap, delegatedInput.resourceType);
	const storage = storageOption as BetterAuthSharingStorage;
	if (dialect !== "postgres" && dialect !== "sqlite")
		invalid('storage.dialect must be "postgres" or "sqlite"');
	const pgStorage = dialect === "postgres" ? (storage as PostgresStorage) : undefined;
	const orm = ormArm?.internals;
	// The pool (or database) and the executor are each read once: what is checked (delegated: the
	// executor belongs to this pool) is what every adapter, fence, migration and cleanup then uses.
	const storagePool: unknown =
		pgStorage !== undefined ? pgStorage.pool : (storage as SqliteStorage).database;
	if (typeof storagePool !== "object" || storagePool === null)
		invalid("storage must name the database object passed to betterAuth({ database })");
	const pgExecutor = pgStorage?.executor;
	if (
		pgStorage !== undefined &&
		(typeof pgExecutor?.query !== "function" || typeof pgExecutor.transaction !== "function")
	)
		invalid("storage.executor must be a Rolebook SQL executor over the same pool");
	// With an ORM binding, Better Auth's `database` is the binding's adapter, not the pool.
	const database: object = orm?.database ?? storagePool;
	const betterAuthTables =
		delegatedInput === undefined
			? source.betterAuthTables
			: captureBetterAuthTables(source.betterAuthTables);
	const tables = orm?.tables ?? resolveTables(betterAuthTables);
	if (dialect === "sqlite" && tables.schema !== undefined)
		invalid("betterAuthTables.schema is PostgreSQL only");
	const teamsOption: unknown = source.teams;
	if (
		teamsOption !== undefined &&
		(typeof teamsOption !== "object" ||
			teamsOption === null ||
			(delegatedInput === undefined
				? (teamsOption as { readonly enabled?: unknown }).enabled
				: field(captureOwnData(teamsOption, "teams"), "enabled")) !== true)
	)
		invalid("teams must be { enabled: true } or omitted");
	const teams = teamsOption !== undefined;
	if (
		boundArm !== undefined &&
		(teams ||
			capturedStorage.delegated ||
			ormArm !== undefined ||
			source.mapWorkspaceAssignments !== undefined ||
			(pgStorage as { readonly policyStore?: unknown } | undefined)?.policyStore !== undefined)
	)
		invalid("a bound kit takes no teams, delegation, ORM arm, workspace mapping or policy store");
	if (teams && dialect !== "postgres")
		throw new RolebookConfigurationError(
			"TEAMS_REQUIRE_POSTGRES",
			"team fences exist for PostgreSQL only",
		);
	const mapWorkspaceAssignments = source.mapWorkspaceAssignments;
	const strict = delegatedInput !== undefined;
	const listingCursorKey = captureListingKey(source.listingCursorKey, strict);
	const sharingOptions = captureSharingOptions(source.sharingOptions, strict);
	// With `delegated`, `definition` is captured once (captureOwnData): its resources and policy are
	// each read once, from the copy.
	const definitionOption = (
		strict ? captureOwnData(source.definition, "definition") : source.definition
	) as CreateBetterAuthSharingOptions<TResources>["definition"];
	const definitionResources = definitionOption?.resources;
	// With `delegated`, the resources map is captured once under the one rule (captureOwnData).
	const capturedDefinitionResources =
		strict && definitionResources !== undefined
			? captureOwnData(definitionResources, "definition.resources")
			: undefined;
	const resourceTypes = Object.keys(capturedDefinitionResources ?? definitionResources ?? {});
	if (resourceTypes.length === 0) invalid("definition.resources must name at least one resource");
	if (typeof descriptorMap !== "object" || descriptorMap === null)
		invalid("descriptors must map every resource type to its table descriptor");
	// Each own enumerable entry read once, in the map's order. The entry `delegated` selects is not
	// read again: its snapshot (captureDelegatedDescriptor) stands in its place. With `delegated`
	// every other entry is snapshotted the same way, before anything is awaited, so no descriptor a
	// caller changes after construction starts can redirect an adapter, the migrations or the
	// rollback plan.
	const descriptorEntries = new Map<string, unknown>();
	for (const type of Object.keys(descriptorMap))
		descriptorEntries.set(
			type,
			delegatedInput === undefined
				? (descriptorMap as Record<string, unknown>)[type]
				: type === delegatedInput.resourceType && delegatedDescriptor !== undefined
					? delegatedDescriptor
					: captureDelegatedDescriptor(descriptorMap, type),
		);
	for (const type of resourceTypes) {
		const descriptor = descriptorEntries.get(type) as
			| { readonly resourceType?: unknown }
			| undefined;
		if (descriptor?.resourceType !== type)
			invalid(`descriptors.${type} must be the table descriptor of resource type "${type}"`);
	}
	// Each resource configuration, copied once before anything is awaited (as the kit then spreads it
	// next to its adapter): a change to `definition.resources` afterwards reaches nothing.
	// With `delegated`, its nested `management`, `actions` and `memberRoles` records are copied too,
	// as own data properties (an accessor is refused unread), so a caller that changes them while
	// construction awaits changes nothing the kit was built from.
	const resourceConfigurations = new Map<string, BetterAuthSharingResource>();
	for (const type of resourceTypes) {
		let configuration: Record<string, unknown>;
		if (delegatedInput === undefined) {
			configuration = { ...(definitionResources[type] as BetterAuthSharingResource) };
		} else {
			const where = `definition.resources.${type}`;
			// The configuration itself and each nested record under the one capture rule, so a
			// getter (on `management` too) is refused unread.
			const own = captureOwnData(
				field(capturedDefinitionResources as Readonly<Record<string, unknown>>, type),
				where,
			);
			configuration = {};
			for (const key of Object.keys(own))
				configuration[key] =
					(NESTED_RESOURCE_RECORDS as readonly string[]).includes(key) && own[key] !== undefined
						? captureOwnData(own[key], `${where}.${key}`)
						: own[key];
		}
		resourceConfigurations.set(type, configuration as unknown as BetterAuthSharingResource);
	}
	// Delegated: the policy is canonicalized (validated, copied and frozen) once, here, and that one
	// policy is what the anchor requirement is checked against and what Sharing is defined with.
	let policy: RolebookPolicy = definitionOption.policy;
	if (delegatedInput !== undefined) {
		if (typeof policy !== "object" || policy === null)
			invalid("definition.policy must be a Rolebook policy");
		try {
			policy = definePolicy(policy as never) as unknown as RolebookPolicy;
		} catch (cause) {
			const error = new RolebookConfigurationError(
				"INVALID_OPTIONS",
				`definition.policy must be a Rolebook policy: ${cause instanceof Error ? cause.message : String(cause)}`,
			);
			(error as { cause?: unknown }).cause = cause;
			throw error;
		}
	}
	// An ORM factory captured the caller's storage.policyStore already (ormArm.policyStore); the
	// storage it froze is not read for it again.
	const policyStore =
		ormArm !== undefined
			? ormArm.policyStore
			: pgStorage !== undefined
				? capturePolicyStore(pgStorage, strict)
				: undefined;
	const reporter = source.onInternalError ?? defaultReporter;
	// Read once: every core (with and without the delegated dispatch) gets the same limit.
	const maxBodyBytes = source.maxBodyBytes;
	const inspection = source.inspection;
	const invitationTokens = source.invitationTokens;
	const delegated = captureDelegated(
		{
			dialect,
			teams: teamsOption,
			descriptors: descriptorEntries,
			// Read only on the delegated path, from the policy canonicalized above. A kit without
			// `delegated` leaves the caller's policy to Sharing (Core's validation refuses an
			// accessor there without invoking it), so nothing here may read it first.
			policyResources:
				delegatedInput === undefined
					? {}
					: (policy.resources as Readonly<
							Record<string, { readonly parent?: unknown } | undefined>
						>),
			descriptor: delegatedDescriptor,
		},
		delegatedInput,
		ormArm,
		listingCursorKey,
		policyStore,
		delegatedInput === undefined ? undefined : await loadRevokeOfAnyAudience(),
	);
	// Delegated fences and grant writes must run on the database Better Auth authenticates against:
	// the executor has to be the one `createPgExecutor()` built over this very pool, which the plugin
	// then requires to be Better Auth's `database` (`kit.database`). Checked before anything opens.
	if (delegated !== undefined) await assertExecutorOfPool(pgExecutor, storagePool);
	// A bound PostgreSQL kit verifies membership through the same executor: it must be the pool's.
	else if (boundArm !== undefined && pgExecutor !== undefined)
		await assertExecutorOfPool(pgExecutor, storagePool);
	if (typeof reporter !== "function") invalid("onInternalError must be a function");
	// The server core's own range check, made here, before anything is opened or written: a
	// versioned kit builds its core only after `migrations.apply()` has run the DDL and seeded the
	// policy store, so the core's later refusal would come after those writes. Same error and
	// message as the core's.
	assertMaxBodyBytes(maxBodyBytes);

	// SQLite: verify the raw Better Auth connection's file and policy, then open Rolebook's own
	// worker connections to that file. Nothing here writes or runs DDL.
	const sqliteFile = dialect === "sqlite" ? await openSqlite(storage as SqliteStorage) : undefined;
	const executor = pgExecutor ?? sqliteFile?.executor;
	// Teams is an optional peer, loaded and validated here only when enabled (a missing or malformed
	// peer is a construction error, never a silently team-less kit).
	const kitTeams: KitTeams | undefined = teams
		? await loadKitTeams({
				...(tables.schema === undefined ? {} : { schema: tables.schema }),
				...(betterAuthTables?.team === undefined ? {} : { teamTable: betterAuthTables.team }),
				...(betterAuthTables?.teamMember === undefined
					? {}
					: { teamMemberTable: betterAuthTables.teamMember }),
			})
		: undefined;
	// 1 and 2. Directory and identity over Better Auth's member and user rows (and, with teams, its
	// team rows), through the kit's executor. Every member lookup names the organization and the
	// user. The same resolution, bound to a strict page's transaction, is the page identity.
	// A bound kit brings its own identity and page identity, by identity, and never reads
	// Better Auth's member rows.
	const kitIdentity =
		boundArm === undefined
			? createKitIdentity({
					executor: executor as unknown as QueryExecutor,
					tables,
					dialect,
					...(mapWorkspaceAssignments === undefined ? {} : { mapWorkspaceAssignments }),
					...(kitTeams === undefined ? {} : { teams: kitTeams }),
				})
			: undefined;
	const identity: TenantIdentityAdapter = kitIdentity?.identity ?? (boundArm as BoundArm).identity;
	const pageIdentity: PageIdentity =
		kitIdentity === undefined
			? ((boundArm as BoundArm).pageIdentity as PageIdentity)
			: Object.freeze({
					source: identity,
					resolver: kitIdentity.resolver,
				});
	let kitRef: object | undefined;
	const memberCheckSql =
		dialect === "postgres"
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
			// Delegated, with `betterAuthTables.schema`: this transaction must resolve Better Auth's
			// unqualified tables to the ones the kit names before it reads any membership, in the
			// same state the reads see. Otherwise the revocation could act on a member who is still
			// active in the table Better Auth writes: this transaction revokes nothing and the cleanup
			// stops here (what earlier transactions committed stays, counted in the error's result).
			if (
				delegated !== undefined &&
				tables.schema !== undefined &&
				!(await betterAuthRelationsMatch(
					input.executor as unknown as Pick<ParameterizedSqlExecutor, "query">,
					tables,
				))
			) {
				const error = new BetterAuthRelationMismatchError(tables);
				guard.relationMismatch = error;
				throw error;
			}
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
	const captured: CapturedOptions = Object.freeze({
		descriptors: descriptorEntries,
		mapWorkspaceAssignments,
		teamTable: betterAuthTables?.team,
	});
	const constructed =
		boundArm !== undefined
			? await buildBound(boundArm, dialect, pgExecutor, sqliteFile, descriptorEntries)
			: pgExecutor !== undefined
				? await buildPostgres(
						pgExecutor as unknown as ParameterizedSqlExecutor,
						tables,
						kitTeams,
						pageIdentity,
						guardAbsence,
						beforeMutationSnapshot,
						delegated,
						policyStore,
						captured,
					)
				: await buildSqlite(sqliteFile as SqliteFile, tables, pageIdentity, guardAbsence, captured);
	// ORM binding: prove the shared database and the identity schema now, and again before any DDL.
	const guarded: Built =
		orm === undefined ? constructed : await guardOrm(constructed, orm, ormArm?.pool as object);
	// A bound kit: its ORM proof again before DDL, and its close notifies the tenancy runtime.
	const built: Built = boundArm === undefined ? guarded : boundBuilt(guarded, boundArm);
	const resources: Record<string, SharingResourceConfiguration> = {};
	for (const type of resourceTypes) {
		const configuration = resourceConfigurations.get(type) as BetterAuthSharingResource;
		resources[type] = { ...configuration, adapter: built.adapters[type] as SharingAdapter };
	}
	const definition = defineSharing({ policy, resources });
	const shared = {
		definition,
		identity,
		invitationTokens,
		listingCursorKey,
		...(inspection === undefined ? {} : { inspection }),
		...sharingOptions,
	} as CreateSharingOptions<SharingResourceConfigurations>;
	// 5–7, static: Sharing, the shared server core (decoding, dispatch and error mapping live only
	// there), then the frozen kit with its migration plan, schema registration and readiness.
	if (built.policyStore === undefined) {
		const sharing = createSharing(shared);
		const version = policy.version;
		if (boundArm !== undefined) {
			// Attachment runs before any reference to Sharing or an adapter escapes; a refusal closes
			// the kit-owned workers.
			try {
				await boundArm.attach({ adapters: built.adapters, sharing, executor: executor as object });
			} catch (error) {
				await built.close();
				throw error;
			}
		}
		const kit: BetterAuthSharingKit<TResources> = Object.freeze({
			dialect,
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
		// 8. Register. A bound kit only with the tenancy registry, never as an organization kit.
		kitRef = kit;
		if (boundArm !== undefined) {
			boundArm.register(kit);
			return kit;
		}
		KITS.add(kit);
		if (orm !== undefined) ORM_KITS.set(kit, orm);
		BINDINGS.set(kit, {
			sharingIdentity: shared.identity,
			pageIdentity,
			hasOrganizationMember,
			tables,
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
	// Delegated, with `betterAuthTables.schema`: Better Auth's Kysely queries name `user` and `member`
	// unqualified, resolved through the pool's `search_path`, while the kit's fences name them in
	// that schema. Both must be one relation, or the fence could read a stale same-named table
	// while Better Auth removes the member from another. Checked before `apply()` runs any DDL and
	// on every readiness probe (the resolution can change when a table appears earlier on the path).
	const sameBetterAuthRelations =
		delegated !== undefined && tables.schema !== undefined
			? (): Promise<boolean> =>
					betterAuthRelationsMatch(executor as unknown as ParameterizedSqlExecutor, tables)
			: undefined;
	const initialize = async (): Promise<void> => {
		if (sameBetterAuthRelations !== undefined && !(await sameBetterAuthRelations()))
			throw new RolebookConfigurationError(
				"IDENTITY_SCHEMA_MISMATCH",
				`betterAuthTables.schema "${tables.schema}" must hold the "${tables.user}" and "${tables.member}" tables Better Auth's queries reach through the pool's search_path; the delegated membership fence would read other tables than Better Auth writes`,
			);
		// The existing idempotent policy-store and resource steps, then (once) versioned Sharing.
		await built.migrations.apply();
		if (state === "closed") throw kitClosedError();
		if (state === "ready") return;
		const versioned = await createVersionedSharing({
			...shared,
			policyStore: store.store,
			...store.options,
		});
		const dispatch =
			delegated === undefined || built.delegated === undefined
				? undefined
				: await serveDelegated(delegated, built.delegated, versioned);
		const core =
			dispatch === undefined ? buildCore(versioned) : routeDelegated(versioned, dispatch);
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
		dialect,
		get sharing() {
			return current().sharing;
		},
		database,
		get core() {
			return current().core;
		},
		...(delegated === undefined
			? {}
			: { delegated: Object.freeze({ operations: delegated.operations }) }),
		migrations: Object.freeze({ ...built.migrations, apply }),
		schema: built.schema,
		policyLabel: () => current().label(),
		adapters: Object.freeze({ ...built.adapters }) as BetterAuthSharingKit<TResources>["adapters"],
		ready: hooked(
			() => kit,
			async (): Promise<boolean> => {
				if (state !== "ready") return false;
				if (sameBetterAuthRelations !== undefined && !(await sameBetterAuthRelations()))
					return false;
				return built.ready();
			},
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
		tables,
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
			...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
			onInternalError: reporter,
			...(delegatedDispatch === undefined ? {} : { delegatedDispatch }),
		});
	}

	/**
	 * Two cores over one Sharing instance: the enabled delegated operations go to the core with the
	 * fenced dispatch, everything else (direct operations, and delegated operations left out of the
	 * allowlist, `resolveOutcome` always among them, which answer `404 UNKNOWN_OPERATION` after
	 * authentication) to the core without it.
	 */
	function routeDelegated(
		sharing: VersionedResourceSharing<SharingResourceConfigurations>,
		dispatch: DelegatedDispatchHandler,
	): SharingCore {
		const plain = buildCore(sharing);
		const withDispatch = buildCore(sharing, dispatch);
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

/** The range `createSharingCore()` accepts for `maxBodyBytes`; absent (or `null`) is its default. */
function assertMaxBodyBytes(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 1_048_576)
		throw new TypeError("maxBodyBytes must be an integer from 1 to 1048576");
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
	/**
	 * With `betterAuthTables.schema`: throws unless this transaction's own `search_path` resolves
	 * Better Auth's `user` and `member` to the tables the schema names. Without one, nothing to check.
	 */
	readonly assertSameRelations: (tx: Pick<ParameterizedSqlExecutor, "query">) => Promise<void>;
}

/**
 * Whether Better Auth's unqualified `user` and `member` names, resolved through this connection's
 * `search_path`, are the relations `betterAuthTables.schema` qualifies. Only meaningful with a
 * schema; without one both sides are the same unqualified names.
 */
async function betterAuthRelationsMatch(
	executor: Pick<ParameterizedSqlExecutor, "query">,
	tables: ResolvedBetterAuthTables,
): Promise<boolean> {
	const { rows } = await executor.query<{ readonly same?: unknown }>(
		"SELECT COALESCE(to_regclass($1) = to_regclass($2), false) AND COALESCE(to_regclass($3) = to_regclass($4), false) AS same",
		[
			quote(tables.user),
			quotedTable(tables, tables.user),
			quote(tables.member),
			quotedTable(tables, tables.member),
		],
	);
	return rows[0]?.same === true;
}

/**
 * Internal (not a package export): the refusal when an operation's, a cleanup's or a revocation's
 * own connection resolves Better Auth's `user` and `member` to other relations than
 * `betterAuthTables.schema` names. `removeMemberAccess()` stops at the first one.
 */
export class BetterAuthRelationMismatchError extends Error {
	constructor(tables: ResolvedBetterAuthTables) {
		super(
			`Better Auth's "${tables.user}" and "${tables.member}" tables, resolved through this connection's search_path, are not the ones betterAuthTables.schema "${tables.schema}" names; nothing was read or changed`,
		);
		this.name = "BetterAuthRelationMismatchError";
	}
}

/** Thrown inside an operation's transaction when the actor is not a member: answered REFUSED. */
class NotAMember extends Error {
	constructor() {
		super("The actor is not a member of the organization");
		this.name = "NotAMember";
	}
}

/**
 * The writer's dispatch options require an attempt sealer, environment and authority epoch, which
 * only `resolveOutcome` and protected writes use. The kit serves neither: `resolveOutcome` is never
 * dispatched and the writer is never exposed. So the sealer gets a per-kit random key and a
 * restore-epoch source that admits nothing (opening a handle would fail closed), and the epoch is a
 * fixed label. The dispatch reads the epoch only for a hierarchy-enrolled tenant, through an
 * admission port a Better Auth kit never has: such a tenant answers UNAVAILABLE either way.
 */
const UNUSED_ATTEMPT_SOURCE: RestoreEpochAuthority = Object.freeze({
	// Never called by this kit; if it were, every lease is refused.
	admitLease: Promise.reject.bind(
		Promise,
		new Error("Delegated attempts are not available through the Better Auth plugin"),
	) as RestoreEpochAuthority["admitLease"],
});
const INTERNAL_LABEL = "rolebook-better-auth-delegated";

/** The authenticated scope of the delegated operation running in this async context. */
const DISPATCH_SCOPE = new AsyncLocalStorage<TenantContext>();

/**
 * The delegated dispatch over the kit's own adapter, Sharing, identity and grant store, built once,
 * with the kit's membership fence first in every operation's transaction: in the strict check
 * before the evaluator discovers any grant (`loadCheck`, after the catalog-only admission), and in
 * the five grant operations before any grant row (`grantSession`). A non-member's operation throws
 * `NotAMember` there, so its transaction rolls back having read no grant row and recorded nothing.
 * The dispatch reports that error like any other; the report is how a refusal is told apart. A
 * writer the kit cannot build is `INVALID_OPTIONS`, with the cause.
 */
async function serveDelegated(
	config: DelegatedConfig,
	built: BuiltDelegated,
	sharing: VersionedResourceSharing<SharingResourceConfigurations>,
): Promise<DelegatedDispatchHandler> {
	const pg = await import("@rolebook/sharing-postgres");
	const { createDelegatedDispatch } = await import("@rolebook/server");
	let base: ReturnType<
		ReturnType<typeof createPostgresProtectedWriteAdapter>["delegatedDispatchOptions"]
	>;
	try {
		base = pg
			.createPostgresProtectedWriteAdapter({
				adapter: built.adapter,
				sharing,
				identity: built.identity,
				environmentId: INTERNAL_LABEL,
				authorityEpoch: INTERNAL_LABEL,
				journalPrefix: built.journalPrefix,
				delegatedWriteAuthority: { service: config.service, resolveAnchor: built.resolveAnchor },
				delegatedAttempts: {
					key: globalThis.crypto.getRandomValues(new Uint8Array(32)),
					application: INTERNAL_LABEL,
					authoritySet: INTERNAL_LABEL,
					source: UNUSED_ATTEMPT_SOURCE,
					now: Date.now,
				},
			})
			.delegatedDispatchOptions();
	} catch (cause) {
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			`delegated operations could not be served: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
	const fence = async (tx: ParameterizedSqlExecutor, context: TenantContext | undefined) => {
		if (context === undefined) throw new TypeError("A delegated operation needs its scope");
		// The operation's own connection must reach the tables the fence names: otherwise the
		// dispatch answers UNAVAILABLE (reported), having read no grant row.
		await built.assertSameRelations(tx);
		if (
			(await built.fence({
				executor: tx,
				tenantId: context.tenantId,
				subjects: [context.actor],
			})) !== true
		)
			throw new NotAMember();
	};
	const run = createDelegatedDispatch({
		...base,
		async grantSession(tx) {
			await fence(tx, DISPATCH_SCOPE.getStore());
			return base.grantSession(tx);
		},
		async loadCheck(tx, scope, resource) {
			await fence(tx, scope);
			return base.loadCheck(tx, scope, resource);
		},
	});
	return async (operation, context, input, report) => {
		let fenced = false;
		const answer = await DISPATCH_SCOPE.run(context, () =>
			run(operation, context, input, (error) => {
				if (error instanceof NotAMember) fenced = true;
				else report?.(error);
			}),
		);
		if (!fenced) return answer;
		return operation === "sharing.delegated.check"
			? { code: "REFUSED" }
			: { ok: false, code: "REFUSED" };
	};
}

/** The `sharingOptions` fields a kit with `delegated` passes on to Sharing; any other key is refused. */
const SHARING_OPTION_KEYS: ReadonlySet<string> = new Set([
	"clock",
	"ids",
	"mutationRetries",
	"mutationBackoffMs",
	"mutationWait",
	"maxInvitationTtlMs",
]);

/**
 * The options the kit itself gives Sharing from what it captured and validated: a `sharingOptions`
 * key may never replace one of them.
 */
const KIT_SUPPLIED_SHARING_KEYS: ReadonlySet<string> = new Set([
	"definition",
	"identity",
	"listingCursorKey",
]);

/**
 * `sharingOptions`, read once and copied; only the copy reaches Sharing.
 *
 * `strict` (a kit with `delegated`): only the declared fields, each an own data property, copied by
 * name; any other key is refused (`INVALID_OPTIONS`), and so is a getter, unread. Without
 * `delegated`, as in `@rolebook/better-auth` 1.1.0, any value is spread once with ordinary reads
 * (every own enumerable property, a getter run once and its value used; an array's too) and passed
 * on, except that a key
 * the kit supplies itself (`definition`, `identity`, `listingCursorKey`) is refused instead of
 * replacing what the kit built and checked.
 */
function captureSharingOptions(given: unknown, strict: boolean): Readonly<Record<string, unknown>> {
	if (given === undefined) return {};
	if (!strict) {
		// One spread, exactly as 1.1.0 spread it into Sharing's options: each own enumerable
		// property (string or symbol key) of whatever was given read once, an array's indexes and
		// extra properties included; `null` and primitives other than strings spread nothing.
		const copy: Record<string | symbol, unknown> = { ...(given as object) };
		for (const key of Object.keys(copy))
			if (KIT_SUPPLIED_SHARING_KEYS.has(key))
				invalid(`sharingOptions.${key} is supplied by the kit and cannot be replaced`);
		return Object.freeze(copy);
	}
	const own = captureOwnData(given, "sharingOptions");
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(own)) {
		if (!SHARING_OPTION_KEYS.has(key)) invalid(`sharingOptions.${key} is not an option`);
		if (own[key] !== undefined) copy[key] = own[key];
	}
	return Object.freeze(copy);
}

/** Options the factory read once, handed to the dialect builders instead of being read again. */
interface CapturedOptions {
	/** Every descriptor entry, read once; a delegated kit's selected one is its frozen snapshot. */
	readonly descriptors: ReadonlyMap<string, unknown>;
	readonly mapWorkspaceAssignments: CreateBetterAuthSharingOptions["mapWorkspaceAssignments"];
	readonly teamTable: string | undefined;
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

/** A PostgreSQL kit owns no connection: it is never closed. */
const neverClosed = (): boolean => false;

async function buildPostgres(
	executor: ParameterizedSqlExecutor,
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
	policy: CapturedPolicyStore | undefined,
	captured: CapturedOptions,
): Promise<Built> {
	const pg = await import("@rolebook/sharing-postgres");
	// `executor` is the storage executor the factory read once (the public executor type is a
	// structural copy, src/storage-types.ts; the backend's branded transaction type is compile-time
	// only). With `delegated`, the factory has proven it is `createPgExecutor()`'s over the kit's pool.
	const memberTable = qualified(tables, tables.member);
	const eligibility = pg.createPostgresMembershipEligibilityFence({
		table: memberTable,
		tenantColumn: tables.memberOrganizationId,
		subjectIdColumn: tables.memberUserId,
	});
	const facts =
		captured.mapWorkspaceAssignments === undefined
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
		readEligibleSubjects = createPostgresTeamPageEligibility(tables, captured.teamTable ?? "team");
	}
	// `policy` was captured once (capturePolicyStore): the store, the fence, the migrations, the
	// rollback and the readiness probe all name the same schema and prefix.
	const policyPrefix = policy?.tablePrefix ?? "rolebook";
	const fencePolicy =
		policy === undefined
			? undefined
			: pg.createPostgresPolicyFence({
					tablePrefix: policyPrefix,
					...(policy.schema === undefined ? {} : { schema: policy.schema }),
				});
	const given = [...captured.descriptors] as [string, PostgresResourceDescriptor][];
	// Delegated: the resource type's descriptor gains the grant store, under a prefix derived from
	// its own sharing prefix, in its own (explicit) schema, and the decision events strict checks
	// commit. No protected-write journal: the kit's writer never writes.
	let naming:
		| {
				readonly schema: string;
				readonly delegation: ReturnType<typeof pg.postgresDelegationTables>;
				readonly delegationPrefix: string;
				readonly journalPrefix: string;
				readonly steps: readonly RolebookMigrationStep[];
		  }
		| undefined;
	if (delegated !== undefined) {
		// Only the snapshot the factory validated: its table tuple names the schema once.
		const own = delegated.descriptor;
		const delegationPrefix = `${own.sharingTablePrefix}_rolebook`;
		const journalPrefix = `${own.sharingTablePrefix}_rolebook_protected`;
		try {
			const schema = delegated.schema;
			naming = {
				schema,
				delegation: pg.postgresDelegationTables(delegationPrefix),
				delegationPrefix,
				journalPrefix,
				steps: pg.createPostgresDecisionEventMigrations({ tablePrefix: delegationPrefix, schema }),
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
			? [type, { ...delegated.descriptor, delegation: { tablePrefix: naming.delegationPrefix } }]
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
	// Every table of the policy store's family (the store refuses without any one of them),
	// schema-qualified for the readiness probe when the store names its schema: the migration
	// creates them there and the store reads them there.
	const policyTables = policy === undefined ? [] : pg.policyStoreFamilyTables(policyPrefix);
	for (const name of policyTables) names.add(name);
	const policyMigrationOptions = {
		tablePrefix: policyPrefix,
		...(policy?.schema === undefined ? {} : { schema: policy.schema }),
	};
	// Delegated: the grant store's tables, schema-qualified for the readiness probe.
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
	for (const name of delegatedTables) names.add(name);
	const steps: RolebookMigrationStep[] = [
		...(policy === undefined ? [] : pg.createPolicyStoreMigrations(policyMigrationOptions)),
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
			// The policy family holds the policy and custom-role audit history and can only be rolled
			// back as a whole, so it goes only with `dropAudit`, as in createPostgresSharingStack().
			...(policy === undefined || !dropAudit
				? []
				: pg.createPolicyStoreRollbackMigrations(policyMigrationOptions)),
		],
	);
	const qualifiedDelegation = new Set(delegatedTables);
	const qualifiedPolicy = new Set(policy?.schema === undefined ? [] : policyTables);
	const tableList = [...names].map((name) =>
		naming !== undefined && qualifiedDelegation.has(name)
			? `${quote(naming.schema)}.${quote(name)}`
			: policy?.schema !== undefined && qualifiedPolicy.has(name)
				? `${quote(policy.schema)}.${quote(name)}`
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
		closed: neverClosed,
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
 * evidence (grant audit, decision events) goes only with `dropAudit`.
 */
function delegatedRollback(
	naming: {
		readonly schema: string;
		readonly delegation: {
			readonly [K in "grant" | "outcome" | "audit" | "writeIdempotency" | "decisionEvent"]: string;
		};
	},
	dropAudit: boolean,
): RolebookRollbackStep[] {
	const inSchema = (name: string) => `${quote(naming.schema)}.${quote(name)}`;
	const steps: [string, string][] = [
		[naming.delegation.grant, "Delegation grants are removed."],
		[naming.delegation.outcome, "The delegated outcome table (unused by this kit) is removed."],
		[naming.delegation.writeIdempotency, "Grant write replay protection is removed."],
	];
	if (dropAudit)
		steps.push(
			[
				naming.delegation.audit,
				"Delegation audit history is permanently removed; export it before running this step.",
			],
			[
				naming.delegation.decisionEvent,
				"Delegated decision events are permanently removed; export them before running this step.",
			],
		);
	return steps.map(([name, dataLoss]) => ({
		name: `${name}:drop`,
		sql: `DROP TABLE IF EXISTS ${inSchema(name)};`,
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
	const assertSameRelations: BuiltDelegated["assertSameRelations"] = async (tx) => {
		if (tables.schema !== undefined && !(await betterAuthRelationsMatch(tx, tables)))
			throw new BetterAuthRelationMismatchError(tables);
	};
	const involved = `tenant_id = $1 AND revoked_at IS NULL AND ((root_subject_type = 'user' AND root_subject_id = $2) OR (issuer_type = 'user' AND issuer_id = $2) OR (delegate_type = 'user' AND delegate_id = $2))`;
	const cleanup: BuiltDelegated["cleanup"] = (tenantId, userId) =>
		pg.withSerializableRetry(executor, async (tx) => {
			// Before any snapshot: SHARE on the member table, so a re-add waits for this transaction,
			// and NOT DEFERRABLE fails (25001) if anything took a snapshot first.
			await tx.query(`LOCK TABLE ${memberTable} IN SHARE MODE`);
			await tx.query("SET TRANSACTION NOT DEFERRABLE");
			// This connection must resolve Better Auth's tables to the locked ones before the
			// membership read: otherwise nothing is revoked and the removal reports the failure.
			await assertSameRelations(tx);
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
				// As the grant's issuer, whom the grant model always allows to revoke it. Through the
				// cleanup path, which spans audiences: a removed member's grants for another
				// receivingAudience on this grant store are revoked too.
				const result = await config.revokeOfAnyAudience(config.service, {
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
		assertSameRelations,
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
	sqliteFile: SqliteFile,
	tables: ResolvedBetterAuthTables,
	pageIdentity: PageIdentity,
	guardAbsence: (input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
	}) => Promise<boolean>,
	captured: CapturedOptions,
): Promise<Built> {
	const sqlite = await import("@rolebook/sharing-sqlite");
	const executor: ParameterizedSqliteExecutor = sqliteFile.executor;
	const { close, closed, sameFile } = sqliteLifetime(sqliteFile);
	const eligibility = sqlite.createSqliteMembershipEligibilityFence({
		table: tables.member,
		tenantColumn: tables.memberOrganizationId,
		subjectIdColumn: tables.memberUserId,
	});
	const facts =
		captured.mapWorkspaceAssignments === undefined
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
	const descriptors = [...captured.descriptors] as [string, SqliteResourceDescriptor][];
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
		closed,
	};
}

/**
 * One SQLite kit's worker lifetime: `close` closes the Rolebook connections once (later calls share
 * the first close), and `sameFile` is true only while they are open and still open the verified file.
 */
function sqliteLifetime(file: SqliteFile): {
	readonly close: () => Promise<void>;
	readonly closed: () => boolean;
	readonly sameFile: () => Promise<boolean>;
} {
	let closing: Promise<void> | undefined;
	return {
		close: () => {
			closing ??= file.executor.close();
			return closing;
		},
		closed: () => closing !== undefined,
		sameFile: async () =>
			closing === undefined && (await workerMainFile(file.executor)) === file.file,
	};
}

/** A bound kit's proof before DDL and its close notification around the built parts. */
function boundBuilt(built: Built, arm: BoundArm): Built {
	const apply = built.migrations.apply;
	const before = arm.beforeApply;
	const close = built.close;
	return {
		...built,
		ready: async () => (await built.ready()) && (await arm.activationReady()),
		migrations:
			before === undefined
				? built.migrations
				: Object.freeze({
						...built.migrations,
						apply: async (): Promise<void> => {
							await before();
							await apply();
						},
					}),
		close: async (): Promise<void> => {
			arm.onClose();
			await close();
		},
	};
}

/**
 * The bound split, taken before any member SQL: no member eligibility fence, workspace-role fact
 * fence, email recipient fence, member page eligibility, absence guard or Teams. Each adapter gets
 * exactly the kit's executor, the caller's captured descriptor object itself, a fresh fence closure,
 * the bound page reader and the one frozen page identity, and nothing else (no recipient fence,
 * fact revalidation, group graph, policy fence, governance, `beforeMutationSnapshot` or
 * delegation), so the backend registers it with the membership bridge. Migrations, schema
 * registration and readiness are the organization kit's for the same descriptors.
 */
async function buildBound(
	arm: BoundArm,
	dialect: "postgres" | "sqlite",
	pgExecutor: PostgresSqlExecutor | undefined,
	sqliteFile: SqliteFile | undefined,
	descriptors: ReadonlyMap<string, unknown>,
): Promise<Built> {
	const adapters: Record<string, StorageAdapter> = {};
	const names = new Set<string>();
	if (dialect === "postgres") {
		const pg = await import("@rolebook/sharing-postgres");
		const executor = pgExecutor as unknown as ParameterizedSqlExecutor;
		const given = [...descriptors] as [string, PostgresResourceDescriptor][];
		for (const [type, descriptor] of given) {
			adapters[type] = pg.createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: arm.fenceFor(type) as never,
				readEligibleSubjects: arm.readEligibleSubjects as never,
				pageIdentity: arm.pageIdentity as never,
			});
			for (const name of Object.values(pg.sharingTables(descriptor))) names.add(name);
		}
		const steps = given.flatMap(([, descriptor]) => pg.createResourceSharingMigrations(descriptor));
		const tableList = [...names].map((name) => quote(name));
		const { user, ledger } = arm.relations;
		return {
			adapters,
			migrations: plan(
				"postgres",
				steps,
				async () => {
					// Better Auth's own queries name the user table bare: it must be the kit's one.
					if (!(await liveUserMatches(executor, user)))
						throw new RolebookConfigurationError(
							"IDENTITY_SCHEMA_MISMATCH",
							`Better Auth's user table ${user?.bare}, resolved through the pool's search_path, is not ${user?.qualified}; the kit would read other users than Better Auth writes`,
						);
					await pg.applyPostgresMigrations(executor, steps);
				},
				(dropAudit) =>
					given.flatMap(([, descriptor]) =>
						pg.createResourceSharingRollbackMigrations(descriptor, { dropAudit }),
					),
			),
			schema: registerTables(names),
			ready: async (): Promise<boolean> => {
				for (const name of tableList) {
					const { rows } = await executor.query<{ readonly present?: unknown }>(
						"SELECT to_regclass($1::text) IS NOT NULL AS present",
						[name],
					);
					if (rows[0]?.present !== true) return false;
				}
				for (const name of ledger) {
					const { rows } = await executor.query<{ readonly present?: unknown }>(
						"SELECT pg_catalog.to_regclass($1::pg_catalog.text) IS NOT NULL AS present",
						[name],
					);
					if (rows[0]?.present !== true) return false;
				}
				return liveUserMatches(executor, user);
			},
			close: async () => {},
			closed: neverClosed,
		};
	}
	const file = sqliteFile as SqliteFile;
	const sqlite = await import("@rolebook/sharing-sqlite");
	const executor: ParameterizedSqliteExecutor = file.executor;
	const { close, closed, sameFile } = sqliteLifetime(file);
	const given = [...descriptors] as [string, SqliteResourceDescriptor][];
	const guards: [string, string][] = [];
	for (const [type, descriptor] of given) {
		adapters[type] = sqlite.createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: arm.fenceFor(type) as never,
			readEligibleSubjects: arm.readEligibleSubjects as never,
			pageIdentity: arm.pageIdentity as never,
		});
		for (const name of Object.values(sqlite.sharingTables(descriptor))) names.add(name);
		guards.push(
			[`${descriptor.sharingTablePrefix}_rolebook_key_guard`, descriptor.table],
			[`${descriptor.sharingTablePrefix}_rolebook_delete_cleanup`, descriptor.table],
		);
	}
	const steps = given.flatMap(([, descriptor]) =>
		sqlite.createResourceSharingMigrations(descriptor),
	);
	const tableList = [...names];
	return {
		adapters,
		migrations: plan(
			"sqlite",
			steps,
			async () => {
				verifySqliteFile(file.raw);
				verifySqliteConnectionPolicy(file.raw);
				if (!(await sameFile()))
					throw new RolebookConfigurationError(
						"SQLITE_FILE_IDENTITY",
						"the Rolebook connections do not open the verified database file",
					);
				for (const [, descriptor] of given)
					await sqlite.applyResourceSharingMigrations(executor, descriptor);
			},
			(dropAudit) =>
				given.flatMap(([, descriptor]) =>
					sqlite.createResourceSharingRollbackMigrations(descriptor, { dropAudit }),
				),
		),
		schema: registerTables(names),
		ready: async (): Promise<boolean> => {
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
			const { ledger, shadowed } = arm.relations;
			for (const name of ledger) {
				const { rows } = await executor.query(
					"SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = ?",
					[name],
				);
				if (rows.length !== 1) return false;
			}
			// TEMP objects are per connection: Better Auth's raw connection and the kit's own.
			const shadow =
				"SELECT 1 AS present FROM temp.sqlite_master WHERE type IN ('table', 'view') AND name COLLATE NOCASE IN (SELECT value FROM json_each(?)) LIMIT 1";
			const list = JSON.stringify(shadowed);
			const { rows } = await executor.query(shadow, [list]);
			if (rows.length !== 0) return false;
			return file.raw.query(shadow).get(list as never) == null;
		},
		close,
		closed,
	};
}
