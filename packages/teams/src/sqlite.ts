import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError, validOpaqueId } from "@rolebook/sharing";
import type { ParameterizedSqliteExecutor, QualifiedIdentifier } from "@rolebook/sharing-sqlite";
import { quoteIdentifier } from "@rolebook/sharing-sqlite";
import { foundExactly } from "./exact-row.js";
import {
	MAX_TEAMS_PER_SUBJECT,
	TEAM_SUBJECT_TYPE,
	TeamDirectoryError,
	type TeamMemberDirectory,
	type TeamMembersPage,
	type TeamRef,
	type TeamRegistry,
	teamRefsFromIds,
} from "./index.js";
import { nestedTeamRefsFromIds } from "./nested-directory.js";

/** Where teams and team memberships live in SQLite. Every name is a validated, quoted SQL identifier. */
export interface SqliteTeamDirectoryTables {
	readonly team: {
		readonly table: QualifiedIdentifier;
		readonly idColumn: string;
		/** The tenant (organization or workspace) a team belongs to. */
		readonly tenantColumn: string;
	};
	readonly member: {
		readonly table: QualifiedIdentifier;
		readonly teamIdColumn: string;
		readonly subjectIdColumn: string;
		/**
		 * The tenant column on the membership row, which the lookups require to equal the team's
		 * tenant. Required unless `teamIdsGloballyUnique` is true: when a team ID is unique only within
		 * its tenant, a membership row without one cannot say which tenant's team it belongs to.
		 */
		readonly tenantColumn?: string;
	};
	/**
	 * Declares that the team ID column alone is unique across every tenant in its canonical text
	 * representation (for example, it is a `TEXT` primary key without case-insensitive aliases), so a
	 * membership row's team ID names exactly one team. Without `member.tenantColumn` this must be
	 * `true`, or the directory refuses to build.
	 */
	readonly teamIdsGloballyUnique?: boolean;
	/** The individual subject type whose ID `subjectIdColumn` holds. Defaults to `"user"`. */
	readonly subjectType?: string;
	/** Defaults to `"team"`. */
	readonly teamType?: string;
}

/** Application-owned SQLite `team` and `team_member` tables, matching `DEFAULT_SQL_TEAM_TABLES`. */
export const DEFAULT_SQLITE_TEAM_TABLES: SqliteTeamDirectoryTables = Object.freeze({
	team: Object.freeze({ table: "team", idColumn: "id", tenantColumn: "tenant_id" }),
	member: Object.freeze({
		table: "team_member",
		teamIdColumn: "team_id",
		subjectIdColumn: "user_id",
		tenantColumn: "tenant_id",
	}),
});

export interface SqliteTeamDirectoryOptions {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tables?: SqliteTeamDirectoryTables;
}

interface CompiledDirectoryTables {
	readonly teamTable: string;
	readonly teamId: string;
	readonly teamTenant: string;
	readonly memberTable: string;
	readonly memberTeamId: string;
	readonly memberSubjectId: string;
	readonly memberTenant: string | undefined;
	readonly membersCte: string;
	readonly subjectType: string;
	readonly teamType: string;
}

/** The quoted names one subject's team lookup reads, for the flat and the nested directory alike. */
type MembershipColumns = Pick<
	CompiledDirectoryTables,
	| "teamTable"
	| "teamId"
	| "teamTenant"
	| "memberTable"
	| "memberTeamId"
	| "memberSubjectId"
	| "memberTenant"
>;

/** The largest `limit` `membersOf()` accepts. */
const MAX_MEMBERS_PAGE_LIMIT = 100;

