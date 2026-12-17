import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the bounded local table inventory of the 1B.2d.3 combined catalog
 * inspection. Pure: no connection or transaction; the census consumes only the statement function
 * the owner of the one rollback-only transaction supplies.
 *
 * A shared database may hold ordinary application tables and Better Auth's own tables (`session`,
 * `account`, `verification`, plugin tables): they are neither read nor refused. The census reads,
 * filtered in SQL, only the planned identities and the objects whose names or placement could
 * belong to Rolebook, so the object budget counts those, never the unrelated application tables.
 * No caller-supplied ignore list exists.
 *
 * - PostgreSQL: one catalog-only census of `pg_class` in the current database (every schema,
 *   including those outside `search_path` or without USAGE) for relkinds r, p, f, v, m and S,
 *   unlogged tables and this session's TEMP objects included; only initdb catalog and
 *   information schema relations and other sessions' temporary namespaces are excluded.
 *   Planned identities are matched by OID, exact schema and name.
 * - SQLite: `main.sqlite_schema` and every `temp.sqlite_schema` table and view (virtual tables and
 *   their shadow tables included) with names as bounded stored bytes (512), exempting only SQLite's
 *   own bookkeeping (`sqlite_sequence`, `sqlite_stat1` to `sqlite_stat4`). Any attached database
 *   leaves the boundary unproven. Names compare with ASCII case folded.
 * - Budgets: 4,096 census objects in all (each scope fetches at most the remaining budget plus
 *   one), signatures for at most 128 candidate tables and 8,192 metadata rows; exceeding any is
 *   `boundary_unproven`, never a truncated inventory. A planned identity missing from the census,
 *   represented twice or under another name throws `dependency_unavailable`.
 *
 * Classification describes patterns, never legal ownership, and only from catalog metadata (column
 * names; for the approval store also its two companion index names and columns): no row of an
 * unknown store is read, no view or virtual table is queried, no DDL is deparsed. After a complete
 * census the first finding in this order is reported: `extra_family` (a complete unplanned
 * eight-table Sharing suffix set under one prefix in one namespace, owner and member corroborated
 * by their tenant, resource and subject columns), `extra_control` (another control profile:
 * descriptor profile, writer barrier and hierarchy admission under one prefix with their profile and
 * tenant columns; or the legacy `rolebook_hierarchy_admission`), `unsupported_extension` (a
 * complete adapter extension migration group under any prefix with its characteristic column
 * signature), then `boundary_unproven` for a reserved object or a partial group. Reserved: any
 * object, of any kind, named like a Sharing table (`*_rolebook_<suffix>`), a shared registry
 * (`rolebook_hierarchy_admission`, `rolebook_sharing_descriptor_binding`,
 * `rolebook_descriptor_hierarchy_binding`, `rolebook_access_delivery_origin`) or `rblm_*`; any
 * object under a planned Sharing (`<prefix>_rolebook_`) or control (`<prefix>_`) prefix; any object
 * sharing the bare name of a planned Sharing, control or ledger relation in another schema; anything
 * in `rolebook_membership` or `rolebook_reconciliation`, in a system schema, in this session's TEMP
 * schema or in an attached database; and any unreadable name. A partial group is any table whose
 * name ends in a control or extension suffix and that carries that suffix's characteristic columns:
 * a generic suffix alone (`_group_node`, `_tenant_role`, `_outbox_v1`) never refuses.
 */
import { type Row, readText, render, statementColumns } from "./membership-evidence.js";
import {
	oidArray,
	PG_INITDB_CATALOG,
	requireOid,
} from "./membership-inspection-postgres-identity.js";
import {
	fold,
	type InspectionQuery,
	integer,
	mainPragma,
	pragmaArgument,
} from "./membership-inspection-sqlite-metadata.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

export type InventoryFinding =
	| "extra_family"
	| "extra_control"
	| "unsupported_extension"
	| "boundary_unproven";

/** One verified planned relation the census must find exactly once. */
export interface InventoryIdentity {
	readonly schema: string;
	readonly name: string;
	/** PostgreSQL: the verified OID. SQLite: `null` (always `main`). */
	readonly oid: string | null;
}

/** One unplanned table-like object, as classification sees it. */
export interface InventoryEntry {
	readonly schema: string;
	/** SQLite: ASCII-folded. */
	readonly name: string;
	/** `table`: an ordinary table whose metadata may be read; `other`: anything else. */
	readonly kind: "table" | "sequence" | "other";
	/** Column names (SQLite: folded), or `null` when not read. */
	readonly columns: ReadonlySet<string> | null;
	/** Index names and ordered columns (SQLite: folded), or `null` when not read. */
	readonly indexes: ReadonlyMap<string, readonly (string | null)[]> | null;
	/** Reserved by name or placement: refused unless a recognized group consumes it. */
	readonly reserved?: boolean;
}

/** The planned names that reserve unplanned objects beyond the fixed reserved names. */
export interface InventoryScope {
	/** Bare names of the planned Rolebook-owned relations: Sharing, control and ledger. */
	readonly names: readonly string[];
	/** `<sharing prefix>_rolebook_` and `<control prefix>_` of the planned catalog. */
	readonly prefixes: readonly string[];
}

const NO_SCOPE: InventoryScope = Object.freeze({ names: [], prefixes: [] });

