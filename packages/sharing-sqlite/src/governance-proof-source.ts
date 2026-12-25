import { validEpochMs } from "@rolebook/sharing/internal/transaction-runtime";
/**
 * Locked SQLite reads for governed delegation evidence.
 * Membership, identity and group closure come from this transaction. Caller status flags are not read.
 */
import {
	createGovernanceProjectionBudget,
	GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT,
	GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	GovernanceLockRestart,
	governancePrincipalsFromLineage,
	governanceProjectionScopeIds,
	planGovernanceTableAcquisition,
	governanceProjectionFromRows,
	resolveStoredLineage,
	type GovernanceFoundationRef,
	type GovernanceIdentityRow,
	type GovernanceProjection,
	type GovernanceProjectionBudget,
	type GovernanceProjectionPlan,
	type GovernanceProjectionRow,
} from "@rolebook/sharing/internal/transaction-runtime";
import { sqliteGroupGraphProfile, sqliteGroupGraphStore } from "./group-graph-sql.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	isRetryableBusyError,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
} from "./sql.js";

const IDENT = /^[a-z][a-z0-9_]{0,62}$/;

export interface SqliteGovernanceGroupSource {
	readonly tables: HierarchyControlTableNames;
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly directTable: string;
}

function quoteIdent(value: string): string | undefined {
	if (!IDENT.test(value)) return undefined;
	return `"${value}"`;
}

/**
 * One registered resource type besides the command's primary tables.
 * `memberTable` and `ownerTable` use the same identifier form as the primary tables.
 * A profile whose `resourceType` equals the primary is ignored. A repeated type, a shared
 * table, or a blank ownership role is unavailable. Role maps are never applied across types.
 */
export interface SqliteGovernanceSourceProfile {
	readonly resourceType: string;
	readonly memberTable: string;
	readonly ownerTable: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
}

function extraProfiles(
	primaryType: string,
	primaryMemberTable: string,
	primaryOwnerTable: string,
	sourceProfiles: readonly SqliteGovernanceSourceProfile[] | undefined,
): SqliteGovernanceSourceProfile[] | "unavailable" {
	const extras: SqliteGovernanceSourceProfile[] = [];
	const types = new Set<string>([primaryType]);
	const tables = new Set<string>([primaryMemberTable, primaryOwnerTable]);
	for (const profile of sourceProfiles ?? []) {
		if (profile.resourceType === primaryType) continue;
		if (
			profile.resourceType.length === 0 ||
			profile.ownershipRole.length === 0 ||
			profile.memberTable.length === 0 ||
			profile.ownerTable.length === 0 ||
			types.has(profile.resourceType) ||
			tables.has(profile.memberTable) ||
			tables.has(profile.ownerTable) ||
			profile.memberTable === profile.ownerTable
		)
			return "unavailable";
		types.add(profile.resourceType);
		tables.add(profile.memberTable);
		tables.add(profile.ownerTable);
		extras.push(profile);
	}
	return extras;
}

