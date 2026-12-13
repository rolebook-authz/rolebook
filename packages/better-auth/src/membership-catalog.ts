import { types } from "node:util";
import { canonicalValueJson } from "@rolebook/core";
/**
 * Internal (no package export): the 1B.2c physical family catalog planner. Pure: no SQL execution
 * or parsing, no database handle, no user callback invoked. From one captured description of the
 * expected Sharing families it derives the physical tables, indexes, triggers, registrations and
 * canonical metadata a later inspection must check.
 *
 * Loading boundary: this is Sharing-server code, never reached from the Sharing-free `/core`
 * entry or from `/client` and `/react`. Like every Sharing server entry (the package README), it
 * depends on top-level `@rolebook/sharing`, which it loads transitively, never directly: through
 * `errors.ts` (`RolebookConfigurationError` extends Sharing's configuration error, an identity
 * callers rely on) and `membership-evidence.ts` (`ConsistencyUnavailableError`). Its whole local
 * runtime graph loads no other optional peer: no SQL adapter or other Sharing subpath, no Teams,
 * ORM, driver, client or React package, and no dynamic import or require call. The tests walk
 * that graph and pin its external packages.
 *
 * What a plan is NOT: proof of completeness, freshness, readiness or any database state. It never
 * shows that the listed relations exist, match, are empty, are enrolled, or that no other family,
 * extension store or deployment uses the database. A caller can omit the same family from every
 * input; an omitted extension setting is never evidence that the extension is absent on disk.
 * Live registry equality, migration seeds, extension-store discovery, anchor identity and writer
 * lock order are later, separately reviewed work. The inventory order is stable, not a lock order.
 *
 * Trust: `context.source` is the `SourceConfiguration` that `createMembershipEvidenceSource`
 * already captured and validated. It is copied structurally, never retained: only the dialect,
 * mode, pinned tenant and source relation names are read, and those are re-validated here (SQL
 * name grammar, explicit non-system PostgreSQL schemas). The remaining fields (key columns,
 * incarnations, eligibility) are trusted as that capture produced them and are not used.
 *
 * Supported subset (everything else is refused): baseline flat Sharing on both adapters, `single`
 * and `membership-table` sources, 1 to `MAX_BINDING_FAMILIES` families sharing one resolved
 * hierarchy control profile and, on PostgreSQL, one explicit Sharing schema, schema-qualified
 * resource tables and one tenant SQL type. Names, grammars and limits follow the installed
 * `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite` (`schema.ts`, `hierarchy-profile.ts`,
 * `hierarchy-store.ts`); `tests/membership-catalog.test.ts` checks them against both generators.
 *
 * The binding capture (`membership-binding-config.ts`) is this module's only runtime importer.
 * Both the verifier and the schema inspector use that capture, which plans the caller's `catalog`
 * once per construction. The verifier compares `expectedCatalog` and each family's
 * `expectedStorage` as exact text. The inspector validates the configuration at construction
 * and checks only the source and ledger tables in the database.
 *
 * This module defines the family limit and accepts ledger relations through a structural type
 * so it can remain independent of the binding capture.
 */
import {
	capture,
	columnName,
	type Dialect,
	invalid,
	nameKey,
	type SourceConfiguration,
} from "./membership-evidence.js";

// ---------------------------------------------------------------------------------------------
// Adapter grammar and names (mirrors of the installed adapters; checked in the tests)
// ---------------------------------------------------------------------------------------------

/** `defineSharing`'s resource-type grammar, the same in both adapters. */
const RESOURCE_TYPE = /^[a-z][a-z0-9_]{0,127}$/;
/** Both adapters' identifier grammar (PostgreSQL `assertIdentifierPart`, SQLite `PREFIX`). */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** SQLite `sharingTablePrefix`: lowercase only, so the binding is exact under case folding. */
const SQLITE_SHARING_PREFIX = /^[a-z_][a-z0-9_]*$/;
/** Every adapter identifier is at most 63 ASCII bytes. */
const MAX_IDENTIFIER_BYTES = 63;
/** PostgreSQL `tenant-key-codec.ts` `UUID_CANONICAL`: the stored form of a uuid tenant key. */
const UUID_CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** SQLite application-table read aliases (`schema.ts`), refused as column names. */
const SQLITE_RESERVED_COLUMNS: readonly string[] = [
	"__rolebook_sharing_revision",
	"__rolebook_resource_version",
];
/** The 1B.2b ledger migration derives every index name under this prefix in the ledger's namespace. */
const LEDGER_DERIVED_PREFIX = "rblm_";

export const DEFAULT_SHARING_REVISION_COLUMN = "rolebook_sharing_revision";
export const DEFAULT_CONTROL_PREFIX = "rolebook_control";
/** Longest prefix whose derived names all fit 63 bytes (`_rolebook_idempotency_resource_fk`). */
export const MAX_SHARING_TABLE_PREFIX = 30;
/** PostgreSQL: `_hierarchy_admission_bootstrap_immutable` (40 bytes) must fit. */
export const MAX_POSTGRES_CONTROL_PREFIX = 23;
/** SQLite: `_hierarchy_admission_issuer_immutable` (37 bytes) must fit. */
export const MAX_SQLITE_CONTROL_PREFIX = 26;

/** The most families a catalog names (re-exported unchanged by the binding capture). */
export const MAX_BINDING_FAMILIES = 64;

const DESCRIPTOR_BINDING_TABLE = "rolebook_sharing_descriptor_binding";
const ACCESS_DELIVERY_ORIGIN_TABLE = "rolebook_access_delivery_origin";
const DESCRIPTOR_HIERARCHY_BINDING_TABLE = "rolebook_descriptor_hierarchy_binding";

export type SharingTableRole =
	| "owner"
	| "member"
	| "invitation"
	| "audit"
	| "idempotency"
	| "lifecycle"
	| "revisionFloor"
	| "importReceipt";

/**
 * What a relation holds, for the later inspection. A classification of the role, never a claim
 * about present content: `migration_seed` rows may exist after a correct migration, and nothing
 * here says any table is empty.
 */
export type CatalogContent =
	/** Application rows Rolebook reads (Better Auth sources, resource tables). */
	| "application_data"
	/** The 1B.1 membership ledger. */
	| "ledger_state"
	/** One row per migrated family, fully determined by the plan's `registrations`. */
	| "exact_registration"
	/** A row the migration may write; its live-only fields are never predicted here. */
	| "migration_seed"
	/** Grants, ownership, admission and other authority state. */
	| "authority_state"
	/** Idempotency, replay receipts, lifecycle journals and resumable progress. */
	| "retry_state"
	/** Append-only audit history. */
	| "history";

