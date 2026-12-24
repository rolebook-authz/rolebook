import { validEpochMs } from "@rolebook/sharing/internal/transaction-runtime";
/**
 * Locked PostgreSQL reads for governed delegation evidence.
 * Membership, identity and group closure come from this transaction. Caller status flags are not read.
 */
import {
	createGovernanceProjectionBudget,
	GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT,
	GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	GOVERNANCE_PROJECTION_ROW_CAP,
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
import { postgresGroupGraphProfile, postgresGroupGraphStore } from "./group-graph-sql.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import { quoteIdentifier } from "./schema.js";
import {
	isRetryableSerializationError,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "./sql.js";
import { validPostgresId } from "./statements.js";

const IDENT = /^[a-z][a-z0-9_]{0,62}$/;

export interface PostgresGovernanceGroupSource {
	readonly tables: HierarchyControlTableNames;
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly directTable: string;
}

function quoteIdent(schema: string, name: string): string | undefined {
	if (!IDENT.test(schema) || !IDENT.test(name)) return undefined;
	return quoteIdentifier([schema, name]);
}

/**
 * One registered resource type besides the command's primary tables.
 * `memberTable` and `ownerTable` use the same identifier form as the primary tables.
 * A profile whose `resourceType` equals the primary is ignored. A repeated type, a shared
 * table, or a blank ownership role is unavailable. Role maps are never applied across types.
 */
export interface PostgresGovernanceSourceProfile {
	readonly resourceType: string;
	readonly memberTable: string;
	readonly ownerTable: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	/** The SQL type of this profile's `resource_id`. Omit for `text`. */
	readonly resourceSqlType?: PostgresGovernanceResourceSqlType;
}

function extraProfiles(
	primaryType: string,
	primaryMemberTable: string,
	primaryOwnerTable: string,
	sourceProfiles: readonly PostgresGovernanceSourceProfile[] | undefined,
): PostgresGovernanceSourceProfile[] | "unavailable" {
	const extras: PostgresGovernanceSourceProfile[] = [];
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

/** One owner, member or identity read: the same text for the lock step and the reader. */
export interface PostgresGovernanceScan {
	readonly sql: string;
	readonly values: readonly SqlValue[];
}

/** The SQL type of one owner or member table's `resource_id`. */
export type PostgresGovernanceResourceSqlType = "text" | "uuid";

/**
 * This type's chain ids, as the column's own type accepts them. A text that is not a uuid names no
 * row of a uuid column, so it is left out rather than failing the cast.
 */
function chainIds(
	plan: GovernanceProjectionPlan,
	resourceType: string,
	sqlType: PostgresGovernanceResourceSqlType,
): string[] {
	const ids = governanceProjectionScopeIds(plan, resourceType);
	return sqlType === "uuid" ? ids.filter((id) => validPostgresId(id, "uuid")) : [...ids];
}

/**
 * One owner or member read, as a single ordered `FOR UPDATE` scan so every governed write takes
 * these rows in one global `(resource_id, subject_type, subject_id)` order. The rows are the
 * chain's (every row on this type's chain scopes, at most `chainLimit`) and, for each planned
 * principal, at most `perPrincipal` of its rows elsewhere. The two sets are disjoint;
 * `rolebook_chain` tells them apart so only chain rows are charged to the chain-row cap.
 */
function sharingScan(
	columns: string,
	order: string,
	key: string,
	offChainOrder: string,
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
	chainLimit: number,
	perPrincipal: number,
	sqlType: PostgresGovernanceResourceSqlType,
): PostgresGovernanceScan {
	if (!plan)
		return {
			sql: `SELECT ${columns}, true AS rolebook_chain FROM ${table} WHERE tenant_id = $1 ORDER BY ${order} LIMIT $2 FOR UPDATE`,
			values: [tenantId, chainLimit],
		};
	const ids = `$2::${sqlType}[]`;
	const keys = key
		.split(", ")
		.map((name) => `o.${name}`)
		.join(", ");
	return {
		sql: `SELECT ${columns}, resource_id = ANY(${ids}) AS rolebook_chain FROM ${table} WHERE tenant_id = $1 AND (${key}) IN ((SELECT ${key} FROM ${table} WHERE tenant_id = $1 AND resource_id = ANY(${ids}) LIMIT $5) UNION ALL (SELECT w.* FROM unnest($3::text[], $4::text[]) AS s(subject_type, subject_id) CROSS JOIN LATERAL (SELECT ${keys} FROM ${table} AS o WHERE o.tenant_id = $1 AND o.subject_type = s.subject_type AND o.subject_id = s.subject_id AND o.resource_id <> ALL(${ids}) ORDER BY ${offChainOrder} LIMIT $6) AS w)) ORDER BY ${order} FOR UPDATE`,
		values: [
			tenantId,
			chainIds(plan, resourceType, sqlType),
			plan.subjects.map((subject) => subject.type),
			plan.subjects.map((subject) => subject.id),
			chainLimit,
			perPrincipal,
		],
	};
}

/**
 * Owner rows of one table in lock order: `(resource_id, subject_type, subject_id)`, `FOR UPDATE`.
 * Every row on this type's chain scopes (at most `limit`, see `GOVERNANCE_PROJECTION_ROW_CAP`), and
 * one row per planned principal elsewhere: off-chain owner rows only say which types it owns.
 */
export function postgresGovernanceOwnerScan(
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
	limit: number = GOVERNANCE_PROJECTION_ROW_CAP + 1,
	sqlType: PostgresGovernanceResourceSqlType = "text",
): PostgresGovernanceScan {
	return sharingScan(
		"resource_id, subject_type, subject_id",
		"resource_id, subject_type, subject_id",
		"resource_id",
		"o.resource_id",
		table,
		tenantId,
		resourceType,
		plan,
		limit,
		1,
		sqlType,
	);
}

/**
 * Member rows of one table in lock order: `(resource_id, subject_type, subject_id, role)`. Every row
 * on this type's chain scopes (at most `limit`), and up to `GOVERNANCE_PRINCIPAL_ROW_LIMIT` per
 * planned principal elsewhere, sorting permanent and latest-expiring rows first so expired rows
 * can never crowd out live memberships or live denies.
 */
export function postgresGovernanceMemberScan(
	table: string,
	tenantId: string,
	resourceType: string,
	plan: GovernanceProjectionPlan | undefined,
	limit: number = GOVERNANCE_PROJECTION_ROW_CAP + 1,
	sqlType: PostgresGovernanceResourceSqlType = "text",
): PostgresGovernanceScan {
	return sharingScan(
		"resource_id, subject_type, subject_id, role, expires_at, (date_part('microseconds', expires_at)::int % 1000) AS expiry_remainder_micros",
		"resource_id, subject_type, subject_id, role",
		"resource_id, subject_type, subject_id",
		"o.expires_at IS NOT NULL, o.expires_at DESC, o.resource_id",
		table,
		tenantId,
		resourceType,
		plan,
		limit,
		GOVERNANCE_PRINCIPAL_ROW_LIMIT,
		sqlType,
	);
}

const IDENTITY_COLUMNS = "subject_type, subject_id, role, scope_type, scope_id, applies_to";
const IDENTITY_ORDER = "subject_type, subject_id, role, scope_type, scope_id, applies_to";

/**
 * Identity-assignment rows, `FOR UPDATE` in one ordered scan: every row scoped to a chain resource,
 * whoever holds it (at most `limit`), and up to `GOVERNANCE_PRINCIPAL_ROW_LIMIT` per planned
 * principal scoped elsewhere. Rows are picked by `(tableoid, ctid)`, so identical rows stay
 * separate assignments and partitioned tables cannot collide across partitions. `table` is already
 * quoted. Without a plan the read is tenant-wide.
 */
export function postgresGovernanceIdentityScan(
	table: string,
	tenantId: string,
	plan: GovernanceProjectionPlan | undefined,
	limit: number = GOVERNANCE_PROJECTION_ROW_CAP + 1,
): PostgresGovernanceScan {
	if (!plan)
		return {
			sql: `SELECT ${IDENTITY_COLUMNS}, true AS rolebook_chain FROM ${table} WHERE tenant_id = $1 ORDER BY ${IDENTITY_ORDER} LIMIT $2 FOR UPDATE`,
			values: [tenantId, limit],
		};
	const chain = (alias: string) =>
		`COALESCE((${alias}scope_type, ${alias}scope_id) IN (SELECT * FROM unnest($4::text[], $5::text[])), false)`;
	return {
		sql: `SELECT ${IDENTITY_COLUMNS}, ${chain("")} AS rolebook_chain FROM ${table} WHERE tenant_id = $1 AND (tableoid, ctid) IN ((SELECT tableoid, ctid FROM ${table} WHERE tenant_id = $1 AND ${chain("")} LIMIT $6) UNION ALL (SELECT w.tableoid, w.ctid FROM unnest($2::text[], $3::text[]) AS s(subject_type, subject_id) CROSS JOIN LATERAL (SELECT o.tableoid, o.ctid FROM ${table} AS o WHERE o.tenant_id = $1 AND o.subject_type = s.subject_type AND o.subject_id = s.subject_id AND NOT ${chain("o.")} ORDER BY o.role, o.scope_type, o.scope_id, o.applies_to LIMIT $7) AS w)) ORDER BY ${IDENTITY_ORDER} FOR UPDATE`,
		values: [
			tenantId,
			plan.subjects.map((subject) => subject.type),
			plan.subjects.map((subject) => subject.id),
			plan.scopes.map((scope) => scope.type),
			plan.scopes.map((scope) => scope.id),
			limit,
			GOVERNANCE_PRINCIPAL_ROW_LIMIT,
		],
	};
}

/**
 * Run one narrowed read and charge its chain rows to `budget`: past the chain-row cap is
 * unavailable. Every row is kept, duplicates included: the binding bound counts rows.
 */
async function postgresScanRows(
	tx: ParameterizedSqlExecutor,
	scan: PostgresGovernanceScan,
	budget: GovernanceProjectionBudget,
): Promise<SqlRow[] | "unavailable"> {
	const read = await tx.query<SqlRow>(scan.sql, scan.values);
	const chain = read.rows.filter((row) => row.rolebook_chain === true).length;
	if (!budget.take(chain)) return "unavailable";
	return [...read.rows];
}

/**
 * Subject-only group evidence probes. `identity`: group subject types whose identity rows anywhere
 * may be a party's (the first `GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT` are read). `members`: per
 * member table, the group types whose live membership anywhere makes an inheriting proof
 * incomplete. Each probe is bounded; neither reads the tenant's other rows.
 */
export interface PostgresGovernanceGroupProbe {
	readonly identity: ReadonlySet<string>;
	readonly members?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The same executor, with each scan's trailing `FOR UPDATE` dropped: a snapshot read. */
function snapshotReader(executor: ParameterizedSqlExecutor): ParameterizedSqlExecutor {
	const query: ParameterizedSqlExecutor["query"] = (sql, values) =>
		executor.query(sql.replace(/ FOR UPDATE$/, ""), values);
	// The executor may be frozen: shadow `query` with a defined property, never an assignment.
	return Object.create(executor, { query: { value: query } }) as ParameterizedSqlExecutor;
}

export async function postgresGovernanceProjection(
	executor: ParameterizedSqlExecutor,
	input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly now: number;
		readonly schema: string;
		readonly memberTable: string;
		readonly ownerTable: string;
		readonly memberRoles: Readonly<Record<string, string>>;
		/** The SQL type of the primary tables' `resource_id`. Omit for `text`. */
		readonly resourceSqlType?: PostgresGovernanceResourceSqlType;
		readonly identityAssignmentTable?: string;
		/** `unbound` when identity rows can exist and no table is locked. Omit keeps the interim empty list. */
		readonly identitySource?: "none" | "unbound";
		/** Assignments already read from the bound local-identity projection. The assignment table is not used. */
		readonly identityRows?: readonly GovernanceIdentityRow[];
		/** Ownership role stored on primary owner rows. Omit and the seal supplies the primary role. */
		readonly ownershipRole?: string;
		/** Other registered resource types. Same table-identifier form as the primary tables. */
		readonly sourceProfiles?: readonly PostgresGovernanceSourceProfile[];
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
		readonly groupProbe?: PostgresGovernanceGroupProbe;
		/** Read the same rows from the transaction's snapshot without `FOR UPDATE`. */
		readonly readOnly?: boolean;
	},
): Promise<(GovernanceProjection & { readonly tenantGroupMembership?: boolean }) | "unavailable"> {
	if (input.lockedResource === "unbound") return "unavailable";
	const tx = input.readOnly ? snapshotReader(executor) : executor;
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
		const sqlTypeOf = new Map<string, PostgresGovernanceResourceSqlType>([
			[input.ownerTable, input.resourceSqlType ?? "text"],
			[input.memberTable, input.resourceSqlType ?? "text"],
			...profiles.flatMap((profile) => [
				[profile.ownerTable, profile.resourceSqlType ?? "text"] as const,
				[profile.memberTable, profile.resourceSqlType ?? "text"] as const,
			]),
		]);
		// One chain-row budget across every owner, member and identity read of this projection.
		const budget = createGovernanceProjectionBudget();
		const ownersByTable = new Map<
			string,
			{ resourceId: string; subjectType: string; subjectId: string }[]
		>();
		for (const relation of planned.owners) {
			const rows = await postgresOwnerRows(
				tx,
				postgresGovernanceOwnerScan(
					relation.ownerTable,
					input.tenantId,
					typeOf.get(relation.ownerTable) ?? "",
					input.plan,
					budget.limit(),
					sqlTypeOf.get(relation.ownerTable),
				),
				budget,
			);
			if (rows === "unavailable") return "unavailable";
			ownersByTable.set(relation.ownerTable, rows);
		}
		const membershipsByTable = new Map<string, GovernanceProjectionRow[]>();
		for (const relation of planned.members) {
			const rows = await postgresMembershipRows(
				tx,
				postgresGovernanceMemberScan(
					relation.memberTable,
					input.tenantId,
					typeOf.get(relation.memberTable) ?? "",
					input.plan,
					budget.limit(),
					sqlTypeOf.get(relation.memberTable),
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
				`SELECT resource_id FROM ${relation.memberTable} WHERE tenant_id = $1 AND subject_type = ANY($2::text[]) AND (expires_at IS NULL OR expires_at > $3::timestamptz) LIMIT 1`,
				[input.tenantId, [...types].sort(), new Date(input.now)],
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
			const table = quoteIdent(input.schema, input.identityAssignmentTable);
			if (!table) return "unavailable";
			const rows = await postgresScanRows(
				tx,
				postgresGovernanceIdentityScan(table, input.tenantId, input.plan, budget.limit()),
				budget,
			);
			if (rows === "unavailable") return "unavailable";
			// Group-held rows anywhere may be a party's. The probe leaves out every row the read above
			// already returned (a planned principal's, or one on the chain), so no row is counted
			// twice and none needs deduplicating: identical rows are separate assignments.
			const groupTypes = [...(input.groupProbe?.identity ?? [])].sort();
			if (input.plan && groupTypes.length > 0) {
				const probe = await tx.query<SqlRow>(
					`SELECT ${IDENTITY_COLUMNS} FROM ${table} WHERE tenant_id = $1 AND subject_type = ANY($2::text[]) AND NOT COALESCE((subject_type, subject_id) IN (SELECT * FROM unnest($3::text[], $4::text[])), false) AND NOT COALESCE((scope_type, scope_id) IN (SELECT * FROM unnest($5::text[], $6::text[])), false) ORDER BY ${IDENTITY_ORDER} LIMIT $7`,
					[
						input.tenantId,
						groupTypes,
						input.plan.subjects.map((subject) => subject.type),
						input.plan.subjects.map((subject) => subject.id),
						input.plan.scopes.map((scope) => scope.type),
						input.plan.scopes.map((scope) => scope.id),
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
		if (isRetryableSerializationError(error)) throw error;
		return "unavailable";
	}
}

async function postgresMembershipRows(
	tx: ParameterizedSqlExecutor,
	scan: PostgresGovernanceScan,
	budget: GovernanceProjectionBudget,
): Promise<GovernanceProjectionRow[] | "unavailable"> {
	const members = await postgresScanRows(tx, scan, budget);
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
		const remainder = row.expiry_remainder_micros;
		if (
			remainder != null &&
			(typeof remainder !== "number" ||
				!Number.isInteger(remainder) ||
				remainder < 0 ||
				remainder > 999)
		)
			return "unavailable";
		memberships.push({
			resourceId,
			subjectType,
			subjectId,
			role,
			expiresAt,
			...(typeof remainder === "number" && remainder > 0 && { expiryRemainderMicros: remainder }),
		});
	}
	return memberships;
}

async function postgresOwnerRows(
	tx: ParameterizedSqlExecutor,
	scan: PostgresGovernanceScan,
	budget: GovernanceProjectionBudget,
): Promise<{ resourceId: string; subjectType: string; subjectId: string }[] | "unavailable"> {
	const owners = await postgresScanRows(tx, scan, budget);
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
 * The quoted table a closure reads direct teams from. `undefined` for a name that is not a plain
 * identifier, for which every closure answers unavailable.
 */
export function postgresGovernanceDirectTable(
	schema: string,
	group: PostgresGovernanceGroupSource,
): string | undefined {
	return quoteIdent(schema, group.directTable);
}

/** A column's exact text: `::text` keeps the column's collation, the binary `"C"` one replaces it. */
function exactText(column: string): string {
	return `(${column}::text) COLLATE "C"`;
}

/**
 * The rows whose `column` is `param` exactly. The plain `=` gives the parameter the column's type
 * and keeps its index usable, but over `citext` or a case-insensitive collation it also matches
 * another subject or tenant, so the second comparison is of exact text.
 */
function exactParamEquals(column: string, param: string): string {
	return `${column} = ${param} AND ${exactText(column)} = ${param}::text`;
}

export async function postgresGovernancePrincipalClosure(
	tx: ParameterizedSqlExecutor,
	input: {
		readonly tenantId: string;
		readonly schema: string;
		readonly subject: GovernanceFoundationRef;
		readonly group?: PostgresGovernanceGroupSource;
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
		const profile = postgresGroupGraphProfile(
			input.group.tables,
			input.tenantId,
			input.group.teamType,
			input.group.identityStability,
		);
		if (!profile) return "unavailable";
		const directTable = postgresGovernanceDirectTable(input.schema, input.group);
		if (!directTable) return "unavailable";
		const store = postgresGroupGraphStore(tx, input.group.tables, profile);
		const admission = await store.readAdmission();
		const directRows = await tx.query<SqlRow>(
			`SELECT ${exactText("group_type")} AS group_type, ${exactText("group_id")} AS group_id FROM ${directTable} WHERE ${exactParamEquals("tenant_id", "$1")} AND ${exactParamEquals("subject_type", "$2")} AND ${exactParamEquals("subject_id", "$3")}`,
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
		if (isRetryableSerializationError(error)) throw error;
		return "unavailable";
	}
}