/** The scope of a planned catalog: its Rolebook-owned bare names and its planned prefixes. */
export function inventoryScope(plan: {
	readonly relations: readonly { readonly name: string; readonly content: string }[];
	readonly families: readonly { readonly storage: { readonly sharingTablePrefix: string } }[];
	readonly control: { readonly prefix: string };
}): InventoryScope {
	return Object.freeze({
		names: Object.freeze(
			plan.relations
				.filter((relation) => relation.content !== "application_data")
				.map((relation) => relation.name),
		),
		prefixes: Object.freeze([
			...plan.families.map((family) => `${family.storage.sharingTablePrefix}_rolebook_`),
			`${plan.control.prefix}_`,
		]),
	});
}

/** The fixed budgets. */
export const INVENTORY_BUDGET = Object.freeze({
	objects: 4_096,
	candidates: 128,
	metadataRows: 8_192,
	sqliteNameBytes: 512,
});

type Dialect = "postgres" | "sqlite";

const FAMILY_SUFFIXES = [
	"_rolebook_owner",
	"_rolebook_member",
	"_rolebook_invitation",
	"_rolebook_audit",
	"_rolebook_idempotency",
	"_rolebook_lifecycle",
	"_rolebook_revision_floor",
	"_rolebook_import_receipt",
] as const;
const FAMILY_SUBJECT = ["tenant_id", "resource_id", "subject_type", "subject_id"];

/** Every table in a group must corroborate its suffix with the adapter's columns. */
type Extension = Readonly<Record<string, readonly string[]>>;

const CONTROL_COMMON = [
	"_tenant_writer_barrier",
	"_hierarchy_admission",
	"_hierarchy_tenant",
	"_hierarchy_link",
	"_hierarchy_authority_semantics_v1",
	"_hierarchy_inventory",
	"_principal_generation",
	"_descriptor_profile",
	"_policy_issuer",
	"_control_receipt",
	"_hierarchy_verifier_progress",
	"_group_graph",
	"_group_node",
	"_group_edge",
	"_group_repair",
];
const CONTROL_SUFFIXES: Readonly<Record<Dialect, readonly string[]>> = {
	postgres: [...CONTROL_COMMON, "_tenant_key_codec"],
	sqlite: [...CONTROL_COMMON, "_admission_bootstrap"],
};
/** The legacy admission table both migrations check for. */
const LEGACY_ADMISSION = "rolebook_hierarchy_admission";
/** Fixed shared names no application object may take. */
const RESERVED_NAMES = [
	LEGACY_ADMISSION,
	"rolebook_sharing_descriptor_binding",
	"rolebook_descriptor_hierarchy_binding",
	"rolebook_access_delivery_origin",
];
const RESERVED_SCHEMAS = ["rolebook_membership", "rolebook_reconciliation"];
const RESERVED_PREFIX = "rblm_";

/** Characteristic columns per control suffix: a partial profile is refused only on these. */
const CONTROL_COMMON_SIGNATURES: Readonly<Record<string, readonly string[]>> = {
	_tenant_writer_barrier: ["tenant_id", "revision", "enrollment_lifecycle"],
	_hierarchy_admission: [
		"tenant_id",
		"state",
		"lifecycle_generation",
		"authority_epoch",
		"protocol_floor",
	],
	_hierarchy_tenant: ["tenant_id", "revision"],
	_hierarchy_link:
		"tenant_id resource_type resource_id parent_type parent_id subtree_height link_revision".split(
			" ",
		),
	_hierarchy_authority_semantics_v1: [
		"tenant_id",
		"lifecycle_generation",
		"receipt_digest",
		"semantics_digest",
	],
	_hierarchy_inventory: [
		"tenant_id",
		"lifecycle_generation",
		"scope_digest",
		"relation_index",
		"rows_scanned",
	],
	_principal_generation: ["tenant_id", "subject_type", "subject_id", "generation"],
	_descriptor_profile: [
		"sharing_table_prefix",
		"resource_type",
		"descriptor_binding",
		"profile_id",
	],
	_policy_issuer: ["control_profile_id", "policy_store_id"],
	_control_receipt: ["tenant_id", "idempotency_key", "operation", "actor_digest", "request_digest"],
	_hierarchy_verifier_progress: [
		"tenant_id",
		"authority_epoch",
		"pass",
		"cursor_resource_type",
		"h_revision",
	],
	_group_graph: ["tenant_id", "profile_id", "team_type", "structural_allocator"],
	_group_node: [
		"tenant_id",
		"group_type",
		"group_id",
		"parent_set_revision",
		"registry_incarnation",
	],
	_group_edge: ["tenant_id", "child_type", "child_id", "parent_type", "parent_id", "child_down"],
	_group_repair: ["tenant_id", "structural_allocator", "phase", "cursor_json", "finding_json"],
};
const CONTROL_SIGNATURES: Readonly<Record<Dialect, Extension>> = {
	postgres: {
		...CONTROL_COMMON_SIGNATURES,
		_tenant_key_codec: ["profile_id", "state", "codec", "version"],
	},
	sqlite: {
		...CONTROL_COMMON_SIGNATURES,
		_admission_bootstrap: ["tenant_id", "bootstrap_descriptor_digest", "receipt_bootstrap_digest"],
	},
};