/** [role, suffix, content], in `sharingTables` order. */
const SHARING_TABLES: readonly (readonly [SharingTableRole, string, CatalogContent])[] = [
	["owner", "_rolebook_owner", "authority_state"],
	["member", "_rolebook_member", "authority_state"],
	["invitation", "_rolebook_invitation", "authority_state"],
	["audit", "_rolebook_audit", "history"],
	["idempotency", "_rolebook_idempotency", "retry_state"],
	["lifecycle", "_rolebook_lifecycle", "retry_state"],
	["revisionFloor", "_rolebook_revision_floor", "authority_state"],
	["importReceipt", "_rolebook_import_receipt", "retry_state"],
];

/** Named family indexes: [table role or "resource", suffix]. The tenant-resource key is on the resource. */
type FamilyIndex = readonly [SharingTableRole | "resource", string];
const FAMILY_INDEXES_COMMON: readonly FamilyIndex[] = [
	["resource", "_rolebook_owner_resource_key"],
	["owner", "_rolebook_owner_subject_idx"],
	["member", "_rolebook_member_subject_idx"],
	["audit", "_rolebook_audit_resource_idx"],
	["audit", "_rolebook_audit_incarnation_idx"],
	["idempotency", "_rolebook_idempotency_created_idx"],
	["idempotency", "_rolebook_idempotency_tenant_idx"],
];
const FAMILY_INDEXES: Readonly<Record<Dialect, readonly FamilyIndex[]>> = {
	postgres: [...FAMILY_INDEXES_COMMON, ["audit", "_rolebook_audit_dpos_idx"]],
	sqlite: [...FAMILY_INDEXES_COMMON, ["audit", "_rolebook_audit_delivery_idx"]],
};
/** Named live foreign keys (both adapters): checked for length only, they are no relations. */
const FAMILY_CONSTRAINTS: readonly string[] = [
	"_rolebook_owner_resource_fk",
	"_rolebook_member_resource_fk",
	"_rolebook_invitation_resource_fk",
	"_rolebook_idempotency_resource_fk",
];
/** SQLite resource-table triggers: the key guard and the delete cleanup. */
const SQLITE_FAMILY_TRIGGERS: readonly string[] = [
	"_rolebook_key_guard",
	"_rolebook_delete_cleanup",
];

export type ControlTableRole =
	| "barrier"
	| "admission"
	| "hierarchyTenant"
	| "link"
	| "authoritySemantics"
	| "inventory"
	| "principalGeneration"
	| "descriptorProfile"
	| "policyIssuer"
	| "tenantKeyCodec"
	| "admissionBootstrap"
	| "controlReceipt"
	| "verifierProgress"
	| "groupGraph"
	| "groupNode"
	| "groupEdge"
	| "groupRepair";

type ControlTable = readonly [ControlTableRole, string, CatalogContent];
const control = (dialectSpecific: ControlTable): readonly ControlTable[] => [
	["barrier", "_tenant_writer_barrier", "authority_state"],
	["admission", "_hierarchy_admission", "authority_state"],
	["hierarchyTenant", "_hierarchy_tenant", "authority_state"],
	["link", "_hierarchy_link", "authority_state"],
	["authoritySemantics", "_hierarchy_authority_semantics_v1", "authority_state"],
	["inventory", "_hierarchy_inventory", "retry_state"],
	["principalGeneration", "_principal_generation", "authority_state"],
	["descriptorProfile", "_descriptor_profile", "exact_registration"],
	["policyIssuer", "_policy_issuer", "authority_state"],
	dialectSpecific,
	["controlReceipt", "_control_receipt", "retry_state"],
	["verifierProgress", "_hierarchy_verifier_progress", "retry_state"],
	["groupGraph", "_group_graph", "authority_state"],
	["groupNode", "_group_node", "authority_state"],
	["groupEdge", "_group_edge", "authority_state"],
	["groupRepair", "_group_repair", "retry_state"],
];
/** The full 16-table control profile, in `hierarchyControlTables` order. */
const CONTROL_TABLES: Readonly<Record<Dialect, readonly ControlTable[]>> = {
	postgres: control(["tenantKeyCodec", "_tenant_key_codec", "migration_seed"]),
	sqlite: control(["admissionBootstrap", "_admission_bootstrap", "authority_state"]),
};
const CONTROL_INDEXES: readonly (readonly [ControlTableRole, string])[] = [
	["groupEdge", "_group_edge_high"],
	["link", "_hierarchy_link_children_idx"],
	["link", "_hierarchy_link_type_idx"],
];
/** Named control triggers: [table role, suffix]. */
const CONTROL_TRIGGERS: Readonly<
	Record<Dialect, readonly (readonly [ControlTableRole, string])[]>
> = {
	postgres: [
		["barrier", "_tenant_writer_barrier_refuse_delete"],
		["barrier", "_tenant_writer_barrier_refuse_truncate"],
		["admission", "_hierarchy_admission_refuse_delete"],
		["admission", "_hierarchy_admission_refuse_truncate"],
		["admission", "_hierarchy_admission_codec_guard"],
		["admission", "_hierarchy_admission_issuer_immutable"],
		["admission", "_hierarchy_admission_bootstrap_immutable"],
		["descriptorProfile", "_descriptor_profile_refuse_delete"],
		["descriptorProfile", "_descriptor_profile_refuse_truncate"],
		["descriptorProfile", "_descriptor_profile_refuse_update"],
		["policyIssuer", "_policy_issuer_refuse_delete"],
		["policyIssuer", "_policy_issuer_refuse_truncate"],
		["policyIssuer", "_policy_issuer_refuse_update"],
		["tenantKeyCodec", "_tenant_key_codec_refuse_delete"],
		["tenantKeyCodec", "_tenant_key_codec_refuse_truncate"],
		["tenantKeyCodec", "_tenant_key_codec_transition"],
		["controlReceipt", "_control_receipt_refuse_update"],
	],
	sqlite: [
		["barrier", "_tenant_writer_barrier_refuse_delete"],
		["admission", "_hierarchy_admission_refuse_delete"],
		["admission", "_hierarchy_admission_issuer_immutable"],
		["descriptorProfile", "_descriptor_profile_refuse_adoption"],
		["descriptorProfile", "_descriptor_profile_refuse_delete"],
		["descriptorProfile", "_descriptor_profile_refuse_rebind"],
		["descriptorProfile", "_descriptor_profile_refuse_update"],
		["policyIssuer", "_policy_issuer_refuse_delete"],
		["policyIssuer", "_policy_issuer_refuse_update"],
		["admissionBootstrap", "_admission_bootstrap_bind"],
		["admissionBootstrap", "_admission_bootstrap_digest_immutable"],
		["admissionBootstrap", "_admission_bootstrap_refuse_delete"],
		["controlReceipt", "_control_receipt_refuse_update"],
	],
};
/** PostgreSQL control functions and named foreign keys: checked for length only. */
const POSTGRES_CONTROL_NAMES_LENGTH_ONLY: readonly string[] = [
	"_admission_bootstrap_guard",
	"_admission_codec_guard",
	"_admission_issuer_guard",
	"_binding_profile_guard",
	"_control_receipt_immutable",
	"_hierarchy_refuse_delete",
	"_tenant_key_codec_guard",
	"_group_edge_child_fk",
	"_group_edge_parent_fk",
	"_hierarchy_link_parent_fk",
];
/** Fixed-name triggers on the shared registries: [table, trigger]. */
const SHARED_TRIGGERS: Readonly<Record<Dialect, readonly (readonly [string, string])[]>> = {
	postgres: [[DESCRIPTOR_BINDING_TABLE, "rolebook_binding_profile_immutable"]],
	sqlite: [
		[DESCRIPTOR_HIERARCHY_BINDING_TABLE, "rolebook_descriptor_hierarchy_binding_refuse_delete"],
		[DESCRIPTOR_HIERARCHY_BINDING_TABLE, "rolebook_descriptor_hierarchy_binding_refuse_update"],
	],
};