/** Validate and quote every identifier once, before any SQL runs. */
function compileDirectoryTables(tables: SqliteTeamDirectoryTables): CompiledDirectoryTables {
	const { team, member } = tables;
	// Without a membership tenant, a membership joins its team by team ID alone, so tenant B's team
	// "eng" would satisfy tenant A's "eng" unless no two tenants can share a team ID. Make the
	// application say which holds.
	if (member.tenantColumn === undefined && tables.teamIdsGloballyUnique !== true)
		throw new TypeError(
			"member.tenantColumn is required unless teamIdsGloballyUnique declares team IDs unique across tenants",
		);
	const subjectType = tables.subjectType ?? "user";
	const teamType = tables.teamType ?? TEAM_SUBJECT_TYPE;
	// teamsOf() answers no teams for a team, so individuals of the team type would lose every team.
	if (subjectType === teamType) throw new TypeError("subjectType must differ from teamType");
	const baseName = (identifier: QualifiedIdentifier): string =>
		(typeof identifier === "string"
			? identifier
			: (identifier[identifier.length - 1] ?? "")
		).toLowerCase();
	const usedNames = new Set([baseName(team.table), baseName(member.table)]);
	let membersCte = "rolebook_members_cte";
	while (usedNames.has(membersCte)) membersCte += "_";
	return Object.freeze({
		teamTable: quoteIdentifier(team.table),
		teamId: quoteIdentifier([team.idColumn]),
		teamTenant: quoteIdentifier([team.tenantColumn]),
		memberTable: quoteIdentifier(member.table),
		memberTeamId: quoteIdentifier([member.teamIdColumn]),
		memberSubjectId: quoteIdentifier([member.subjectIdColumn]),
		memberTenant:
			member.tenantColumn === undefined ? undefined : quoteIdentifier([member.tenantColumn]),
		membersCte: quoteIdentifier([membersCte]),
		subjectType,
		teamType,
	});
}

/**
 * The column's canonical text spelling under SQLite's binary collation: exact byte comparison and
 * ordering in the database text encoding (UTF-8 by default). Only `text` and `integer` storage
 * classes carry a canonical text identity; `null`, `real`, and `blob` become `NULL` so they never
 * coerce into a false string match and fail closed on read.
 */
function canonicalText(column: string): string {
	return `(CASE WHEN typeof(${column}) IN ('text', 'integer') THEN CAST(${column} AS TEXT) ELSE NULL END) COLLATE BINARY`;
}

/**
 * Index-friendly equality pre-filter paired with canonical `COLLATE BINARY` verification.
 * SQLite uses indexes on `TEXT`, `INTEGER`, and `COLLATE NOCASE` columns via the `IN` list, while
 * the canonical check rejects numeric aliases (`"007"` for `7`), case variants, and `REAL`/`BLOB`.
 */
function canonicalParamEquals(column: string, param: string): string {
	return `(${column} IN (${param}, CAST(${param} AS INTEGER)) AND ${canonicalText(column)} = ${param})`;
}

/**
 * Index-friendly join predicate paired with canonical `COLLATE BINARY` equality on both columns so
 * `COLLATE NOCASE` case variants and `INTEGER`/`TEXT` numeric aliases (`7` vs `"007"`) never join.
 */
function canonicalColumnJoin(left: string, right: string): string {
	return `(${left} IN (${right}, CAST(${right} AS TEXT), CAST(${right} AS INTEGER)) AND ${canonicalText(left)} = ${canonicalText(right)})`;
}

/** The join from a membership row to its team in the explicit tenant `?1`. */
function membershipJoin(compiled: MembershipColumns): string {
	const { teamTable, teamId, teamTenant, memberTable, memberTeamId, memberTenant } = compiled;
	const teamJoin = canonicalColumnJoin(`team.${teamId}`, `membership.${memberTeamId}`);
	const tenantJoin =
		memberTenant === undefined
			? ""
			: ` AND ${canonicalText(`membership.${memberTenant}`)} = ${canonicalText(`team.${teamTenant}`)}`;
	const memberTenantFilter =
		memberTenant === undefined
			? ""
			: ` AND ${canonicalParamEquals(`membership.${memberTenant}`, "?1")}`;
	return `${memberTable} AS membership JOIN ${teamTable} AS team ON ${teamJoin}${tenantJoin} WHERE ${canonicalParamEquals(`team.${teamTenant}`, "?1")}${memberTenantFilter}`;
}