const ACCESS: Record<Dialect, Extension> = {
	postgres: {
		_access_subscription_v1: "environment_id subscription_id tenant_id halted".split(" "),
		_access_cursor_v1:
			"environment_id subscription_id resource_type position_xid epoch audit_table position_resource position_event next_ordinal".split(
				" ",
			),
		_access_delivery_v1:
			"environment_id subscription_id event_id resource_type tenant_id resource_id ordinal kind payload claim_generation".split(
				" ",
			),
	},
	sqlite: {
		_access_subscription_v1: "environment_id subscription_id tenant_id".split(" "),
		_access_position_v1: "audit_table last_seq".split(" "),
		_access_cursor_v1:
			"environment_id subscription_id resource_type position_seq audit_table next_ordinal".split(
				" ",
			),
		_access_delivery_v1:
			"environment_id subscription_id event_id resource_type tenant_id resource_id ordinal kind payload claim_generation".split(
				" ",
			),
	},
};
const COMMON_EXTENSIONS: readonly Extension[] = [
	{
		_receipt_v1:
			"environment_id scope_id actor_type actor_id idempotency_key operation payload_digest receipt_id result metadata sealed_at".split(
				" ",
			),
		_outbox_v1: "environment_id event_id receipt_id kind payload claim_generation".split(" "),
		_dead_v1: "environment_id event_id generation reason quarantined_at".split(" "),
		_actions_v1: "environment_id event_id generation action_id action operator".split(" "),
	},
	{
		_governance_request:
			"tenant_id request_id requester_type requester_id command payload_json payload_digest resource_type resource_id resource_incarnation policy_revision tenant_role_revision governance_rule_id governance_rule_revision threshold deadline restore_epoch execution_key status cas_revision".split(
				" ",
			),
		_governance_approval:
			"tenant_id request_id approver_type approver_id decision payload_digest governance_rule_id governance_rule_revision".split(
				" ",
			),
		_governance_owner_consent:
			"tenant_id request_id payload_digest resource_type resource_id owner_type owner_id ownership_revision governance_rule_id".split(
				" ",
			),
		_governance_outcome: "tenant_id execution_key attempt kind request_id payload_digest".split(
			" ",
		),
	},
	{
		_delegation_grant_v1:
			"tenant_id id incarnation root_id parent_id root_subject_type root_subject_id issuer_type issuer_id delegate_type delegate_id audience bounds revision".split(
				" ",
			),
		_delegated_outcome_v1:
			"lookup_key attempt tenant_id mode profile intent_digest kind authority_epoch".split(" "),
		_delegation_audit_v1: "tenant_id event_id kind grant_id root_id revision".split(" "),
		_delegation_write_idempotency_v1:
			"tenant_id actor_type actor_id op idempotency_key intent_digest grant_id".split(" "),
		_decision_event_v1:
			"tenant_id decision_id evaluated_at surface guarantee operation outcome code".split(" "),
	},
	{
		_policy_version: "digest document created_at created_by_type created_by_id".split(" "),
		_policy_active: "singleton generation digest activated_at".split(" "),
		_policy_activation: "generation digest activated_at activated_by_type activated_by_id".split(
			" ",
		),
		_tenant_role: "tenant_id resource_type name template rules defined_at_revision".split(" "),
		_tenant_role_revision: "tenant_id revision".split(" "),
		_policy_audit: "event_id action actor_type actor_id occurred_at".split(" "),
		_policy_header: "singleton protocol_version policy_store_id catalog_generation".split(" "),
		_policy_catalog:
			"entry_index sharing_table_prefix resource_type descriptor_binding resource_schema sharing_schema control_profile_id descriptor catalog_generation".split(
				" ",
			),
	},
	{
		_approval_request:
			"seq id tenant request_key status policy_id subject_type subject_id expires_at_ms grant_expires_at_ms document".split(
				" ",
			),
	},
];
const APPROVAL_INDEXES = [
	["_tenant_idx", ["tenant", "seq"]],
	["_key_idx", ["request_key"]],
] as const;

function approvalIndexes(table: InventoryEntry): boolean {
	return APPROVAL_INDEXES.every(([suffix, expected]) => {
		const columns = table.indexes?.get(table.name + suffix);
		return columns?.length === expected.length && expected.every((name, i) => columns[i] === name);
	});
}

/** Every suffix any group recognizes: the names whose metadata is worth reading. */
function recognizedSuffixes(dialect: Dialect): readonly string[] {
	return [
		...FAMILY_SUFFIXES,
		...CONTROL_SUFFIXES[dialect],
		...Object.keys(ACCESS[dialect]),
		...COMMON_EXTENSIONS.flatMap((group) => Object.keys(group)),
	];
}

/** Whether `name` is a recognized group member worth a signature read. */
function candidate(name: string, dialect: Dialect): boolean {
	if (name === LEGACY_ADMISSION) return true;
	return recognizedSuffixes(dialect).some(
		(suffix) => name.length > suffix.length && name.endsWith(suffix),
	);
}