/** Descriptor fields of the kit's adapters that select an extension this subset refuses. */
const DESCRIPTOR_EXTENSIONS: readonly string[] = ["governance", "delegation"];
/** Kit options that configure an extension this subset refuses. */
const OPTION_EXTENSIONS: readonly string[] = [
	"policyStore",
	"teams",
	"mapWorkspaceAssignments",
	"delegated",
];
/** Nonphysical descriptor fields: allowed, never invoked, read or retained. */
const NONPHYSICAL_FIELDS: readonly string[] = [
	"resourceFromRow",
	"resourceVersion",
	"resourceColumns",
];
const POSTGRES_ONLY_FIELDS: readonly string[] = ["tenantSqlType", "resourceSqlType"];
/** The kit's `MAX_DESCRIPTOR_LIST` (`factory.ts`): the most `resourceColumns` entries it captures. */
const MAX_RESOURCE_COLUMNS = 1024;

// ---------------------------------------------------------------------------------------------
// Input and output contract
// ---------------------------------------------------------------------------------------------

/**
 * The data projection of one kit descriptor (`PostgresTableDescriptor` / `SqliteTableDescriptor`
 * in `storage-types.ts`). Callbacks may be present and are ignored; none is required.
 */
export interface CatalogDescriptorProjection {
	readonly resourceType: string;
	readonly table: string | readonly string[];
	readonly tenantColumn: string;
	readonly idColumn: string;
	/** PostgreSQL only. */
	readonly tenantSqlType?: "text" | "uuid";
	/** PostgreSQL only. */
	readonly resourceSqlType?: "text" | "uuid";
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn?: string;
	readonly sharingTablePrefix: string;
	/** PostgreSQL `{ schema, prefix? }`; SQLite `{ prefix? }`. */
	readonly hierarchyControl?: { readonly schema?: string; readonly prefix?: string };
	readonly resourceFromRow?: unknown;
	readonly resourceVersion?: unknown;
	readonly resourceColumns?: unknown;
}

export interface MembershipCatalogOptions {
	/** The expected families: a dense list of distinct resource types. */
	readonly resourceTypes: readonly string[];
	/** Exactly one descriptor per listed resource type, keyed by it. */
	readonly descriptors: Readonly<Record<string, CatalogDescriptorProjection>>;
	/** PostgreSQL only, required there: the one explicit schema of every Sharing table. */
	readonly sharingSchema?: string;
}

/**
 * One already captured ledger relation, structurally: only its `name` is read. Its quoted SQL, when
 * present (the binding capture's `LedgerRelation`), never defines identity.
 */
export interface CatalogLedgerRelation {
	readonly name: string;
	readonly sql?: string;
}

/** The already captured source and resolved ledger names (`CapturedBinding` parts). */
export interface MembershipCatalogContext {
	readonly source: SourceConfiguration;
	readonly ledger: {
		/** PostgreSQL: the explicit ledger schema. SQLite: `undefined`. */
		readonly schema: string | undefined;
		readonly deployment: CatalogLedgerRelation;
		readonly families: CatalogLedgerRelation;
		readonly bindings: CatalogLedgerRelation;
	};
}

/** The canonical per-family storage object (Neon §4.2). PostgreSQL-only slots are `null` on SQLite. */
export interface FamilyStorageConfiguration {
	readonly descriptorBinding: string;
	readonly hierarchyControl: {
		readonly prefix: string;
		readonly profileId: string;
		readonly schema: string | null;
	};
	readonly idColumn: string;
	readonly resourceSchema: string | null;
	readonly resourceSqlType: "text" | "uuid" | null;
	readonly resourceTable: string;
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn: string;
	readonly sharingSchema: string | null;
	readonly sharingTablePrefix: string;
	readonly tenantColumn: string;
	readonly tenantSqlType: "text" | "uuid" | null;
}

/**
 * The versioned catalog envelope (Neon §4.2). The extension slots are `null`: the declared
 * baseline only, never an observation that an extension is absent.
 */
export interface CatalogConfiguration {
	readonly version: 1;
	readonly dialect: Dialect;
	readonly sharingSchema: string | null;
	readonly families: Readonly<Record<string, FamilyStorageConfiguration>>;
	readonly extensions: {
		readonly accessChangeDelivery: null;
		readonly approvals: null;
		readonly delegation: null;
		readonly governance: null;
		readonly policyStore: null;
		readonly protectedWrites: null;
		readonly teams: null;
	};
}

export type CatalogRelationRole =
	| "source_user"
	| "source_membership"
	| "ledger_deployment"
	| "ledger_families"
	| "ledger_bindings"
	| "resource"
	| `sharing_${SharingTableRole}`
	| "sharing_descriptor_binding"
	| "access_delivery_origin"
	| "descriptor_hierarchy_binding"
	| `control_${ControlTableRole}`;

/** One expected table: a structured identity (SQLite schema is always `main`) and its role. */
export interface CatalogRelation {
	readonly schema: string;
	readonly name: string;
	readonly role: CatalogRelationRole;
	/** The owning family, `null` for a source, ledger, shared registry or control table. */
	readonly family: string | null;
	readonly content: CatalogContent;
	/**
	 * PostgreSQL: Sharing consumers name this table unqualified, so a later check must prove it
	 * resolves to `schema` through the session `search_path`. Always `false` on SQLite.
	 */
	readonly resolvedUnqualified: boolean;
}

/** A named index the migrations create: in its table's schema, in the relation namespace. */
export interface CatalogIndex {
	readonly schema: string;
	readonly name: string;
	readonly table: string;
	readonly family: string | null;
}