/** The subject's teams in the explicit tenant `?1`; `?2` is the subject ID, `?3` the row limit. */
function teamsQuery(compiled: MembershipColumns): string {
	const teamId = canonicalText(`team.${compiled.teamId}`);
	return `SELECT DISTINCT ${teamId} AS team_id FROM ${membershipJoin(compiled)} AND ${canonicalParamEquals(`membership.${compiled.memberSubjectId}`, "?2")} ORDER BY team_id LIMIT ?3`;
}

/**
 * One page of a team's direct members in the explicit tenant `?1`: `?2` is the team ID compared as
 * canonical text under `BINARY` collation on both `team` and `membership` so no alias matches, then
 * (when `afterCursor`) `?3` is the exclusive lower bound, and finally the row limit (`?3` or `?4`).
 * The page and invalid-row indicator share a single snapshot. The indicator is a NULL ID so
 * even an empty continuation page goes through the same fail-closed check as the page rows.
 */
function membersQuery(compiled: CompiledDirectoryTables, afterCursor: boolean): string {
	const subjectId = canonicalText(`membership.${compiled.memberSubjectId}`);
	const cte = compiled.membersCte;
	const cursorFilter = afterCursor ? "WHERE member_id > ?3" : "";
	const limitParam = afterCursor ? "?4" : "?3";
	// Reject NULL, empty, embedded NUL, bytes past the active encoding's 128-unit cap (384 UTF-8,
	// 256 UTF-16), >128 code points, and any 1–384 byte non-ASCII or ill-formed UTF-8 row while
	// keeping pure ASCII on an O(1) fast path. Measure char(1) directly so an application table
	// named pragma_encoding cannot shadow the encoding check.
	return `WITH ${cte} AS (
		SELECT DISTINCT ${subjectId} AS member_id FROM ${membershipJoin(compiled)}
		AND ${canonicalParamEquals(`team.${compiled.teamId}`, "?2")}
		AND ${canonicalParamEquals(`membership.${compiled.memberTeamId}`, "?2")}
	)
	SELECT NULL AS subject_id WHERE EXISTS (
		SELECT 1 FROM ${cte}
		WHERE member_id IS NULL OR member_id = '' OR instr(member_id, char(0)) > 0
		OR length(CAST(member_id AS BLOB)) > CASE WHEN length(CAST(char(1) AS BLOB)) = 1 THEN 384 ELSE 256 END
		OR length(member_id) > 128
		OR CASE WHEN length(CAST(char(1) AS BLOB)) = 1
			AND (length(CAST(member_id AS BLOB)) > length(member_id)
				OR member_id GLOB ('*[^' || char(1) || '-' || char(127) || ']*'))
		THEN (
			WITH RECURSIVE positions(i) AS (
				SELECT 1 UNION ALL SELECT i + 1 FROM positions WHERE i < length(member_id)
			),
			chars(n, h) AS (
				SELECT length(CAST(substr(member_id, i, 1) AS BLOB)), hex(CAST(substr(member_id, i, 1) AS BLOB))
				FROM positions
			)
			SELECT COALESCE(SUM(CASE
				WHEN n = 1 AND h <= '7F' THEN 1
				WHEN n = 2 AND h BETWEEN 'C280' AND 'DFBF' THEN 1
				WHEN n = 3 AND (h BETWEEN 'E0A080' AND 'ED9FBF' OR h BETWEEN 'EE8080' AND 'EFBFBF') THEN 1
				WHEN n = 4 AND h BETWEEN 'F0908080' AND 'F48FBFBF' THEN 2
				ELSE 129
			END), 0) FROM chars
		) > 128 ELSE 0 END
	)
	UNION ALL SELECT member_id AS subject_id FROM (
		SELECT member_id FROM ${cte} ${cursorFilter} ORDER BY member_id LIMIT ${limitParam}
	) ORDER BY subject_id COLLATE BINARY`;
}

/**
 * A SQLite team directory over application-owned team and team-membership tables, read through the
 * same parameterized executor seam `@rolebook/sharing-sqlite` uses (including `bun:sqlite` and
 * `SqliteQueryExecutor`). Every lookup names the explicit tenant and subject; nothing is inferred
 * from a session. It is also a `TeamMemberDirectory`: `membersOf()` pages one team's direct members
 * with the same tenant rules.
 */