/** Whether an unplanned object's name (SQLite: folded) reserves it, wherever it lives. */
function reservedName(name: string, scope: InventoryScope): boolean {
	return (
		name.startsWith(RESERVED_PREFIX) ||
		RESERVED_NAMES.includes(name) ||
		RESERVED_SCHEMAS.includes(name) ||
		scope.names.includes(name) ||
		scope.prefixes.some((prefix) => name.startsWith(prefix)) ||
		FAMILY_SUFFIXES.some((suffix) => name.endsWith(suffix))
	);
}

/** The census name filter: planned, reserved and candidate names, for the SQL. */
function censusNames(dialect: Dialect, scope: InventoryScope, planned: readonly string[]) {
	return {
		names: [...new Set([...planned, ...RESERVED_NAMES, ...RESERVED_SCHEMAS, ...scope.names])],
		prefixes: [RESERVED_PREFIX, ...scope.prefixes],
		suffixes: recognizedSuffixes(dialect),
	};
}

const hasColumns = (entry: InventoryEntry | undefined, columns: readonly string[]) =>
	entry !== undefined &&
	entry.kind === "table" &&
	entry.columns !== null &&
	columns.every((column) => entry.columns?.has(column) === true);

/**
 * The groups of `suffixes` among the ordinary tables of `entries` (each suffix found under one
 * prefix in one schema), keyed by `schema\0prefix`.
 */
function groups(
	entries: readonly InventoryEntry[],
	suffixes: readonly string[],
): Map<string, Map<string, InventoryEntry>> {
	const found = new Map<string, Map<string, InventoryEntry>>();
	for (const entry of entries) {
		if (entry.kind !== "table") continue;
		for (const suffix of suffixes) {
			if (entry.name.length <= suffix.length || !entry.name.endsWith(suffix)) continue;
			const key = `${entry.schema}\0${entry.name.slice(0, -suffix.length)}`;
			const group = found.get(key) ?? new Map<string, InventoryEntry>();
			group.set(suffix, entry);
			found.set(key, group);
		}
	}
	return found;
}

/**
 * The first finding among the unplanned `entries`, in precedence order, or `undefined` when none
 * is reserved or part of a group. Pure: classification never reads anything.
 */