function text(row: SqlRow, key: string): string | undefined {
	const value = row[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expiry(value: unknown): number | null | undefined {
	if (value === null) return null;
	if (value instanceof Date) {
		const millis = value.getTime();
		return validEpochMs(millis) && millis >= 0 ? millis : undefined;
	}
	if (typeof value === "number" && validEpochMs(value) && value >= 0) return value;
	if (typeof value === "bigint" && value >= 0n && validEpochMs(Number(value))) return Number(value);
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const parsed = Number(value);
		return validEpochMs(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** One owner, member or identity statement: the same text for the lock step and the reader. */
export interface SqliteGovernanceScan {
	readonly sql: string;
	readonly values: readonly SqlValue[];
}

/**
 * The statements of one narrowed owner, member or identity read. `chain` holds the rows on the
 * resource's chain (tenant-wide without a plan) and is read in pages against the chain-row cap;
 * each `offChain` statement holds the planned principals' rows elsewhere, bounded per principal.
 * The two are disjoint by predicate.
 */
export interface SqliteGovernanceScans {
	readonly chain: SqliteGovernanceScan;
	readonly offChain: readonly SqliteGovernanceScan[];
}

/**
 * Rows one chain page returns. At the longest valid values (128 code units, each up to three UTF-8
 * bytes) an identity row encodes to about 2 KB, so a page, and an off-chain read of
 * `SUBJECTS_PER_READ` principals, stays near 1 MiB: under the worker executor's 2 MiB IPC cap.
 */
export const SQLITE_GOVERNANCE_PAGE_ROWS = 512;

/** Principals one off-chain member or identity read covers: at most 2 × 257 rows. */
const SUBJECTS_PER_READ = 2;

/** Principals one off-chain owner read covers: one witness row each. */
const OWNER_SUBJECTS_PER_READ = SQLITE_GOVERNANCE_PAGE_ROWS;

/** Columns of one table kind, its lock order, and the order of one principal's rows within it. */
interface ScanShape {
	readonly columns: string;
	readonly order: string;
	readonly within: string;
	/** Off-chain rows read per principal. */
	readonly perPrincipal: number;
	readonly perRead: number;
	/** Exact (binary) comparisons: an application table may declare another collation. */
	readonly binary: boolean;
}

const OWNER_SHAPE: ScanShape = {
	columns: "resource_id, subject_type, subject_id",
	order: "resource_id, subject_type, subject_id",
	within: "resource_id",
	// Off-chain owner rows only say which types a principal owns: one row per table is enough.
	perPrincipal: 1,
	perRead: OWNER_SUBJECTS_PER_READ,
	binary: false,
};

const MEMBER_SHAPE: ScanShape = {
	columns: "resource_id, subject_type, subject_id, role, expires_at",
	order: "resource_id, subject_type, subject_id, role",
	// Permanent rows (expires_at IS NULL) first, then latest-expiring rows (and any malformed
	// non-integer text/blob expiries, which sort above integers in SQLite DESC), so expired rows
	// can never crowd out live memberships or live denies.
	within: "expires_at IS NOT NULL, expires_at DESC, resource_id, role",
	perPrincipal: GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	perRead: SUBJECTS_PER_READ,
	binary: false,
};

const IDENTITY_SHAPE: ScanShape = {
	columns: "subject_type, subject_id, role, scope_type, scope_id, applies_to",
	order: "subject_type, subject_id, role, scope_type, scope_id, applies_to",
	within: "role, scope_type, scope_id, applies_to",
	perPrincipal: GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	perRead: SUBJECTS_PER_READ,
	binary: true,
};

const PAIRS = "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)";
const VALUES = "SELECT value FROM json_each(?)";

function column(name: string, binary: boolean): string {
	return binary ? `${name} COLLATE BINARY` : name;
}

function pairsJson(refs: readonly { readonly type: string; readonly id: string }[]): string {
	return JSON.stringify(refs.map((ref) => [ref.type, ref.id]));
}

/** The chain predicate of one table: owner and member rows by resource, identity rows by scope. */
function chainPredicate(
	shape: ScanShape,
	plan: GovernanceProjectionPlan,
	resourceType: string,
): { readonly sql: string; readonly value: string } {
	if (shape === IDENTITY_SHAPE)
		return {
			sql: `(${column("scope_type", true)}, ${column("scope_id", true)}) IN (${PAIRS})`,
			value: pairsJson(plan.scopes),
		};
	return {
		sql: `resource_id IN (${VALUES})`,
		value: JSON.stringify(governanceProjectionScopeIds(plan, resourceType)),
	};
}

function chunks<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size)
		out.push(items.slice(index, index + size));
	return out;
}

/**
 * The narrowed statements of one table. Bound values are a fixed handful whatever the plan's
 * size: scopes and principals travel as one JSON array each, never as a parameter per value.
 */
function governanceScans(
	shape: ScanShape,
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
): SqliteGovernanceScans {
	const tenant = `${column("tenant_id", shape.binary)} = ?`;
	if (!plan)
		return {
			chain: {
				sql: `SELECT ${shape.columns} FROM ${table} WHERE ${tenant} ORDER BY ${shape.order}`,
				values: [tenantId],
			},
			offChain: [],
		};
	const chain = chainPredicate(shape, plan, resourceType);
	const subject = `(${column("subject_type", shape.binary)}, ${column("subject_id", shape.binary)})`;
	return {
		chain: {
			sql: `SELECT ${shape.columns} FROM ${table} WHERE ${tenant} AND ${chain.sql} ORDER BY ${shape.order}`,
			values: [tenantId, chain.value],
		},
		// A NULL scope is not on the chain: it stays a party's row, read and refused as malformed.
		offChain: chunks(plan.subjects, shape.perRead).map((subjects) => ({
			sql: `SELECT ${shape.columns} FROM (SELECT ${shape.columns}, row_number() OVER (PARTITION BY ${column("subject_type", shape.binary)}, ${column("subject_id", shape.binary)} ORDER BY ${shape.within}) AS rolebook_row FROM ${table} WHERE ${tenant} AND ${subject} IN (${PAIRS}) AND NOT COALESCE(${chain.sql}, 0)) WHERE rolebook_row <= ? ORDER BY ${shape.order}`,
			values: [tenantId, pairsJson(subjects), chain.value, shape.perPrincipal],
		})),
	};
}

/**
 * Owner rows of one table in lock order, `(resource_id, subject_type, subject_id)`: every row on
 * this type's chain scopes, and one row per planned principal elsewhere. Without a plan the read
 * is tenant-wide (unit callers only).
 */
export function sqliteGovernanceOwnerScans(
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
): SqliteGovernanceScans {
	return governanceScans(OWNER_SHAPE, table, tenantId, resourceType, plan);
}

/**
 * Member rows of one table in lock order, `(resource_id, subject_type, subject_id, role)`: every
 * row on this type's chain scopes, and up to `GOVERNANCE_PRINCIPAL_ROW_LIMIT` per planned principal
 * elsewhere.
 */
export function sqliteGovernanceMemberScans(
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
): SqliteGovernanceScans {
	return governanceScans(MEMBER_SHAPE, table, tenantId, resourceType, plan);
}

/**
 * Identity-assignment rows: every row scoped to a chain resource, whoever holds it, and up to
 * `GOVERNANCE_PRINCIPAL_ROW_LIMIT` per planned principal scoped elsewhere. `table` is already
 * quoted. Comparisons are binary: the application's table may declare another collation.
 */
export function sqliteGovernanceIdentityScans(
	table: string,
	tenantId: string,
	plan: GovernanceProjectionPlan | undefined,
): SqliteGovernanceScans {
	return governanceScans(IDENTITY_SHAPE, table, tenantId, "", plan);
}

/**
 * Run one narrowed read: the chain in pages of `SQLITE_GOVERNANCE_PAGE_ROWS`, charged to `budget`
 * (past it is unavailable), then each off-chain statement once. Every row is kept, duplicates
 * included: the binding bound counts rows, not distinct values.
 */
export async function sqliteGovernanceScanRows(
	tx: ParameterizedSqliteExecutor,
	scans: SqliteGovernanceScans,
	budget: GovernanceProjectionBudget,
): Promise<SqlRow[] | "unavailable"> {
	const rows = await sqlitePagedRows(tx, scans.chain, budget);
	if (rows === "unavailable") return rows;
	for (const scan of scans.offChain) {
		const read = await tx.query<SqlRow>(scan.sql, scan.values);
		rows.push(...read.rows);
	}
	return rows;
}

/** One ordered statement read in pages until it is exhausted or past what `budget` allows. */
export async function sqlitePagedRows(
	tx: ParameterizedSqliteExecutor,
	scan: SqliteGovernanceScan,
	budget: GovernanceProjectionBudget,
): Promise<SqlRow[] | "unavailable"> {
	const rows: SqlRow[] = [];
	for (;;) {
		const size = Math.min(SQLITE_GOVERNANCE_PAGE_ROWS, budget.limit());
		const page = await tx.query<SqlRow>(`${scan.sql} LIMIT ? OFFSET ?`, [
			...scan.values,
			size,
			rows.length,
		]);
		rows.push(...page.rows);
		if (!budget.take(page.rows.length)) return "unavailable";
		if (page.rows.length < size) return rows;
	}
}

/**
 * Subject-only group evidence probes. `identity`: group subject types whose identity rows anywhere
 * may be a party's (the first `GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT` are read). `members`: per
 * member table, the group types whose live membership anywhere makes an inheriting proof
 * incomplete. Each probe is bounded; neither reads the tenant's other rows.
 */
export interface SqliteGovernanceGroupProbe {
	readonly identity: ReadonlySet<string>;
	readonly members?: ReadonlyMap<string, ReadonlySet<string>>;
}

export async function sqliteGovernanceProjection(
	tx: ParameterizedSqliteExecutor,
	input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly now: number;
		readonly memberTable: string;
		readonly ownerTable: string;
		readonly memberRoles: Readonly<Record<string, string>>;
		readonly identityAssignmentTable?: string;
		/** `unbound` when identity rows can exist and no table is locked. Omit keeps the interim empty list. */
		readonly identitySource?: "none" | "unbound";
		/** Assignments already read from the bound local-identity projection. The assignment table is not used. */
		readonly identityRows?: readonly GovernanceIdentityRow[];
		/** Ownership role stored on primary owner rows. Omit and the seal supplies the primary role. */
		readonly ownershipRole?: string;
		/** Other registered resource types. Same table-identifier form as the primary tables. */
		readonly sourceProfiles?: readonly SqliteGovernanceSourceProfile[];
		readonly lockedResource?:
			| "unbound"
			| {
					readonly parents: readonly { readonly type: string; readonly id: string }[];
					readonly attributes: Readonly<Record<string, unknown>>;
					readonly hierarchyRevision: string;
			  };
		/**
		 * The locked acquisition plan. Rows outside its chain scopes and closure subjects are not
		 * read. Omitted only by unit callers: the read is then tenant-wide, still within the row cap.
		 */
		readonly plan?: GovernanceProjectionPlan;
		/** Subject-only group probes. Omit when a graph or the enrolled projection resolves groups. */
		readonly groupProbe?: SqliteGovernanceGroupProbe;
	},
): Promise<(GovernanceProjection & { readonly tenantGroupMembership?: boolean }) | "unavailable"> {
	if (input.lockedResource === "unbound") return "unavailable";
	if (
		input.identityRows === undefined &&
		input.identityAssignmentTable === undefined &&
		input.identitySource === "unbound"
	)
		return "unavailable";
	if (input.ownershipRole !== undefined && input.ownershipRole.length === 0) return "unavailable";
	const profiles = extraProfiles(
		input.resourceType,
		input.memberTable,
		input.ownerTable,
		input.sourceProfiles,
	);
	if (profiles === "unavailable") return "unavailable";
	const lockedResource = input.lockedResource;
	if (lockedResource !== undefined) {
		const projectedTypes = new Set([
			input.resourceType,
			...profiles.map((source) => source.resourceType),
		]);
		if (lockedResource.parents.some((parent) => !projectedTypes.has(parent.type)))
			return "unavailable";
	}
	try {
		const planned = planGovernanceTableAcquisition([
			{ ownerTable: input.ownerTable, memberTable: input.memberTable },
			...profiles.map((profile) => ({
				ownerTable: profile.ownerTable,
				memberTable: profile.memberTable,
			})),
		]);
		const typeOf = new Map<string, string>([
			[input.ownerTable, input.resourceType],
			[input.memberTable, input.resourceType],
			...profiles.flatMap((profile) => [
				[profile.ownerTable, profile.resourceType] as const,
				[profile.memberTable, profile.resourceType] as const,
			]),
		]);
		// One chain-row budget across every owner, member and identity read of this projection.
		const budget = createGovernanceProjectionBudget();
		const ownersByTable = new Map<
			string,
			{ resourceId: string; subjectType: string; subjectId: string }[]
		>();
		for (const relation of planned.owners) {
			const rows = await sqliteOwnerRows(
				tx,
				sqliteGovernanceOwnerScans(
					relation.ownerTable,
					input.tenantId,
					typeOf.get(relation.ownerTable) ?? "",
					input.plan,
				),
				budget,
			);
			if (rows === "unavailable") return "unavailable";
			ownersByTable.set(relation.ownerTable, rows);
		}
		const membershipsByTable = new Map<string, GovernanceProjectionRow[]>();
		for (const relation of planned.members) {
			const rows = await sqliteMembershipRows(
				tx,
				sqliteGovernanceMemberScans(
					relation.memberTable,
					input.tenantId,
					typeOf.get(relation.memberTable) ?? "",
					input.plan,
				),
				budget,
			);
			if (rows === "unavailable") return "unavailable";
			membershipsByTable.set(relation.memberTable, rows);
		}
		let tenantGroupMembership = false;
		for (const relation of planned.members) {
			const types = input.groupProbe?.members?.get(relation.memberTable);
			if (!types || types.size === 0 || tenantGroupMembership) continue;
			const found = await tx.query<SqlRow>(
				`SELECT resource_id FROM ${relation.memberTable} WHERE tenant_id = ? AND subject_type IN (${VALUES}) AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
				[input.tenantId, JSON.stringify([...types].sort()), input.now],
			);
			tenantGroupMembership = found.rows.length > 0;
		}
		const owners = ownersByTable.get(input.ownerTable);
		const memberships = membershipsByTable.get(input.memberTable);
		if (!owners || !memberships) return "unavailable";
		const sources: {
			resourceType: string;
			memberRoles: Readonly<Record<string, string>>;
			ownershipRole: string;
			memberships: GovernanceProjectionRow[];
			owners: { resourceId: string; subjectType: string; subjectId: string }[];
		}[] = [];
		for (const profile of profiles) {
			const owned = ownersByTable.get(profile.ownerTable);
			const members = membershipsByTable.get(profile.memberTable);
			if (!owned || !members) return "unavailable";
			sources.push({
				resourceType: profile.resourceType,
				memberRoles: profile.memberRoles,
				ownershipRole: profile.ownershipRole,
				memberships: members,
				owners: owned,
			});
		}
		const identity: GovernanceIdentityRow[] = [];
		if (input.identityRows !== undefined) {
			for (const row of input.identityRows) {
				if (
					(row.appliesTo !== "self" && row.appliesTo !== "descendants") ||
					row.subjectType.length === 0 ||
					row.subjectId.length === 0 ||
					row.role.length === 0 ||
					row.scopeType.length === 0 ||
					row.scopeId.length === 0
				)
					return "unavailable";
				identity.push({
					subjectType: row.subjectType,
					subjectId: row.subjectId,
					role: row.role,
					scopeType: row.scopeType,
					scopeId: row.scopeId,
					appliesTo: row.appliesTo,
				});
			}
		} else if (input.identityAssignmentTable !== undefined) {
			const table = quoteIdent(input.identityAssignmentTable);
			if (!table) return "unavailable";
			const rows = await sqliteGovernanceScanRows(
				tx,
				sqliteGovernanceIdentityScans(table, input.tenantId, input.plan),
				budget,
			);
			if (rows === "unavailable") return "unavailable";
			// Group-held rows anywhere may be a party's. The probe leaves out every row the read above
			// already returned (a planned principal's, or one on the chain), so no row is counted
			// twice and none needs deduplicating: identical rows are separate assignments.
			const groupTypes = [...(input.groupProbe?.identity ?? [])].sort();
			if (input.plan && groupTypes.length > 0) {
				const chain = pairsJson(input.plan.scopes);
				const probe = await tx.query<SqlRow>(
					`SELECT ${IDENTITY_SHAPE.columns} FROM ${table} WHERE ${column("tenant_id", true)} = ? AND ${column("subject_type", true)} IN (${VALUES}) AND NOT COALESCE((${column("subject_type", true)}, ${column("subject_id", true)}) IN (${PAIRS}), 0) AND NOT COALESCE((${column("scope_type", true)}, ${column("scope_id", true)}) IN (${PAIRS}), 0) ORDER BY ${IDENTITY_SHAPE.order} LIMIT ?`,
					[
						input.tenantId,
						JSON.stringify(groupTypes),
						pairsJson(input.plan.subjects),
						chain,
						GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT,
					],
				);
				rows.push(...probe.rows);
			}
			for (const row of rows) {
				const subjectType = text(row, "subject_type");
				const subjectId = text(row, "subject_id");
				const role = text(row, "role");
				const scopeType = text(row, "scope_type");
				const scopeId = text(row, "scope_id");
				const appliesTo = text(row, "applies_to");
				if (!subjectType || !subjectId || !role || !scopeType || !scopeId || !appliesTo)
					return "unavailable";
				identity.push({ subjectType, subjectId, role, scopeType, scopeId, appliesTo });
			}
		}
		const projection = governanceProjectionFromRows({
			now: input.now,
			resourceType: input.resourceType,
			memberRoles: input.memberRoles,
			memberships,
			identity,
			owners,
			...(input.ownershipRole !== undefined ? { ownershipRole: input.ownershipRole } : {}),
			...(sources.length > 0 ? { sources } : {}),
			...(lockedResource !== undefined ? { lockedResource } : {}),
		});
		if (projection === "unavailable" || !tenantGroupMembership) return projection;
		return { ...projection, tenantGroupMembership };
	} catch (error) {
		if (error instanceof GovernanceLockRestart) throw error;
		if (isRetryableBusyError(error)) throw error;
		return "unavailable";
	}
}

async function sqliteMembershipRows(
	tx: ParameterizedSqliteExecutor,
	scans: SqliteGovernanceScans,
	budget: GovernanceProjectionBudget,
): Promise<GovernanceProjectionRow[] | "unavailable"> {
	const members = await sqliteGovernanceScanRows(tx, scans, budget);
	if (members === "unavailable") return "unavailable";
	const memberships: GovernanceProjectionRow[] = [];
	for (const row of members) {
		const resourceId = text(row, "resource_id");
		const subjectType = text(row, "subject_type");
		const subjectId = text(row, "subject_id");
		const role = text(row, "role");
		const expiresAt = expiry(row.expires_at);
		if (!resourceId || !subjectType || !subjectId || !role || expiresAt === undefined)
			return "unavailable";
		memberships.push({ resourceId, subjectType, subjectId, role, expiresAt });
	}
	return memberships;
}

async function sqliteOwnerRows(
	tx: ParameterizedSqliteExecutor,
	scans: SqliteGovernanceScans,
	budget: GovernanceProjectionBudget,
): Promise<{ resourceId: string; subjectType: string; subjectId: string }[] | "unavailable"> {
	const owners = await sqliteGovernanceScanRows(tx, scans, budget);
	if (owners === "unavailable") return "unavailable";
	const refs: { resourceId: string; subjectType: string; subjectId: string }[] = [];
	for (const row of owners) {
		const resourceId = text(row, "resource_id");
		const subjectType = text(row, "subject_type");
		const subjectId = text(row, "subject_id");
		if (!resourceId || !subjectType || !subjectId) return "unavailable";
		refs.push({ resourceId, subjectType, subjectId });
	}
	return refs;
}

/**
 * The column's canonical text under the binary collation. Only `text` and `integer` storage classes
 * carry an identity; anything else becomes `NULL`, which matches nothing and fails closed on read.
 */
function canonicalText(column: string): string {
	return `(CASE WHEN typeof(${column}) IN ('text', 'integer') THEN CAST(${column} AS TEXT) ELSE NULL END) COLLATE BINARY`;
}

/**
 * The rows whose `column` is `param` exactly. The `IN` list keeps the column's index usable, but
 * over `COLLATE NOCASE` it also matches another subject or tenant, so the canonical text decides.
 */
function canonicalParamEquals(column: string, param: string): string {
	return `(${column} IN (${param}, CAST(${param} AS INTEGER)) AND ${canonicalText(column)} = ${param})`;
}

export async function sqliteGovernancePrincipalClosure(
	tx: ParameterizedSqliteExecutor,
	input: {
		readonly tenantId: string;
		readonly subject: GovernanceFoundationRef;
		readonly group?: SqliteGovernanceGroupSource;
		/**
		 * Group subject types the adapter can name. When this is non-empty and `group` is omitted,
		 * the closure is unavailable. Omit the field only as the interim subject-only default.
		 */
		readonly groupSubjectTypes?: ReadonlySet<string> | readonly string[];
	},
): Promise<readonly GovernanceFoundationRef[] | "unavailable"> {
	if (!input.group) {
		const types = input.groupSubjectTypes;
		if (types !== undefined) {
			const count = "size" in types ? types.size : types.length;
			if (count > 0) return "unavailable";
		}
		return [{ type: input.subject.type, id: input.subject.id }];
	}
	try {
		const profile = sqliteGroupGraphProfile(
			input.group.tables,
			input.tenantId,
			input.group.teamType,
			input.group.identityStability,
		);
		if (!profile) return "unavailable";
		const directTable = quoteIdent(input.group.directTable);
		if (!directTable) return "unavailable";
		const store = sqliteGroupGraphStore(tx, input.group.tables, profile);
		const admission = await store.readAdmission();
		const directRows = await tx.query<SqlRow>(
			`SELECT ${canonicalText("group_type")} AS group_type, ${canonicalText("group_id")} AS group_id FROM ${directTable} WHERE ${canonicalParamEquals("tenant_id", "?1")} AND ${canonicalParamEquals("subject_type", "?2")} AND ${canonicalParamEquals("subject_id", "?3")}`,
			[input.tenantId, input.subject.type, input.subject.id],
		);
		const direct: { type: string; id: string }[] = [];
		for (const row of directRows.rows) {
			const type = text(row, "group_type");
			const id = text(row, "group_id");
			if (!type || !id) return "unavailable";
			direct.push({ type, id });
		}
		const graph =
			admission === null ? "absent" : admission.state === "quarantined" ? "quarantined" : "active";
		const resolution = await resolveStoredLineage(
			profile,
			store,
			{
				async readEndpoint(group) {
					const node = await store.readNode(group);
					if (!node) return { present: false as const };
					return { present: true as const, incarnation: node.registryIncarnation };
				},
			},
			graph,
			direct,
		);
		return governancePrincipalsFromLineage(input.subject, resolution);
	} catch (error) {
		if (error instanceof GovernanceLockRestart) throw error;
		if (isRetryableBusyError(error)) throw error;
		return "unavailable";
	}
}