/**
 * A named trigger the migrations create. SQLite: one case-insensitive trigger namespace per
 * schema. PostgreSQL: trigger names are local to their table.
 */
export interface CatalogTrigger {
	readonly schema: string;
	readonly name: string;
	readonly table: string;
	readonly family: string | null;
}

export interface PlannedFamily {
	readonly family: string;
	readonly storage: FamilyStorageConfiguration;
	/** `canonicalValueJson(storage)`. Expected metadata only: never enrolled or verified. */
	readonly expectedStorage: string;
	readonly resource: CatalogRelation;
	readonly sharing: Readonly<Record<SharingTableRole, CatalogRelation>>;
}

export interface PlannedControlProfile {
	/** PostgreSQL: the explicit control schema. SQLite: `main`. */
	readonly schema: string;
	readonly prefix: string;
	readonly profileId: string;
	readonly tables: Readonly<Partial<Record<ControlTableRole, CatalogRelation>>>;
}

export interface PostgresCatalogRegistrations {
	readonly dialect: "postgres";
	/** `rolebook_sharing_descriptor_binding`, one exact row per family. */
	readonly descriptorBindings: readonly {
		readonly sharingTablePrefix: string;
		readonly descriptorBinding: string;
		readonly hierarchyControlSchema: string;
		readonly hierarchyControlPrefix: string;
		readonly hierarchyControlProfileId: string;
	}[];
	/** `<control>_descriptor_profile`, one exact row per family. */
	readonly descriptorProfiles: readonly {
		readonly sharingTablePrefix: string;
		readonly resourceType: string;
		readonly descriptorBinding: string;
		readonly resourceSchema: string;
		readonly sharingSchema: string;
		readonly profileId: string;
	}[];
	/**
	 * `rolebook_access_delivery_origin`: a possible seed per family audit table. The migration skips
	 * it without the privilege to read the cluster identity; `cluster_id` is live-only and absent.
	 */
	readonly accessDeliveryOrigins: readonly { readonly auditTable: string; readonly epoch: 1 }[];
	/** `<control>_tenant_key_codec`: the possible seed header of a fresh profile. */
	readonly tenantKeyCodec: {
		readonly profileId: string;
		readonly state: "unbound";
		readonly codec: null;
		readonly version: 1;
	};
}

export interface SqliteCatalogRegistrations {
	readonly dialect: "sqlite";
	/** `main.rolebook_sharing_descriptor_binding`; `collation_validation` is live-only and absent. */
	readonly descriptorBindings: readonly {
		readonly sharingTablePrefix: string;
		readonly descriptorBinding: string;
	}[];
	readonly descriptorProfiles: readonly {
		readonly sharingTablePrefix: string;
		readonly resourceType: string;
		readonly descriptorBinding: string;
		readonly profileId: string;
	}[];
	/** `main.rolebook_descriptor_hierarchy_binding`, one exact row per family. */
	readonly descriptorHierarchyBindings: readonly {
		readonly sharingTablePrefix: string;
		readonly profileId: string;
	}[];
}

/** A deterministic, deeply frozen description of what a later inspection must check. */
export interface MembershipPhysicalCatalogPlan {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/** PostgreSQL: the explicit Sharing schema. SQLite: `null`. */
	readonly sharingSchema: string | null;
	/** PostgreSQL: the one tenant SQL type of every family. SQLite: `null`. */
	readonly tenantSqlType: "text" | "uuid" | null;
	/** In code-unit order of the family key. */
	readonly families: readonly PlannedFamily[];
	readonly control: PlannedControlProfile;
	/**
	 * Every expected table once, in a stable order: sources, ledger, control profile, shared
	 * registries, then each family's resource and eight Sharing tables. Not a lock order.
	 */
	readonly relations: readonly CatalogRelation[];
	readonly indexes: readonly CatalogIndex[];
	readonly triggers: readonly CatalogTrigger[];
	readonly registrations: PostgresCatalogRegistrations | SqliteCatalogRegistrations;
	readonly catalog: CatalogConfiguration;
	/** `canonicalValueJson(catalog)`. Expected metadata only: never enrolled or verified. */
	readonly expectedCatalog: string;
}

// ---------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------

/**
 * `capture`, after refusing any Proxy, callable or revoked ones included: its own-key and
 * descriptor reads would run traps, and a revoked one would throw a native `TypeError`.
 */
function record(
	value: unknown,
	where: string,
	allowed: readonly string[],
): Readonly<Record<string, unknown>> {
	if (types.isProxy(value)) invalid(`${where} must be a plain object`);
	return capture(value, where, allowed);
}

/**
 * The elements of a plain array of at most `max` entries, each an own data property read once,
 * else `undefined`. Planner-local and stricter than the earlier modules' list helper:
 *
 * - Any Proxy is refused first (callable, revoked and nested ones included), before
 *   `Array.isArray` or any reflection: `types.isProxy` runs no trap and never throws.
 * - Only an ordinary array whose prototype is `Array.prototype` (no subclass, no null-prototype
 *   array, not `Array.prototype` itself). Its `length` is then an own data property, so reading
 *   it runs no code, and the bound is checked before any key is listed.
 * - Its own keys are exactly `length` and the indices `0 .. length - 1`, each an enumerable data
 *   property: no hole, extra field, symbol or accessor. Counting keys alone is not enough (a hole
 *   can be offset by an extra key), so every index is also read by descriptor.
 *
 * No iterator, getter or trap of the caller's runs. Frozen arrays are ordinary arrays and pass.
 */
function list(value: unknown, where: string, max: number): unknown[] | undefined {
	if (types.isProxy(value)) invalid(`${where} must be an array, not a Proxy`);
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
	const length: number = value.length;
	if (length > max) return undefined;
	if (Reflect.ownKeys(value).length !== length + 1) return undefined;
	const items: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true)
			return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/** A nonphysical callback: absent or an ordinary function, never a Proxy. Never called. */
function callback(value: unknown, where: string): void {
	if (value === undefined) return;
	if (types.isProxy(value) || typeof value !== "function")
		invalid(`${where} must be a function, never a Proxy`);
}

const present = (value: Readonly<Record<string, unknown>>, key: string): boolean =>
	Object.hasOwn(value, key);

function systemSchema(schema: string): boolean {
	return schema.startsWith("pg_") || schema === "information_schema";
}

/** An explicit PostgreSQL schema: a SQL name that is neither a system nor a temporary schema. */
function postgresSchema(value: unknown, where: string): string {
	const schema = columnName(value, where);
	if (systemSchema(schema)) invalid(`${where} must not be a system or temporary schema`);
	return schema;
}