export function classifyInventory(
	entries: readonly InventoryEntry[],
	dialect: Dialect,
): InventoryFinding | undefined {
	if (entries.length === 0) return undefined;
	// Extra families: all eight Sharing tables, owner and member corroborated.
	for (const group of groups(entries, FAMILY_SUFFIXES).values())
		if (
			group.size === FAMILY_SUFFIXES.length &&
			hasColumns(group.get("_rolebook_owner"), FAMILY_SUBJECT) &&
			hasColumns(group.get("_rolebook_member"), FAMILY_SUBJECT)
		)
			return "extra_family";
	// Extra controls: another profile's registry, barrier and admission, or the legacy admission.
	for (const group of groups(entries, CONTROL_SUFFIXES[dialect]).values())
		if (
			hasColumns(group.get("_descriptor_profile"), ["profile_id", "sharing_table_prefix"]) &&
			hasColumns(group.get("_tenant_writer_barrier"), ["tenant_id"]) &&
			hasColumns(group.get("_hierarchy_admission"), ["tenant_id"])
		)
			return "extra_control";
	if (entries.some((entry) => entry.name === LEGACY_ADMISSION && hasColumns(entry, ["tenant_id"])))
		return "extra_control";
	// Independent extension migrations under any prefix.
	for (const extension of [ACCESS[dialect], ...COMMON_EXTENSIONS]) {
		const suffixes = Object.keys(extension);
		for (const group of groups(entries, suffixes).values()) {
			if (
				!Object.entries(extension).every(([suffix, columns]) =>
					hasColumns(group.get(suffix), columns),
				)
			)
				continue;
			const approval = group.get("_approval_request");
			if (approval === undefined || approvalIndexes(approval)) return "unsupported_extension";
		}
	}
	if (entries.some((entry) => entry.reserved === true || reservedName(entry.name, NO_SCOPE)))
		return "boundary_unproven";
	// A partial group: one table corroborating its suffix is enough; a lookalike name is not.
	const signatures = [CONTROL_SIGNATURES[dialect], ACCESS[dialect], ...COMMON_EXTENSIONS];
	for (const entry of entries)
		for (const signature of signatures)
			for (const [suffix, columns] of Object.entries(signature))
				if (
					entry.name.length > suffix.length &&
					entry.name.endsWith(suffix) &&
					hasColumns(entry, columns)
				)
					return "boundary_unproven";
	return undefined;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

const EQ = "OPERATOR(pg_catalog.=)";
const NE = "OPERATOR(pg_catalog.<>)";
const kind = (value: string) => `c.relkind ${EQ} '${value}'::pg_catalog."char"`;

/**
 * The census: `$1` the row limit, `$2` the planned OIDs, `$3` the reserved and planned bare names,
 * `$4` the reserved prefixes, `$5` the recognized suffixes. Only those objects, and every object
 * in a reserved, system or this session's TEMP schema, count. Catalog only; nothing discovered is
 * ever executed.
 */
const PG_CENSUS = `SELECT c.oid::pg_catalog.text AS oid, n.nspname::pg_catalog.text AS schema,
	c.relname::pg_catalog.text AS name, c.relkind::pg_catalog.text AS kind,
	(n.oid ${EQ} pg_catalog.pg_my_temp_schema()) AS temp
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid ${EQ} c.relnamespace
WHERE (${["r", "p", "f", "v", "m", "S"].map(kind).join(" OR ")})
	AND (c.oid ${EQ} ANY ($2::pg_catalog.oid[])
		OR n.nspname ${EQ} ANY ('{${RESERVED_SCHEMAS.join(",")}}'::pg_catalog.name[])
		OR n.oid ${EQ} pg_catalog.pg_my_temp_schema()
		OR pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_'::pg_catalog.text)
		OR n.nspname ${EQ} 'information_schema'::pg_catalog.name
		OR c.relname::pg_catalog.text ${EQ} ANY ($3::pg_catalog.text[])
		OR EXISTS (SELECT 1 FROM pg_catalog.unnest($4::pg_catalog.text[]) AS p(v)
			WHERE pg_catalog.starts_with(c.relname::pg_catalog.text, p.v))
		OR EXISTS (SELECT 1 FROM pg_catalog.unnest($5::pg_catalog.text[]) AS x(v)
			WHERE pg_catalog.length(c.relname::pg_catalog.text) OPERATOR(pg_catalog.>=) pg_catalog.length(x.v)
				AND pg_catalog."right"(c.relname::pg_catalog.text, pg_catalog.length(x.v)) ${EQ} x.v))
	AND NOT (${PG_INITDB_CATALOG})
	AND NOT (n.nspname ${EQ} 'information_schema'::pg_catalog.name
		AND n.oid OPERATOR(pg_catalog.<) 16384::pg_catalog.oid AND n.nspowner ${EQ} 10::pg_catalog.oid
		AND c.oid OPERATOR(pg_catalog.<) 16384::pg_catalog.oid AND c.relowner ${EQ} 10::pg_catalog.oid
		AND (${kind("r")} OR ${kind("v")}))
	AND NOT ((pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_temp_'::pg_catalog.text)
			OR pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_toast_temp_'::pg_catalog.text))
		AND n.oid ${NE} pg_catalog.pg_my_temp_schema())
LIMIT $1::pg_catalog.int8`;

/** Candidate columns: `$1` the OIDs, `$2` the row limit. */
const PG_SIGNATURE_COLUMNS = `SELECT a.attrelid::pg_catalog.text AS relation, a.attname::pg_catalog.text AS name
FROM pg_catalog.pg_attribute a
WHERE a.attrelid ${EQ} ANY ($1::pg_catalog.oid[]) AND a.attnum OPERATOR(pg_catalog.>) 0::pg_catalog.int2
	AND NOT a.attisdropped
LIMIT $2::pg_catalog.int8`;

/** One bounded row per index part. Keep expression slots as NULL so none can disappear. */
const PG_SIGNATURE_INDEXES = `SELECT i.indrelid::pg_catalog.text AS relation, c.relname::pg_catalog.text AS name,
	part.ordinal::pg_catalog.int4 AS ordinal, a.attname::pg_catalog.text AS column_name
FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid ${EQ} i.indexrelid
CROSS JOIN LATERAL pg_catalog.unnest(i.indkey) WITH ORDINALITY AS part(num, ordinal)
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid ${EQ} i.indrelid AND a.attnum ${EQ} part.num AND NOT a.attisdropped
WHERE i.indrelid ${EQ} ANY ($1::pg_catalog.oid[]) AND i.indnatts ${EQ} i.indnkeyatts
LIMIT $2::pg_catalog.int8`;

const text = (value: unknown): string => (typeof value === "string" ? value : fail());

/** Group metadata rows by relation OID; every row must name a candidate. */
function byRelation(rows: readonly Row[], oids: ReadonlySet<string>): Map<string, Set<string>> {
	const grouped = new Map<string, Set<string>>();
	for (const row of rows) {
		const relation = text(row.relation);
		if (!oids.has(relation)) fail();
		const names = grouped.get(relation) ?? new Set<string>();
		names.add(text(row.name));
		grouped.set(relation, names);
	}
	return grouped;
}

function inventoryQuery(driver: InspectionQuery): InspectionQuery {
	return async (sql, values) => {
		const rows = await driver(sql, values);
		if (!Array.isArray(rows)) fail();
		for (let i = 0; i < rows.length; i++) {
			if (!Object.hasOwn(rows, i) || typeof rows[i] !== "object" || rows[i] === null) fail();
		}
		return rows;
	};
}

/** Text arrays as PostgreSQL array literals, every element quoted. */
function textArray(values: readonly string[]): string {
	return `{${values.map((value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")}}`;
}

/** The PostgreSQL inventory of the current database. */
export async function inventoryPostgres(
	driver: InspectionQuery,
	identities: readonly InventoryIdentity[],
	scope: InventoryScope = NO_SCOPE,
): Promise<InventoryFinding | undefined> {
	const query = inventoryQuery(driver);
	const planned = new Map<string, InventoryIdentity>();
	for (const identity of identities) {
		const oid = requireOid(identity.oid);
		if (planned.has(oid)) fail();
		planned.set(oid, identity);
	}
	const filter = censusNames("postgres", scope, []);
	const rows = await query(PG_CENSUS, [
		String(INVENTORY_BUDGET.objects + 1),
		oidArray(planned.keys()),
		textArray(filter.names),
		textArray(filter.prefixes),
		textArray(filter.suffixes),
	]);
	if (rows.length > INVENTORY_BUDGET.objects) return "boundary_unproven";
	const seen = new Set<string>();
	const unknown: { oid: string; schema: string; name: string; kind: string; reserved: boolean }[] =
		[];
	for (const row of rows) {
		const oid = requireOid(row.oid);
		const schema = text(row.schema);
		const name = text(row.name);
		const relkind = text(row.kind);
		if (seen.has(oid)) fail();
		seen.add(oid);
		const identity = planned.get(oid);
		if (identity !== undefined) {
			if (identity.schema !== schema || identity.name !== name || relkind !== "r") fail();
			continue;
		}
		const reserved =
			row.temp === true ||
			RESERVED_SCHEMAS.includes(schema) ||
			schema.startsWith("pg_") ||
			schema === "information_schema" ||
			reservedName(name, scope);
		unknown.push({ oid, schema, name, kind: relkind, reserved });
	}
	for (const oid of planned.keys()) if (!seen.has(oid)) fail();
	if (unknown.length === 0) return undefined;
	const candidates = unknown.filter(
		(entry) => (entry.kind === "r" || entry.kind === "p") && candidate(entry.name, "postgres"),
	);
	if (candidates.length > INVENTORY_BUDGET.candidates) return "boundary_unproven";
	let columns = new Map<string, Set<string>>();
	const indexes = new Map<string, Map<string, (string | null)[]>>();
	if (candidates.length > 0) {
		const oids = new Set(candidates.map((entry) => entry.oid));
		const limit = INVENTORY_BUDGET.metadataRows;
		const columnRows = await query(PG_SIGNATURE_COLUMNS, [oidArray(oids), String(limit + 1)]);
		if (columnRows.length > limit) return "boundary_unproven";
		const indexRows = await query(PG_SIGNATURE_INDEXES, [
			oidArray(oids),
			String(limit - columnRows.length + 1),
		]);
		if (columnRows.length + indexRows.length > limit) return "boundary_unproven";
		columns = byRelation(columnRows, oids);
		for (const row of indexRows) {
			const oid = text(row.relation);
			const name = text(row.name);
			const ordinal = integer(row.ordinal);
			if (!oids.has(oid) || ordinal === undefined || ordinal < 1 || ordinal > limit) fail();
			const byIndex = indexes.get(oid) ?? new Map<string, (string | null)[]>();
			const parts = byIndex.get(name) ?? [];
			if (ordinal - 1 in parts) fail();
			parts[ordinal - 1] = row.column_name === null ? null : text(row.column_name);
			byIndex.set(name, parts);
			indexes.set(oid, byIndex);
		}
	}
	const entries: InventoryEntry[] = unknown.map((entry) => ({
		schema: entry.schema,
		name: entry.name,
		kind:
			entry.kind === "r" || entry.kind === "p"
				? "table"
				: entry.kind === "S"
					? "sequence"
					: "other",
		columns: columns.get(entry.oid) ?? null,
		indexes: indexes.get(entry.oid) ?? null,
		reserved: entry.reserved,
	}));
	return classifyInventory(entries, "postgres");
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

/** SQLite's own bookkeeping tables, which no application can create. */
const SQLITE_BOOKKEEPING = new Set([
	"sqlite_sequence",
	"sqlite_stat1",
	"sqlite_stat2",
	"sqlite_stat3",
	"sqlite_stat4",
]);

/**
 * One census scope. `main` keeps only unreadable names and the names `?1` (exact), `?2` (prefixes)
 * and `?3` (suffixes) select, each folded; every TEMP table and view counts.
 */
const sqliteCensus = (schema: "main" | "temp", limit: number) =>
	`SELECT type, CASE WHEN typeof(name) = 'text' AND octet_length(name) <= ${INVENTORY_BUDGET.sqliteNameBytes} THEN hex(CAST(name AS BLOB)) END AS rb_name,
	(typeof(sql) = 'text' AND upper(substr(sql, 1, 14)) = 'CREATE VIRTUAL') AS rb_virtual,
	${render(statementColumns("sqlite", false))}
FROM ${schema}.sqlite_schema WHERE type IN ('table', 'view')${
		schema === "temp"
			? ""
			: ` AND (typeof(name) <> 'text' OR octet_length(name) > ${INVENTORY_BUDGET.sqliteNameBytes}
	OR lower(name) IN (SELECT value FROM json_each(?1))
	OR EXISTS (SELECT 1 FROM json_each(?2) AS p WHERE substr(lower(name), 1, length(p.value)) = p.value)
	OR EXISTS (SELECT 1 FROM json_each(?3) AS x WHERE length(name) >= length(x.value)
		AND substr(lower(name), -length(x.value)) = x.value))`
	} LIMIT ${limit}`;

interface SqliteObject {
	readonly schema: "main" | "temp";
	/** Folded; `undefined` when unreadable. */
	readonly name: string | undefined;
	/** As stored, for the metadata PRAGMAs. */
	readonly stored: string | undefined;
	readonly table: boolean;
}

/** One scope of the SQLite census, or `undefined` when it exceeds the remaining budget. */
async function sqliteScope(
	query: InspectionQuery,
	schema: "main" | "temp",
	remaining: number,
	filter: readonly string[],
): Promise<SqliteObject[] | undefined> {
	const rows = await query(sqliteCensus(schema, remaining + 1), schema === "temp" ? [] : filter);
	if (rows.length > remaining) return undefined;
	const objects: SqliteObject[] = [];
	for (const row of rows) {
		const stored = readText(row, "sqlite", "text", "rb_name");
		const virtual = integer(row.rb_virtual);
		if ((row.type !== "table" && row.type !== "view") || (virtual !== 0 && virtual !== 1)) fail();
		const name = stored === undefined ? undefined : fold(stored);
		if (name !== undefined && SQLITE_BOOKKEEPING.has(name)) continue;
		objects.push({ schema, name, stored, table: row.type === "table" && virtual === 0 });
	}
	return objects;
}

/** The SQLite inventory of `main`, `temp` and any attached database. */
export async function inventorySqlite(
	driver: InspectionQuery,
	identities: readonly InventoryIdentity[],
	given: InventoryScope = NO_SCOPE,
): Promise<InventoryFinding | undefined> {
	const scope: InventoryScope = {
		names: given.names.map(fold),
		prefixes: given.prefixes.map(fold),
	};
	const query = inventoryQuery(driver);
	const planned = new Set<string>();
	for (const identity of identities) {
		if (identity.schema !== "main" || identity.oid !== null) fail();
		const name = fold(identity.name);
		if (planned.has(name)) fail();
		planned.add(name);
	}
	const databases = await query("PRAGMA database_list", []);
	const names = new Set<string>();
	const sequences = new Set<number>();
	let attached = false;
	let mainPresent = false;
	for (const row of databases) {
		const seq = integer(row.seq);
		const name = text(row.name);
		if (
			seq === undefined ||
			!Number.isSafeInteger(seq) ||
			seq < 0 ||
			typeof row.file !== "string" ||
			sequences.has(seq) ||
			names.has(name)
		)
			fail();
		sequences.add(seq);
		names.add(name);
		if (seq === 0 && name === "main") mainPresent = true;
		else if (seq !== 1 || name !== "temp") attached = true;
	}
	if (!mainPresent) fail();
	const census = censusNames("sqlite", scope, [...planned]);
	const filter = [census.names, census.prefixes, census.suffixes].map((list) =>
		JSON.stringify(list),
	);
	const main = await sqliteScope(query, "main", INVENTORY_BUDGET.objects, filter);
	if (main === undefined) return "boundary_unproven";
	const temp = await sqliteScope(query, "temp", INVENTORY_BUDGET.objects - main.length, filter);
	if (temp === undefined) return "boundary_unproven";
	const seen = new Set<string>();
	const unknown: SqliteObject[] = [];
	for (const object of main) {
		if (object.name !== undefined && planned.has(object.name)) {
			if (seen.has(object.name) || !object.table) fail();
			seen.add(object.name);
			continue;
		}
		unknown.push(object);
	}
	if (seen.size !== planned.size) fail();
	unknown.push(...temp);
	if (unknown.length === 0 && !attached) return undefined;
	const candidates = unknown.filter(
		(object) =>
			object.schema === "main" &&
			object.table &&
			object.name !== undefined &&
			candidate(object.name, "sqlite"),
	);
	if (candidates.length > INVENTORY_BUDGET.candidates) return "boundary_unproven";
	let metadata = 0;
	const entries: InventoryEntry[] = [];
	for (const object of unknown) {
		let columns: Set<string> | null = null;
		let indexes: Map<string, (string | null)[]> | null = null;
		if (candidates.includes(object)) {
			const stored = object.stored as string;
			const columnRows = await mainPragma(query, "table_xinfo", stored);
			metadata += columnRows.length;
			if (metadata > INVENTORY_BUDGET.metadataRows) return "boundary_unproven";
			columns = new Set();
			for (const row of columnRows) {
				columns.add(fold(text(row.name)));
			}
			if ((object.name as string).endsWith("_approval_request")) {
				const remaining = INVENTORY_BUDGET.metadataRows - metadata;
				const indexRows = await query(
					`SELECT CASE WHEN typeof(name) = 'text' AND octet_length(name) <= ${INVENTORY_BUDGET.sqliteNameBytes} THEN hex(CAST(name AS BLOB)) END AS rb_name,
	${render(statementColumns("sqlite", false))}
FROM main.sqlite_schema WHERE type = 'index' AND tbl_name = ?1 COLLATE NOCASE LIMIT ${remaining + 1}`,
					[stored],
				);
				if (indexRows.length > remaining) return "boundary_unproven";
				metadata += indexRows.length;
				indexes = new Map();
				for (const row of indexRows) {
					const indexName = readText(row, "sqlite", "text", "rb_name");
					if (indexName === undefined) continue;
					const name = fold(indexName);
					if (!APPROVAL_INDEXES.some(([suffix]) => name === object.name + suffix)) continue;
					const parts = await query(`PRAGMA main.index_info(${pragmaArgument(name)})`, []);
					metadata += parts.length;
					if (metadata > INVENTORY_BUDGET.metadataRows) return "boundary_unproven";
					const keys: (string | null)[] = [];
					for (const part of parts) {
						const position = integer(part.seqno);
						if (
							position === undefined ||
							position < 0 ||
							position >= parts.length ||
							Object.hasOwn(keys, position)
						)
							fail();
						keys[position] = part.name === null ? null : fold(text(part.name));
					}
					indexes.set(name, keys);
				}
			}
		}
		entries.push({
			schema: object.schema,
			// An unreadable name can never match a group: it stays reserved.
			name: object.name ?? "",
			kind: object.table ? "table" : "other",
			columns,
			indexes,
			reserved:
				object.schema === "temp" || object.name === undefined || reservedName(object.name, scope),
		});
	}
	// An attached database is outside this census: a reserved object of its own.
	if (attached)
		entries.push({
			schema: "",
			name: "",
			kind: "other",
			columns: null,
			indexes: null,
			reserved: true,
		});
	return classifyInventory(entries, "sqlite");
}

// ---------------------------------------------------------------------------------------------
// Incoming foreign keys into Rolebook-owned relations
// ---------------------------------------------------------------------------------------------

/** The catalog roles whose rows belong to the application; every other planned role is Rolebook's. */
const APPLICATION_ROLES = new Set(["source_user", "source_membership", "resource"]);

/** Whether a planned relation role is Rolebook-owned (not application data). */
export function rolebookOwned(role: string): boolean {
	return !APPLICATION_ROLES.has(role);
}

/**
 * `$1` the Rolebook-owned OIDs. A foreign key into one of them, or into a reserved schema, held by
 * any table that is neither one of them nor in a reserved schema.
 */
const PG_INCOMING = `SELECT 1 AS found FROM pg_catalog.pg_constraint k
JOIN pg_catalog.pg_class f ON f.oid ${EQ} k.confrelid JOIN pg_catalog.pg_namespace fn ON fn.oid ${EQ} f.relnamespace
JOIN pg_catalog.pg_class r ON r.oid ${EQ} k.conrelid JOIN pg_catalog.pg_namespace rn ON rn.oid ${EQ} r.relnamespace
WHERE k.contype ${EQ} 'f'::pg_catalog."char"
	AND (k.confrelid ${EQ} ANY ($1::pg_catalog.oid[])
		OR fn.nspname ${EQ} ANY ('{${RESERVED_SCHEMAS.join(",")}}'::pg_catalog.name[]))
	AND NOT (k.conrelid ${EQ} ANY ($1::pg_catalog.oid[])
		OR rn.nspname ${EQ} ANY ('{${RESERVED_SCHEMAS.join(",")}}'::pg_catalog.name[]))
LIMIT 1`;

/**
 * PostgreSQL: whether an unplanned table holds a foreign key referencing a Rolebook-owned (`owned`)
 * or reserved relation. Catalog only.
 */
export async function unplannedIncomingPostgres(
	driver: InspectionQuery,
	owned: Iterable<string>,
): Promise<boolean> {
	return (await inventoryQuery(driver)(PG_INCOMING, [oidArray(owned)])).length !== 0;
}

/**
 * SQLite: whether a table in `main` other than the Rolebook-owned ones (`owned`, folded, and every
 * `rblm_*`) holds a foreign key into one of them. A foreign key names its parent in the child's
 * stored DDL, so only tables whose DDL mentions an owned name are read, each with a native
 * `PRAGMA main.foreign_key_list`; an unreadable name or DDL, more than 4,096 such tables or 8,192
 * foreign key rows all fail closed (`true`).
 */
export async function unplannedIncomingSqlite(
	driver: InspectionQuery,
	given: readonly string[],
): Promise<boolean> {
	const query = inventoryQuery(driver);
	const owned = new Set(given.map(fold));
	const isOwnedTarget = (name: string) => owned.has(name) || name.startsWith(RESERVED_PREFIX);
	const isOwnedChild = (name: string) =>
		owned.has(name) || name === "rblm_deployment_anchor" || name.startsWith("rblm_rec_");
	const limit = INVENTORY_BUDGET.objects;
	const rows = await query(
		`SELECT CASE WHEN typeof(name) = 'text' AND octet_length(name) <= ${INVENTORY_BUDGET.sqliteNameBytes} THEN hex(CAST(name AS BLOB)) END AS rb_name,
	${render(statementColumns("sqlite", false))}
FROM main.sqlite_schema WHERE type = 'table'
	AND NOT (typeof(sql) = 'text' AND upper(substr(sql, 1, 14)) = 'CREATE VIRTUAL')
	AND (typeof(sql) <> 'text' OR instr(lower(sql), '${RESERVED_PREFIX}') > 0
		OR EXISTS (SELECT 1 FROM json_each(?1) AS o WHERE instr(lower(sql), o.value) > 0))
LIMIT ${limit + 1}`,
		[JSON.stringify([...owned])],
	);
	if (rows.length > limit) return true;
	let metadata = 0;
	for (const row of rows) {
		const stored = readText(row, "sqlite", "text", "rb_name");
		if (stored === undefined) return true;
		if (isOwnedChild(fold(stored))) continue;
		const keys = await mainPragma(query, "foreign_key_list", stored);
		metadata += keys.length;
		if (metadata > INVENTORY_BUDGET.metadataRows) return true;
		for (const key of keys) if (isOwnedTarget(fold(text(key.table)))) return true;
	}
	return false;
}