export function createSqliteTeamDirectory(
	options: SqliteTeamDirectoryOptions,
): TeamRegistry & TeamMemberDirectory {
	const { executor } = options;
	const compiled = compileDirectoryTables(options.tables ?? DEFAULT_SQLITE_TEAM_TABLES);
	const { teamTable, teamTenant, subjectType, teamType } = compiled;
	const idText = canonicalText(`team.${compiled.teamId}`);
	const teams = teamsQuery(compiled);
	const existsQuery = `SELECT ${idText} AS team_id FROM ${teamTable} AS team WHERE ${canonicalParamEquals(`team.${teamTenant}`, "?1")} AND ${canonicalParamEquals(`team.${compiled.teamId}`, "?2")}`;
	const firstMembersPage = membersQuery(compiled, false);
	const nextMembersPage = membersQuery(compiled, true);

	async function teamsOf(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): Promise<readonly TeamRef[]> {
		const { tenantId, subject } = input;
		// Teams never nest, so a team belongs to none. Any other type is not an individual this
		// directory knows: answering [] would silently drop every team, and any deny one carries.
		if (subject.type === teamType) return Object.freeze([]);
		if (subject.type !== subjectType)
			throw new TeamDirectoryError(
				"UNSUPPORTED_SUBJECT_TYPE",
				`this team directory answers only for subjects of type "${subjectType}"`,
			);
		const result = await executor.query<{ readonly team_id?: unknown }>(teams, [
			tenantId,
			subject.id,
			// One row past the bound, so an oversized membership fails closed instead of truncating.
			MAX_TEAMS_PER_SUBJECT + 1,
		]);
		return teamRefsFromIds(
			result.rows.map((row) => row.team_id),
			teamType,
		);
	}

	async function teamExists(input: {
		readonly tenantId: string;
		readonly team: { readonly type: string; readonly id: string };
	}): Promise<boolean> {
		// Read once, before the await: the caller may change its input while the query runs.
		const { tenantId, team } = input;
		const { type, id: teamId } = team;
		if (type !== teamType) return false;
		const result = await executor.query<{ readonly team_id?: unknown }>(existsQuery, [
			tenantId,
			teamId,
		]);
		return foundExactly(result.rows, teamId);
	}

	async function membersOf(input: {
		readonly tenantId: string;
		readonly group: { readonly type: string; readonly id: string };
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<TeamMembersPage> {
		const { tenantId, group, limit, cursor } = input;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBERS_PAGE_LIMIT)
			throw new TeamDirectoryError(
				"INVALID_LIMIT",
				`limit must be an integer from 1 to ${MAX_MEMBERS_PAGE_LIMIT}`,
			);
		if (cursor !== undefined && (!validOpaqueId(cursor) || cursor.includes("\0")))
			throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a member cursor must be an opaque ID");
		// Only a team of this directory's type, in a well-formed tenant, can have members.
		if (group.type !== teamType || !validOpaqueId(group.id) || !validOpaqueId(tenantId))
			return Object.freeze({ members: Object.freeze([]), exhausted: true });
		// One row past the page, so a full page knows whether another follows.
		const result = await executor.query<{
			readonly subject_id?: unknown;
		}>(
			cursor === undefined ? firstMembersPage : nextMembersPage,
			cursor === undefined
				? [tenantId, group.id, limit + 1]
				: [tenantId, group.id, cursor, limit + 1],
		);
		const ids: string[] = [];
		for (const row of result.rows) {
			const id = row.subject_id;
			// A malformed row fails the call: skipping it would undercount the team.
			if (!validOpaqueId(id) || id.includes("\0"))
				throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team member has a malformed ID");
			ids.push(id);
		}
		const page = ids.slice(0, limit);
		const members = Object.freeze(
			page.map((id) => Object.freeze({ type: subjectType, id }) as ResourceRef),
		);
		return ids.length > limit
			? Object.freeze({ members, nextCursor: page.at(-1) as string, exhausted: false })
			: Object.freeze({ members, exhausted: true });
	}

	return Object.freeze({ teamsOf, teamExists, membersOf });
}

/**
 * Optional SQLite binding for a nested-team directory. The package root does not load this module.
 * SQLite has no roles; the deployment must keep a single writer authority before graph activation.
 * `teamIdsGloballyUnique` is not an IDs-never-reused declaration.
 */
export interface SqliteTeamTables {
	readonly teamTable: string;
	readonly memberTable: string;
	readonly teamIdColumn?: string;
	/** Membership column that stores the team id. Defaults to `team_id`, not the team table's id column. */
	readonly memberTeamIdColumn?: string;
	readonly tenantColumn?: string;
	/** Membership tenant column. Defaults to `tenantColumn`. */
	readonly memberTenantColumn?: string;
	readonly subjectIdColumn?: string;
	/** Individual subject type this directory answers. Defaults to `user`. */
	readonly subjectType?: string;
	readonly teamType?: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly incarnationColumn?: string;
}

export function createSqliteTeamLineageDirectory(tables: SqliteTeamTables) {
	if (tables.identityStability === "registry_incarnation" && !tables.incarnationColumn)
		throw new TypeError("registry_incarnation requires incarnationColumn");
	const teamType = tables.teamType ?? TEAM_SUBJECT_TYPE;
	const subjectType = tables.subjectType ?? "user";
	if (subjectType === teamType) throw new TypeError("subjectType must differ from teamType");
	const team = quoteIdentifier(tables.teamTable);
	const member = quoteIdentifier(tables.memberTable);
	const teamId = quoteIdentifier(tables.teamIdColumn ?? "id");
	const memberTeamId = quoteIdentifier(tables.memberTeamIdColumn ?? "team_id");
	const tenant = quoteIdentifier(tables.tenantColumn ?? "tenant_id");
	const memberTenant = quoteIdentifier(
		tables.memberTenantColumn ?? tables.tenantColumn ?? "tenant_id",
	);
	const subjectId = quoteIdentifier(tables.subjectIdColumn ?? "user_id");
	const incarnation = tables.incarnationColumn
		? quoteIdentifier(tables.incarnationColumn)
		: undefined;
	// The flat directory's exact comparisons: over a NOCASE column a plain `=` would match another
	// user, team or tenant.
	const teams = teamsQuery({
		teamTable: team,
		teamId,
		teamTenant: tenant,
		memberTable: member,
		memberTeamId,
		memberSubjectId: subjectId,
		memberTenant,
	});
	const endpoint = `SELECT ${canonicalText(`team.${teamId}`)} AS team_id${
		incarnation ? `, team.${incarnation} AS incarnation` : ""
	} FROM ${team} AS team WHERE ${canonicalParamEquals(`team.${tenant}`, "?1")} AND ${canonicalParamEquals(`team.${teamId}`, "?2")}`;
	return Object.freeze({
		async readDirectTeams(input: {
			readonly executor: ParameterizedSqliteExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<readonly TeamRef[]> {
			if (input.subject.type === teamType) return Object.freeze([]);
			if (input.subject.type !== subjectType)
				throw new HierarchyUnavailableError("lineage_invalid");
			const result = await input.executor.query<{ readonly team_id?: unknown }>(teams, [
				input.tenantId,
				input.subject.id,
				65,
			]);
			return nestedTeamRefsFromIds(
				result.rows.map((row) => row.team_id),
				teamType,
			);
		},
		async readEndpoint(input: {
			readonly executor: ParameterizedSqliteExecutor;
			readonly tenantId: string;
			readonly group: ResourceRef;
		}): Promise<
			| { present: false; incarnation?: never }
			| { present: true; incarnation: null }
			| { present: true; incarnation: string }
		> {
			if (input.group.type !== teamType) return { present: false as const };
			const result = await input.executor.query<{
				readonly team_id?: unknown;
				readonly incarnation?: unknown;
			}>(endpoint, [input.tenantId, input.group.id]);
			const row = result.rows.find((candidate) => candidate.team_id === input.group.id);
			if (!row) return { present: false as const };
			if (!incarnation) return { present: true as const, incarnation: null };
			return typeof row.incarnation === "string" && row.incarnation.length > 0
				? { present: true as const, incarnation: row.incarnation }
				: { present: false as const };
		},
	});
}