/** A name in a SQLite database: refused when SQLite reserves it (`sqlite_`, any case). */
function sqliteName(value: unknown, where: string): string {
	const name = columnName(value, where);
	if (name.toLowerCase().startsWith("sqlite_")) invalid(`${where} must not start with "sqlite_"`);
	return name;
}

interface CapturedContext {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	readonly tenantId: string | null;
	readonly user: { readonly schema: string; readonly name: string };
	readonly membership: { readonly schema: string; readonly name: string } | undefined;
	readonly ledger: {
		readonly schema: string;
		readonly deployment: string;
		readonly families: string;
		readonly bindings: string;
	};
}

function captureContext(context: unknown): CapturedContext {
	const root = record(context, "catalog context", ["source", "ledger"]);
	const source = record(root.source, "catalog context.source", [
		"dialect",
		"mode",
		"tenantId",
		"user",
		"membership",
	]);
	const dialect = source.dialect;
	if (dialect !== "postgres" && dialect !== "sqlite")
		invalid('catalog context.source.dialect must be "postgres" or "sqlite"');
	const mode = source.mode;
	if (mode !== "single" && mode !== "membership-table")
		invalid('catalog context.source.mode must be "single" or "membership-table"');
	const relation = (value: unknown, where: string, keys: readonly string[]) => {
		const table = record(value, where, keys);
		let schema: string;
		if (dialect === "sqlite") {
			if (table.schema !== null) invalid(`${where}.schema must be null on SQLite`);
			schema = "main";
		} else {
			if (table.schema === null)
				invalid(`${where}.schema is required on PostgreSQL (an explicit resolved schema)`);
			schema = postgresSchema(table.schema, `${where}.schema`);
		}
		const name =
			dialect === "sqlite"
				? sqliteName(table.table, `${where}.table`)
				: columnName(table.table, `${where}.table`);
		return Object.freeze({ schema, name });
	};
	const user = relation(source.user, "catalog context.source.user", [
		"schema",
		"table",
		"id",
		"incarnation",
		"eligibility",
	]);
	let tenantId: string | null;
	let membership: CapturedContext["membership"];
	if (mode === "single") {
		if (typeof source.tenantId !== "string" || source.tenantId.length === 0)
			invalid("catalog context.source.tenantId must be the pinned tenant in single mode");
		if (source.membership !== null)
			invalid("catalog context.source.membership must be null in single mode");
		tenantId = source.tenantId;
	} else {
		if (source.tenantId !== null)
			invalid("catalog context.source.tenantId must be null in membership-table mode");
		tenantId = null;
		membership = relation(source.membership, "catalog context.source.membership", [
			"schema",
			"table",
			"tenant",
			"subject",
			"tenure",
			"eligibility",
		]);
	}
	const ledger = record(root.ledger, "catalog context.ledger", [
		"schema",
		"deployment",
		"families",
		"bindings",
	]);
	let ledgerSchema: string;
	if (dialect === "sqlite") {
		if (ledger.schema !== undefined) invalid("catalog context.ledger.schema is PostgreSQL only");
		ledgerSchema = "main";
	} else {
		if (ledger.schema === undefined)
			invalid("catalog context.ledger.schema is required on PostgreSQL (an explicit schema)");
		ledgerSchema = postgresSchema(ledger.schema, "catalog context.ledger.schema");
	}
	// Only the name: caller-supplied SQL text never defines identity.
	const ledgerName = (key: "deployment" | "families" | "bindings") => {
		const where = `catalog context.ledger.${key}`;
		const entry = record(ledger[key], where, ["name", "sql"]);
		return dialect === "sqlite"
			? sqliteName(entry.name, `${where}.name`)
			: columnName(entry.name, `${where}.name`);
	};
	return {
		dialect,
		mode,
		tenantId,
		user,
		membership,
		ledger: Object.freeze({
			schema: ledgerSchema,
			deployment: ledgerName("deployment"),
			families: ledgerName("families"),
			bindings: ledgerName("bindings"),
		}),
	};
}

interface CapturedFamily {
	readonly family: string;
	readonly resourceSchema: string; // SQLite: "main"
	readonly resourceTable: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly tenantSqlType: "text" | "uuid" | null;
	readonly resourceSqlType: "text" | "uuid" | null;
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn: string;
	readonly sharingTablePrefix: string;
	readonly controlSchema: string; // SQLite: "main"
	readonly controlPrefix: string;
}

function sqlType(value: unknown, where: string): "text" | "uuid" {
	if (value === undefined) return "text";
	if (value !== "text" && value !== "uuid") invalid(`${where} must be "text" or "uuid"`);
	return value;
}

function captureDescriptor(value: unknown, key: string, dialect: Dialect): CapturedFamily {
	const where = `descriptors.${key}`;
	const fields = [
		"resourceType",
		"table",
		"tenantColumn",
		"idColumn",
		"resourceVersionColumn",
		"sharingRevisionColumn",
		"sharingTablePrefix",
		"hierarchyControl",
		...POSTGRES_ONLY_FIELDS,
		...NONPHYSICAL_FIELDS,
		...DESCRIPTOR_EXTENSIONS,
	];
	const descriptor = record(value, where, fields);
	for (const extension of DESCRIPTOR_EXTENSIONS)
		if (present(descriptor, extension))
			invalid(`${where}.${extension} is not supported by the membership catalog`);
	if (dialect === "sqlite")
		for (const field of POSTGRES_ONLY_FIELDS)
			if (present(descriptor, field)) invalid(`${where}.${field} is PostgreSQL only`);
	// Nonphysical fields are never invoked, retained or part of the catalog: only their shape is
	// checked, as the adapters would accept them.
	callback(descriptor.resourceFromRow, `${where}.resourceFromRow`);
	callback(descriptor.resourceVersion, `${where}.resourceVersion`);
	if (descriptor.resourceColumns !== undefined) {
		const columns = list(
			descriptor.resourceColumns,
			`${where}.resourceColumns`,
			MAX_RESOURCE_COLUMNS,
		);
		if (columns === undefined)
			invalid(
				`${where}.resourceColumns must be an array of at most ${MAX_RESOURCE_COLUMNS} column names: plain, dense, with no other field`,
			);
		// Each one unqualified column name in the adapter's grammar. Empty, repeated or overlapping
		// selections are valid: both adapters collapse the select list through a Set.
		for (const [index, column] of columns.entries())
			if (dialect === "sqlite") sqliteName(column, `${where}.resourceColumns[${index}]`);
			else columnName(column, `${where}.resourceColumns[${index}]`);
	}
	if (descriptor.resourceType !== key)
		invalid(`${where}.resourceType must be exactly its key "${key}"`);

	const name = (field: string) =>
		dialect === "sqlite"
			? sqliteName(descriptor[field], `${where}.${field}`)
			: columnName(descriptor[field], `${where}.${field}`);

	let resourceSchema: string;
	let resourceTable: string;
	const table = descriptor.table;
	if (dialect === "postgres") {
		let parts: unknown[] | undefined;
		if (typeof table === "string") parts = table.split(".");
		else parts = list(table, `${where}.table`, 2);
		if (parts === undefined || parts.length !== 2)
			invalid(`${where}.table must be schema-qualified: "schema.table" or a [schema, table] pair`);
		resourceSchema = postgresSchema(parts[0], `${where}.table schema`);
		resourceTable = columnName(parts[1], `${where}.table name`);
	} else {
		if (typeof table !== "string" || table.includes("."))
			invalid(`${where}.table must be one unqualified SQLite table name in main`);
		resourceSchema = "main";
		resourceTable = sqliteName(table, `${where}.table`);
	}

	const tenantColumn = name("tenantColumn");
	const idColumn = name("idColumn");
	const resourceVersionColumn = name("resourceVersionColumn");
	const sharingRevisionColumn =
		descriptor.sharingRevisionColumn === undefined
			? DEFAULT_SHARING_REVISION_COLUMN
			: name("sharingRevisionColumn");
	const columns = [tenantColumn, idColumn, resourceVersionColumn, sharingRevisionColumn];
	if (dialect === "sqlite")
		for (const column of columns)
			if (SQLITE_RESERVED_COLUMNS.includes(column))
				invalid(`${where}: "${column}" is reserved for the SQLite adapter's read alias`);
	if (new Set(columns.map((column) => nameKey(column, dialect))).size !== columns.length)
		invalid(
			`${where} must name distinct tenant, ID, resource-version and sharing-revision columns`,
		);

	const prefix = descriptor.sharingTablePrefix;
	if (
		typeof prefix !== "string" ||
		!(dialect === "sqlite" ? SQLITE_SHARING_PREFIX : IDENTIFIER).test(prefix)
	)
		invalid(
			dialect === "sqlite"
				? `${where}.sharingTablePrefix must use only lowercase letters, digits and "_", not starting with a digit`
				: `${where}.sharingTablePrefix must be a SQL identifier of ASCII letters, digits or "_"`,
		);
	if (prefix.length > MAX_SHARING_TABLE_PREFIX)
		invalid(
			`${where}.sharingTablePrefix must be at most ${MAX_SHARING_TABLE_PREFIX} characters, so every derived name fits ${MAX_IDENTIFIER_BYTES} bytes`,
		);

	let controlSchema: string;
	let controlPrefix = DEFAULT_CONTROL_PREFIX;
	const maxControl =
		dialect === "postgres" ? MAX_POSTGRES_CONTROL_PREFIX : MAX_SQLITE_CONTROL_PREFIX;
	if (descriptor.hierarchyControl === undefined) {
		// PostgreSQL: the schema of the qualified resource table; SQLite: main.
		controlSchema = resourceSchema;
	} else {
		const hc = record(
			descriptor.hierarchyControl,
			`${where}.hierarchyControl`,
			dialect === "postgres" ? ["schema", "prefix"] : ["prefix"],
		);
		controlSchema =
			dialect === "postgres"
				? postgresSchema(hc.schema, `${where}.hierarchyControl.schema`)
				: "main";
		if (hc.prefix !== undefined) {
			if (typeof hc.prefix !== "string" || !IDENTIFIER.test(hc.prefix))
				invalid(`${where}.hierarchyControl.prefix must be a SQL identifier`);
			controlPrefix = hc.prefix;
		}
	}
	if (controlPrefix.length > maxControl)
		invalid(
			`${where}.hierarchyControl.prefix must be at most ${maxControl} characters, so every derived name fits ${MAX_IDENTIFIER_BYTES} bytes`,
		);
	if (dialect === "sqlite" && controlPrefix.toLowerCase().startsWith("sqlite_"))
		invalid(`${where}.hierarchyControl.prefix must not start with "sqlite_"`);

	return {
		family: key,
		resourceSchema,
		resourceTable,
		tenantColumn,
		idColumn,
		tenantSqlType:
			dialect === "postgres" ? sqlType(descriptor.tenantSqlType, `${where}.tenantSqlType`) : null,
		resourceSqlType:
			dialect === "postgres"
				? sqlType(descriptor.resourceSqlType, `${where}.resourceSqlType`)
				: null,
		resourceVersionColumn,
		sharingRevisionColumn,
		sharingTablePrefix: prefix,
		controlSchema,
		controlPrefix,
	};
}

function captureOptions(
	options: unknown,
	dialect: Dialect,
): { readonly families: readonly CapturedFamily[]; readonly sharingSchema: string | null } {
	const root = record(options, "catalog", [
		"resourceTypes",
		"descriptors",
		"sharingSchema",
		...OPTION_EXTENSIONS,
	]);
	for (const extension of OPTION_EXTENSIONS)
		if (present(root, extension))
			invalid(`catalog.${extension} is not supported by the membership catalog`);
	let sharingSchema: string | null = null;
	if (dialect === "postgres") {
		if (root.sharingSchema === undefined)
			invalid("catalog.sharingSchema is required on PostgreSQL (one explicit schema)");
		sharingSchema = postgresSchema(root.sharingSchema, "catalog.sharingSchema");
	} else if (present(root, "sharingSchema")) invalid("catalog.sharingSchema is PostgreSQL only");

	const listed = list(root.resourceTypes, "catalog.resourceTypes", MAX_BINDING_FAMILIES);
	if (listed === undefined || listed.length === 0)
		invalid(
			`catalog.resourceTypes must be a dense, non-empty array of at most ${MAX_BINDING_FAMILIES} resource types`,
		);
	const resourceTypes: string[] = [];
	for (const [index, item] of listed.entries()) {
		if (typeof item !== "string" || !RESOURCE_TYPE.test(item))
			invalid(
				`catalog.resourceTypes[${index}] must be a lowercase letter followed by at most 127 lowercase letters, digits or "_"`,
			);
		if (resourceTypes.includes(item))
			invalid(`catalog.resourceTypes[${index}] "${item}" is listed more than once`);
		resourceTypes.push(item);
	}
	// Exact set agreement in both directions: an unlisted key is unknown, a listed one required.
	const descriptors = record(root.descriptors, "catalog.descriptors", resourceTypes);
	for (const resourceType of resourceTypes)
		if (!present(descriptors, resourceType))
			invalid(`catalog.descriptors.${resourceType} is missing`);

	const families = resourceTypes
		.slice()
		.sort(codeUnitOrder)
		.map((resourceType) => captureDescriptor(descriptors[resourceType], resourceType, dialect));
	return { families, sharingSchema };
}

function codeUnitOrder(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** A null-prototype record, so keys such as `constructor` are only ever the configured ones. */
function keyed<T>(entries: readonly (readonly [string, T])[]): Record<string, T> {
	const result: Record<string, T> = Object.create(null);
	for (const [key, value] of entries) result[key] = value;
	return result;
}

/**
 * Plan the physical catalog of the expected families. Throws `RolebookConfigurationError`
 * (`INVALID_OPTIONS`) for anything outside the supported subset; never touches a database.
 */
export function planMembershipPhysicalCatalog(
	options: unknown,
	context: unknown,
): MembershipPhysicalCatalogPlan {
	const ctx = captureContext(context);
	const { dialect } = ctx;
	const { families, sharingSchema } = captureOptions(options, dialect);
	const sharingNamespace = sharingSchema ?? "main";

	// One resolved control profile, spelled exactly the same by every family.
	const first = families[0] as CapturedFamily;
	for (const family of families)
		if (
			family.controlSchema !== first.controlSchema ||
			family.controlPrefix !== first.controlPrefix
		)
			invalid(
				`descriptors.${family.family} resolves another hierarchy control profile than descriptors.${first.family}: every family must use one profile`,
			);
	const controlSchema = first.controlSchema;
	const controlPrefix = first.controlPrefix;
	const profileId = JSON.stringify([controlSchema, controlPrefix]);

	// One tenant SQL type across the deployment (PostgreSQL).
	const tenantSqlType = first.tenantSqlType;
	for (const family of families)
		if (family.tenantSqlType !== tenantSqlType)
			invalid(
				`descriptors.${family.family}.tenantSqlType differs from descriptors.${first.family}: one tenant type is shared by every family`,
			);
	if (
		tenantSqlType === "uuid" &&
		ctx.mode === "single" &&
		!UUID_CANONICAL.test(ctx.tenantId as string)
	)
		invalid(
			"the pinned single-mode tenantId must be a canonical lowercase UUID when tenantSqlType is uuid",
		);

	// ---- names, with every derived identifier within the adapters' limit
	const derived = (name: string, what: string): string => {
		if (name.length > MAX_IDENTIFIER_BYTES)
			invalid(`${what} derives "${name}", longer than ${MAX_IDENTIFIER_BYTES} bytes`);
		return name;
	};
	for (const family of families) {
		for (const suffix of FAMILY_CONSTRAINTS)
			derived(`${family.sharingTablePrefix}${suffix}`, `descriptors.${family.family}`);
	}
	if (dialect === "postgres")
		for (const suffix of POSTGRES_CONTROL_NAMES_LENGTH_ONLY)
			derived(`${controlPrefix}${suffix}`, "hierarchyControl.prefix");

	const relations: CatalogRelation[] = [];
	const indexes: CatalogIndex[] = [];
	const triggers: CatalogTrigger[] = [];
	const relation = (
		schema: string,
		name: string,
		role: CatalogRelationRole,
		family: string | null,
		content: CatalogContent,
		resolvedUnqualified = false,
	): CatalogRelation => {
		const entry: CatalogRelation = { schema, name, role, family, content, resolvedUnqualified };
		relations.push(entry);
		return entry;
	};

	relation(ctx.user.schema, ctx.user.name, "source_user", null, "application_data");
	if (ctx.membership !== undefined)
		relation(
			ctx.membership.schema,
			ctx.membership.name,
			"source_membership",
			null,
			"application_data",
		);
	relation(ctx.ledger.schema, ctx.ledger.deployment, "ledger_deployment", null, "ledger_state");
	relation(ctx.ledger.schema, ctx.ledger.families, "ledger_families", null, "ledger_state");
	relation(ctx.ledger.schema, ctx.ledger.bindings, "ledger_bindings", null, "ledger_state");

	const controlTables: Partial<Record<ControlTableRole, CatalogRelation>> = Object.create(null);
	for (const [role, suffix, content] of CONTROL_TABLES[dialect])
		controlTables[role] = relation(
			controlSchema,
			derived(`${controlPrefix}${suffix}`, "hierarchyControl.prefix"),
			`control_${role}`,
			null,
			content,
		);
	const controlTable = (role: ControlTableRole) => (controlTables[role] as CatalogRelation).name;
	for (const [role, suffix] of CONTROL_INDEXES)
		indexes.push({
			schema: controlSchema,
			name: derived(`${controlPrefix}${suffix}`, "hierarchyControl.prefix"),
			table: controlTable(role),
			family: null,
		});
	for (const [role, suffix] of CONTROL_TRIGGERS[dialect])
		triggers.push({
			schema: controlSchema,
			name: derived(`${controlPrefix}${suffix}`, "hierarchyControl.prefix"),
			table: controlTable(role),
			family: null,
		});

	const unqualified = dialect === "postgres";
	relation(
		sharingNamespace,
		DESCRIPTOR_BINDING_TABLE,
		"sharing_descriptor_binding",
		null,
		"exact_registration",
		unqualified,
	);
	if (dialect === "postgres")
		relation(
			sharingNamespace,
			ACCESS_DELIVERY_ORIGIN_TABLE,
			"access_delivery_origin",
			null,
			"migration_seed",
			true,
		);
	else
		relation(
			"main",
			DESCRIPTOR_HIERARCHY_BINDING_TABLE,
			"descriptor_hierarchy_binding",
			null,
			"exact_registration",
		);
	for (const [table, name] of SHARED_TRIGGERS[dialect])
		triggers.push({ schema: sharingNamespace, name, table, family: null });

	const planned: PlannedFamily[] = [];
	for (const family of families) {
		const where = `descriptors.${family.family}`;
		const prefix = family.sharingTablePrefix;
		const resource = relation(
			family.resourceSchema,
			family.resourceTable,
			"resource",
			family.family,
			"application_data",
		);
		const sharing = keyed(
			SHARING_TABLES.map(([role, suffix, content]) => [
				role,
				relation(
					sharingNamespace,
					derived(`${prefix}${suffix}`, `${where}.sharingTablePrefix`),
					`sharing_${role}`,
					family.family,
					content,
					unqualified,
				),
			]),
		) as Record<SharingTableRole, CatalogRelation>;
		for (const [role, suffix] of FAMILY_INDEXES[dialect]) {
			const on = role === "resource" ? resource : sharing[role];
			indexes.push({
				// An index lives in its table's schema: the tenant-resource key in the resource schema.
				schema: on.schema,
				name: derived(`${prefix}${suffix}`, `${where}.sharingTablePrefix`),
				table: on.name,
				family: family.family,
			});
		}
		if (dialect === "sqlite")
			for (const suffix of SQLITE_FAMILY_TRIGGERS)
				triggers.push({
					schema: "main",
					name: derived(`${prefix}${suffix}`, `${where}.sharingTablePrefix`),
					table: resource.name,
					family: family.family,
				});

		const qualifiedTable =
			dialect === "postgres"
				? `${family.resourceSchema}.${family.resourceTable}`
				: family.resourceTable;
		const descriptorBinding = [
			family.family,
			qualifiedTable,
			family.tenantColumn,
			family.idColumn,
			...(dialect === "postgres"
				? [family.tenantSqlType as string, family.resourceSqlType as string]
				: []),
			family.resourceVersionColumn,
			family.sharingRevisionColumn,
		].join("|");
		const storage: FamilyStorageConfiguration = {
			descriptorBinding,
			hierarchyControl: {
				prefix: controlPrefix,
				profileId,
				schema: dialect === "postgres" ? controlSchema : null,
			},
			idColumn: family.idColumn,
			resourceSchema: dialect === "postgres" ? family.resourceSchema : null,
			resourceSqlType: family.resourceSqlType,
			resourceTable: family.resourceTable,
			resourceVersionColumn: family.resourceVersionColumn,
			sharingRevisionColumn: family.sharingRevisionColumn,
			sharingSchema,
			sharingTablePrefix: prefix,
			tenantColumn: family.tenantColumn,
			tenantSqlType: family.tenantSqlType,
		};
		planned.push({
			family: family.family,
			storage,
			expectedStorage: canonicalValueJson(storage),
			resource,
			sharing,
		});
	}

	checkNamespaces(dialect, ctx.ledger.schema, relations, indexes, triggers);

	const registrations: PostgresCatalogRegistrations | SqliteCatalogRegistrations =
		dialect === "postgres"
			? {
					dialect,
					descriptorBindings: planned.map(({ storage }) => ({
						sharingTablePrefix: storage.sharingTablePrefix,
						descriptorBinding: storage.descriptorBinding,
						hierarchyControlSchema: controlSchema,
						hierarchyControlPrefix: controlPrefix,
						hierarchyControlProfileId: profileId,
					})),
					descriptorProfiles: planned.map(({ family, storage }) => ({
						sharingTablePrefix: storage.sharingTablePrefix,
						resourceType: family,
						descriptorBinding: storage.descriptorBinding,
						resourceSchema: storage.resourceSchema as string,
						sharingSchema: sharingNamespace,
						profileId,
					})),
					accessDeliveryOrigins: planned.map(({ sharing }) => ({
						auditTable: sharing.audit.name,
						epoch: 1 as const,
					})),
					tenantKeyCodec: { profileId, state: "unbound", codec: null, version: 1 },
				}
			: {
					dialect,
					descriptorBindings: planned.map(({ storage }) => ({
						sharingTablePrefix: storage.sharingTablePrefix,
						descriptorBinding: storage.descriptorBinding,
					})),
					descriptorProfiles: planned.map(({ family, storage }) => ({
						sharingTablePrefix: storage.sharingTablePrefix,
						resourceType: family,
						descriptorBinding: storage.descriptorBinding,
						profileId,
					})),
					descriptorHierarchyBindings: planned.map(({ storage }) => ({
						sharingTablePrefix: storage.sharingTablePrefix,
						profileId,
					})),
				};

	const catalog: CatalogConfiguration = {
		version: 1,
		dialect,
		sharingSchema,
		families: keyed(planned.map(({ family, storage }) => [family, storage])),
		extensions: {
			accessChangeDelivery: null,
			approvals: null,
			delegation: null,
			governance: null,
			policyStore: null,
			protectedWrites: null,
			teams: null,
		},
	};

	return deepFreeze({
		dialect,
		mode: ctx.mode,
		sharingSchema,
		tenantSqlType,
		families: planned,
		control: {
			schema: controlSchema,
			prefix: controlPrefix,
			profileId,
			tables: controlTables,
		},
		relations,
		indexes,
		triggers,
		registrations,
		catalog,
		expectedCatalog: canonicalValueJson(catalog),
	});
}

/**
 * Every table and named index is distinct in its schema's relation namespace (SQLite: tables and
 * indexes share one case-insensitive namespace in `main`), every named trigger in its namespace
 * (SQLite: one per schema, case-insensitive; PostgreSQL: per table), nothing in the ledger's
 * namespace takes the ledger migration's derived prefix, and nothing in a SQLite database takes
 * the reserved `sqlite_` prefix. Names a database generates itself are a live inspection concern.
 */
function checkNamespaces(
	dialect: Dialect,
	ledgerSchema: string,
	relations: readonly CatalogRelation[],
	indexes: readonly CatalogIndex[],
	triggers: readonly CatalogTrigger[],
): void {
	const key = (...parts: string[]) => parts.map((part) => nameKey(part, dialect)).join("\0");
	const describe = (schema: string, name: string) => `"${schema}"."${name}"`;
	const objects = new Map<string, string>();
	const claim = (schema: string, name: string, what: string) => {
		if (nameKey(name, dialect).startsWith(LEDGER_DERIVED_PREFIX) && schema === ledgerSchema)
			invalid(
				`${what} ${describe(schema, name)} takes the ledger migration's reserved "${LEDGER_DERIVED_PREFIX}" prefix`,
			);
		if (dialect === "sqlite" && name.toLowerCase().startsWith("sqlite_"))
			invalid(`${what} ${describe(schema, name)} takes SQLite's reserved "sqlite_" prefix`);
		const id = key(schema, name);
		const earlier = objects.get(id);
		if (earlier !== undefined)
			invalid(`${what} ${describe(schema, name)} collides with the ${earlier} of the same name`);
		objects.set(id, what);
	};
	const label = (role: string, family: string | null) =>
		family === null ? `${role} table` : `${role} table of ${family}`;
	for (const entry of relations) claim(entry.schema, entry.name, label(entry.role, entry.family));
	for (const index of indexes)
		claim(
			index.schema,
			index.name,
			index.family === null ? "control index" : `index of ${index.family}`,
		);
	const triggerNames = new Map<string, string>();
	for (const trigger of triggers) {
		if (dialect === "sqlite" && trigger.name.toLowerCase().startsWith("sqlite_"))
			invalid(`trigger "${trigger.name}" takes SQLite's reserved "sqlite_" prefix`);
		const id =
			dialect === "sqlite"
				? key(trigger.schema, trigger.name)
				: key(trigger.schema, trigger.table, trigger.name);
		const what = trigger.family === null ? "trigger" : `trigger of ${trigger.family}`;
		const earlier = triggerNames.get(id);
		if (earlier !== undefined)
			invalid(`${what} "${trigger.name}" collides with another ${earlier} of the same name`);
		triggerNames.set(id, what);
	}
}
