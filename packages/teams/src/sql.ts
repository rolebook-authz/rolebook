import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError, sameRef, validOpaqueId } from "@rolebook/sharing";
import type {
	ParameterizedSqlExecutor,
	PostgresAuthorizationFactFence,
	PostgresEligibilityFence,
	QualifiedIdentifier,
} from "@rolebook/sharing-postgres";
import { quoteIdentifier } from "@rolebook/sharing-postgres";
import { foundExactly } from "./exact-row.js";
import {
	encodeTeamSet,
	MAX_TEAMS_PER_SUBJECT,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	TEAM_SUBJECT_TYPE,
	TeamDirectoryError,
	type TeamMemberDirectory,
	type TeamMembersPage,
	type TeamRef,
	type TeamRegistry,
	teamRefsFromIds,
} from "./index.js";
import { nestedTeamRefsFromIds } from "./nested-directory.js";

/** Where teams and team memberships live. Every name is a validated, quoted SQL identifier. */
export interface SqlTeamTables {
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
	 * Declares that the team ID column alone is unique across every tenant (for example, it is the
	 * team table's primary key), so a membership row's team ID names exactly one team. Without
	 * `member.tenantColumn` this must be `true`, or the directory and fences refuse to build.
	 */
	readonly teamIdsGloballyUnique?: boolean;
	/** The individual subject type whose ID `subjectIdColumn` holds. Defaults to `"user"`. */
	readonly subjectType?: string;
	/** Defaults to `"team"`. */
	readonly teamType?: string;
}

/** Application-owned `team` and `team_member` tables, as in the package README. */
export const DEFAULT_SQL_TEAM_TABLES: SqlTeamTables = Object.freeze({
	team: Object.freeze({ table: "team", idColumn: "id", tenantColumn: "tenant_id" }),
	member: Object.freeze({
		table: "team_member",
		teamIdColumn: "team_id",
		subjectIdColumn: "user_id",
		tenantColumn: "tenant_id",
	}),
});

interface CompiledTables {
	readonly teamTable: string;
	readonly teamId: string;
	readonly teamTenant: string;
	readonly memberTable: string;
	readonly memberTeamId: string;
	readonly memberSubjectId: string;
	readonly memberTenant: string | undefined;
	readonly subjectType: string;
	readonly teamType: string;
}

/** Validate and quote every identifier once, before any SQL runs. */
function compileTables(tables: SqlTeamTables): CompiledTables {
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
	return Object.freeze({
		teamTable: quoteIdentifier(team.table),
		teamId: quoteIdentifier([team.idColumn]),
		teamTenant: quoteIdentifier([team.tenantColumn]),
		memberTable: quoteIdentifier(member.table),
		memberTeamId: quoteIdentifier([member.teamIdColumn]),
		memberSubjectId: quoteIdentifier([member.subjectIdColumn]),
		memberTenant:
			member.tenantColumn === undefined ? undefined : quoteIdentifier([member.tenantColumn]),
		subjectType,
		teamType,
	});
}

/**
 * The team row's ID as the database's canonical text: what `teamsOf()` reports, and so the only
 * spelling a membership, fact, or invitation may name. In a uuid or integer column `6F1C…` or `007`
 * is another spelling of the same team; in a citext column or under a case-insensitive collation
 * `ENG` and `eng` are two teams that `=` treats as one. A grant stored under a spelling `teamsOf()`
 * does not report would never match it, so a deny granted to the team would never apply.
 */
function teamIdText(compiled: CompiledTables): string {
	return `team.${compiled.teamId}::text`;
}

/** A column's exact text: `::text` keeps the column's collation, the binary `"C"` one replaces it. */
function exactText(column: string): string {
	return `(${column}::text) COLLATE "C"`;
}

/**
 * The rows whose user or tenant `column` is `param`. The plain `=` keeps the column's index usable,
 * but it follows the column's type and collation: over `citext` or a case-insensitive collation it
 * also matches `BOB` for `bob`, another user or tenant, so the second comparison is of exact text.
 *
 * The plain `=` comes first, so PostgreSQL gives the parameter the column's own type (a uuid column
 * has no `text = uuid`). For a uuid or integer column the second comparison is therefore between two
 * canonical texts: `6F1C…` still matches `6f1c…`, and `007` matches `7`. Those name the same
 * identity, not another one. Team IDs are stricter: see `teamIdText` and `teamIdEquals`.
 */
function exactParamEquals(column: string, param: string): string {
	return `${column} = ${param} AND ${exactText(column)} = ${param}::text`;
}

/**
 * The team row whose canonical ID text is `param` exactly. `::text` keeps a text column's index
 * usable but also its collation, which may be case-insensitive, so the second comparison is exact.
 */
function teamIdEquals(compiled: CompiledTables, param: string): string {
	return `${teamIdText(compiled)} = ${param} AND ${exactText(`team.${compiled.teamId}`)} = ${param}`;
}

/**
 * The join from a membership row to exactly its team, in exactly the explicit tenant `$1`. Each
 * plain `=` between columns keeps their indexes usable; the exact one beside it keeps `ENG` and
 * `eng` apart, which matters most when `teamIdsGloballyUnique` leaves only the team ID to join on.
 */
function membershipJoin(compiled: CompiledTables): string {
	const { teamTable, teamId, teamTenant, memberTable, memberTeamId, memberTenant } = compiled;
	const team = `team.${teamTenant}`;
	const member = `membership.${memberTenant}`;
	const id = `team.${teamId}`;
	const memberId = `membership.${memberTeamId}`;
	return `${memberTable} AS membership JOIN ${teamTable} AS team ON ${id} = ${memberId} AND ${exactText(id)} = ${exactText(memberId)}${
		memberTenant === undefined
			? ""
			: ` AND ${member} = ${team} AND ${exactText(member)} = ${exactText(team)}`
	} WHERE ${exactParamEquals(team, "$1")}`;
}

/**
 * The subject's teams in the explicit tenant `$1`; `$2` is the subject ID, `$3` the row limit.
 * `DISTINCT` compares exact text: under a case-insensitive collation it would keep one of `ENG` and
 * `eng`, and could drop the team that carries a deny.
 */
function teamsQuery(compiled: CompiledTables): string {
	return `SELECT DISTINCT ${exactText(`team.${compiled.teamId}`)} AS team_id FROM ${membershipJoin(compiled)} AND ${exactParamEquals(`membership.${compiled.memberSubjectId}`, "$2")} ORDER BY team_id LIMIT $3`;
}

/** Run `teamsQuery` and validate the answer exactly as `teamsOf()` does. */
async function readTeams(
	executor: ParameterizedSqlExecutor,
	query: string,
	tenantId: string,
	subjectId: string,
	teamType: string,
): Promise<readonly TeamRef[]> {
	const result = await executor.query<{ readonly team_id?: unknown }>(query, [
		tenantId,
		subjectId,
		// One row past the bound, so an oversized membership fails closed instead of truncating.
		MAX_TEAMS_PER_SUBJECT + 1,
	]);
	return teamRefsFromIds(
		result.rows.map((row) => row.team_id),
		teamType,
	);
}

/** Whether `encoded` is exactly what `encodeTeamSet()` writes for a bounded set of valid IDs. */
function canonicalTeamSet(encoded: unknown): encoded is string {
	if (typeof encoded !== "string") return false;
	let ids: unknown;
	try {
		ids = JSON.parse(encoded);
	} catch {
		return false;
	}
	return (
		Array.isArray(ids) &&
		ids.length <= MAX_TEAMS_PER_SUBJECT &&
		ids.every((id) => validOpaqueId(id)) &&
		encodeTeamSet(ids) === encoded
	);
}

export interface SqlTeamDirectoryOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly tables?: SqlTeamTables;
}

/** The largest `limit` `membersOf()` accepts. */
const MAX_MEMBERS_PAGE_LIMIT = 100;

// Match sharing-postgres across server encodings. Each UTF-8 lead byte starts a code point,
// and four-byte sequences contribute a second UTF-16 unit. E strings always process escapes.
function utf16UnitCountSql(bytes: string): string {
	const hexPairs = `regexp_replace(encode(${bytes}, 'hex') COLLATE "C", '(..)', E'\\\\1,', 'g')`;
	const pairsMatching = (pattern: string) =>
		`(length(${hexPairs}) - length(regexp_replace(${hexPairs}, '${pattern}', '', 'g'))) / 3`;
	return `(octet_length(${bytes}) - ${pairsMatching("[89ab].,")} + ${pairsMatching("f[0-7],")})`;
}

/**
 * One page of a team's direct members in the explicit tenant `$1`: `$2` is the team ID, compared
 * as the team row's canonical text under the binary `"C"` collation so no other spelling matches,
 * `$3` the row limit, and `$4`, when `afterCursor`, the exclusive lower bound. Subject IDs are
 * read as text, deduplicated, and ordered under `"C"`: exact strings in byte order.
 */
function membersQuery(compiled: CompiledTables, afterCursor: boolean): string {
	const subjectId = exactText(`membership.${compiled.memberSubjectId}`);
	const cursorFilter = afterCursor ? "WHERE member_id > $4" : "";
	const units = utf16UnitCountSql("convert_to(member_id, 'UTF8')");
	// PostgreSQL text cannot contain NUL. Surface one NULL sentinel for any malformed ID,
	// including rows outside this page. Only ambiguous byte lengths need the exact count.
	return `WITH members AS (
		SELECT DISTINCT ${subjectId} AS member_id FROM ${membershipJoin(compiled)}
		AND ${exactText(`team.${compiled.teamId}`)} = $2
	)
	SELECT NULL::text AS subject_id WHERE EXISTS (
		SELECT 1 FROM members
		WHERE member_id IS NULL OR octet_length(member_id) NOT BETWEEN 1 AND 512
		OR (octet_length(member_id) > 128 AND ${units} > 128)
	)
	UNION ALL (
		SELECT member_id AS subject_id FROM members ${cursorFilter} ORDER BY member_id LIMIT $3
	) ORDER BY subject_id`;
}

/**
 * A team directory over application-owned team and team-membership tables, read through the same
 * parameterized executor seam `@rolebook/sharing-postgres` uses. Every lookup names the explicit
 * tenant and subject; nothing is inferred from a session. It is also a `TeamMemberDirectory`:
 * `membersOf()` pages one team's direct members with the same tenant rules.
 */
export function createSqlTeamDirectory(
	options: SqlTeamDirectoryOptions,
): TeamRegistry & TeamMemberDirectory {
	const { executor } = options;
	const compiled = compileTables(options.tables ?? DEFAULT_SQL_TEAM_TABLES);
	const { teamTable, teamTenant, subjectType, teamType } = compiled;
	const idText = teamIdText(compiled);
	const teams = teamsQuery(compiled);
	const existsQuery = `SELECT ${idText} AS team_id FROM ${teamTable} AS team WHERE ${exactParamEquals(`team.${teamTenant}`, "$1")} AND ${teamIdEquals(compiled, "$2")}`;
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
		return readTeams(executor, teams, tenantId, subject.id, teamType);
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
		const result = await executor.query<{ readonly subject_id?: unknown }>(
			cursor === undefined ? firstMembersPage : nextMembersPage,
			cursor === undefined
				? [tenantId, group.id, limit + 1]
				: [tenantId, group.id, limit + 1, cursor],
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

export interface PostgresTeamFenceOptions {
	readonly tables?: SqlTeamTables;
	/** The fence for every non-team subject, normally `createPostgresMembershipEligibilityFence()`. */
	readonly eligibility: PostgresEligibilityFence;
	/**
	 * The fence for every non-team fact, such as mapped workspace roles. Absent rejects them, and
	 * the first rejection is reported through `warn` so the misconfiguration is visible.
	 */
	readonly authorizationFacts?: PostgresAuthorizationFactFence;
	/**
	 * Receives the one-time operator warning when a mutation carries non-team facts and no
	 * `authorizationFacts` fence is configured. Defaults to `console.warn`.
	 */
	readonly warn?: (message: string) => void;
	/** Defaults to `TEAM_MEMBERSHIP_AUTHORIZATION_FACT`. */
	readonly factType?: string;
	/** Defaults to `TEAM_SET_AUTHORIZATION_FACT`. Must differ from `factType`. */
	readonly teamSetFactType?: string;
}

export interface PostgresTeamFences {
	/** Pass as `lockEligibleSubjects` to `createPostgresSharingAdapter()`. */
	readonly lockEligibleSubjects: PostgresEligibilityFence;
	/** Pass as `revalidateAuthorizationFacts` to `createPostgresSharingAdapter()`. */
	readonly revalidateAuthorizationFacts: PostgresAuthorizationFactFence;
}

/**
 * Transaction-local fences for teams, composed with the application's existing ones. Rows are
 * locked `FOR SHARE`, not `FOR KEY SHARE`: Better Auth keys its membership tables by a surrogate
 * id, so a weaker lock would let a concurrent UPDATE move a membership row to another user.
 *
 * `lockEligibleSubjects` verifies that a team subject belongs to the tenant under exactly the ID
 * `teamsOf()` reports, locking the team row `FOR SHARE` so a concurrent team deletion either
 * commits first (the grant fails) or waits for the grant to commit; every other subject goes to
 * the supplied eligibility fence.
 * It refuses every team listed in `ownerCandidates`, so a team cannot be initialized as or
 * transferred ownership even when the adapter's `groupSubjectTypes` does not name the team type.
 *
 * `revalidateAuthorizationFacts` rechecks every team-membership fact the mutation was authorized
 * with, locking the membership and team rows `FOR SHARE`, so a concurrent removal from the
 * team serializes with a mutation that team membership authorized. It then reads each team-set
 * fact's subject's teams again with the directory's query and returns `"conflict"` when the set
 * differs, so the mutation restarts and is authorized against the teams joined since preflight. The
 * mutation's transaction is SERIALIZABLE: a join committed before its snapshot is read here, and one
 * committed later is validly ordered after the mutation. A subject whose membership facts arrive
 * without its team-set fact is refused as stale or forged. Other facts go to the supplied fact
 * fence, and are rejected when there is none.
 */
export function createPostgresTeamFences(options: PostgresTeamFenceOptions): PostgresTeamFences {
	const compiled = compileTables(options.tables ?? DEFAULT_SQL_TEAM_TABLES);
	const { teamTable, teamTenant, memberSubjectId, subjectType, teamType } = compiled;
	const factType = options.factType ?? TEAM_MEMBERSHIP_AUTHORIZATION_FACT;
	const teamSetFactType = options.teamSetFactType ?? TEAM_SET_AUTHORIZATION_FACT;
	if (teamSetFactType === factType)
		throw new TypeError("teamSetFactType must differ from factType");
	const { eligibility, authorizationFacts } = options;
	const warn = options.warn ?? ((message: string) => console.warn(message));
	let warned = false;
	const warnOnce = (message: string) => {
		if (warned) return;
		warned = true;
		warn(message);
	};
	const idText = teamIdText(compiled);
	const teams = teamsQuery(compiled);
	const teamQuery = `SELECT ${idText} AS team_id FROM ${teamTable} AS team WHERE ${exactParamEquals(`team.${teamTenant}`, "$1")} AND ${teamIdEquals(compiled, "$2")} FOR SHARE`;
	const membershipQuery = `SELECT ${idText} AS team_id FROM ${membershipJoin(compiled)} AND ${teamIdEquals(compiled, "$2")} AND ${exactParamEquals(`membership.${memberSubjectId}`, "$3")} FOR SHARE`;

	const lockEligibleSubjects: PostgresEligibilityFence = async (input) => {
		// A team never owns, whatever the adapter's groupSubjectTypes says: refuse any team offered
		// as an owner (initialization, ownership transfer, a move's retained owner) before any read.
		if (input.ownerCandidates?.some((candidate) => candidate.type === teamType)) return false;
		const others = input.subjects.filter((subject) => subject.type !== teamType);
		for (const subject of input.subjects) {
			if (subject.type !== teamType) continue;
			const result = await input.executor.query<{ readonly team_id?: unknown }>(teamQuery, [
				input.tenantId,
				subject.id,
			]);
			if (!foundExactly(result.rows, subject.id)) return false;
		}
		return others.length === 0 || (await eligibility({ ...input, subjects: others }));
	};

	const revalidateAuthorizationFacts: PostgresAuthorizationFactFence = async (input) => {
		const others = input.facts.filter(
			(fact) => fact.type !== factType && fact.type !== teamSetFactType,
		);
		const teamSets = input.facts.filter((fact) => fact.type === teamSetFactType);
		for (const fact of input.facts) {
			if (fact.type !== factType) continue;
			const { teamType: factTeamType, teamId: factTeamId } = fact.values;
			if (
				fact.tenantId !== input.tenantId ||
				fact.subject.type !== subjectType ||
				factTeamType !== teamType ||
				typeof factTeamId !== "string" ||
				// The sharing module decides which group facts travel by fact.group, so a team fact
				// must be tagged with exactly the team its values name.
				fact.group === undefined ||
				fact.group.type !== teamType ||
				fact.group.id !== factTeamId ||
				// Without the subject's team set, a team it joined after preflight would go unchecked.
				!teamSets.some((teamSet) => sameRef(teamSet.subject, fact.subject))
			)
				return false;
			const result = await input.executor.query<{ readonly team_id?: unknown }>(membershipQuery, [
				input.tenantId,
				factTeamId,
				fact.subject.id,
			]);
			// Better Auth's teamMember has no unique (teamId, userId) constraint. A duplicated pair is
			// still one membership, as the directory's SELECT DISTINCT reads it; every duplicate is
			// locked, so the membership holds until all of them are gone.
			if (!foundExactly(result.rows, factTeamId)) return false;
		}
		let changed = false;
		for (const fact of teamSets) {
			const { teamType: factTeamType, teamIds } = fact.values;
			if (
				fact.tenantId !== input.tenantId ||
				fact.subject.type !== subjectType ||
				fact.group !== undefined ||
				factTeamType !== teamType ||
				!canonicalTeamSet(teamIds)
			)
				return false;
			const current = await readTeams(
				input.executor,
				teams,
				input.tenantId,
				fact.subject.id,
				teamType,
			);
			if (encodeTeamSet(current.map((team) => team.id)) !== teamIds) changed = true;
		}
		if (others.length > 0) {
			if (!authorizationFacts) {
				// The adapter's own missing-fence warning never fires while this fence is present, so
				// say here what is missing; the mutation still fails closed.
				const types = [...new Set(others.map((fact) => fact.type))].join(", ");
				warnOnce(
					`PostgreSQL team fences: a mutation carried authorization facts (${types}) that are not team facts, but createPostgresTeamFences() was built without authorizationFacts, so it was rejected as identity_ineligible. Pass the application's fact fence as authorizationFacts to cover these types.`,
				);
				return false;
			}
			const delegated = await authorizationFacts({ ...input, facts: others });
			if (delegated !== true) return delegated === "conflict" ? "conflict" : false;
		}
		// Every fact is well formed and every membership still holds; a changed set only restarts.
		return changed ? "conflict" : true;
	};

	return Object.freeze({ lockEligibleSubjects, revalidateAuthorizationFacts });
}

/**
 * Transactional directory for a nested-team profile. `teamIdsGloballyUnique` does not imply
 * `ids_never_reused`; pass that stability only as an explicit trusted declaration.
 *
 * `lockMembership` locks the membership table in SHARE mode, so every concurrent insert, update and
 * delete commits before it or waits for this transaction. The adapter calls it before the
 * transaction's first query: PostgreSQL fixes a SERIALIZABLE snapshot there, so a lock taken later
 * waits for a team change without making it visible. `lock: "share"` is the rank-E fence: it takes
 * the same lock again, which is free once held, and then FOR SHARE on the endpoint rows.
 * `lock: "none"` is the read-only snapshot.
 */
export function createPostgresTeamLineageDirectory(
	tables: SqlTeamTables,
	options: {
		readonly identityStability: "registry_incarnation" | "ids_never_reused";
		/** Required when `identityStability` is `registry_incarnation`. */
		readonly incarnationColumn?: string;
	},
) {
	const compiled = compileTables(tables);
	if (options.identityStability === "registry_incarnation" && !options.incarnationColumn)
		throw new TypeError("registry_incarnation requires incarnationColumn");
	if (options.identityStability === "ids_never_reused" && options.incarnationColumn)
		throw new TypeError("ids_never_reused does not store an incarnation column");
	const incarnation = options.incarnationColumn
		? quoteIdentifier([options.incarnationColumn])
		: undefined;
	const share = (lock: "share" | "none" | undefined) => (lock === "share" ? " FOR SHARE" : "");
	const lockTable = `LOCK TABLE ${compiled.memberTable} IN SHARE MODE`;
	const teams = teamsQuery(compiled);
	return Object.freeze({
		/** A utility statement: it takes no snapshot, so the first read after it sees what it waited for. */
		async lockMembership(input: { readonly executor: ParameterizedSqlExecutor }): Promise<void> {
			await input.executor.query(lockTable);
		},
		async readDirectTeams(input: {
			readonly executor: ParameterizedSqlExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
			readonly lock?: "share" | "none";
		}) {
			if (input.subject.type === compiled.teamType) return Object.freeze([]);
			if (input.subject.type !== compiled.subjectType)
				throw new HierarchyUnavailableError("lineage_invalid");
			// SHARE conflicts with INSERT/UPDATE/DELETE, including a first membership row.
			// The read is DISTINCT, and PostgreSQL rejects FOR SHARE on DISTINCT, so the table
			// lock is the membership exclusion. The endpoint read below has no DISTINCT and can
			// take FOR SHARE of the team row. The adapter already holds this lock, from
			// `lockMembership`; it only keeps later writers out here.
			if (input.lock === "share") await input.executor.query(lockTable);
			const result = await input.executor.query<{ readonly team_id?: unknown }>(teams, [
				input.tenantId,
				input.subject.id,
				65,
			]);
			return nestedTeamRefsFromIds(
				result.rows.map((row) => row.team_id),
				compiled.teamType,
			);
		},
		async readEndpoint(input: {
			readonly executor: ParameterizedSqlExecutor;
			readonly tenantId: string;
			readonly group: ResourceRef;
			readonly lock?: "share" | "none";
		}) {
			if (input.group.type !== compiled.teamType) return { present: false as const };
			const columns = incarnation
				? `${teamIdText(compiled)} AS team_id, team.${incarnation}::text AS incarnation`
				: `${teamIdText(compiled)} AS team_id`;
			const result = await input.executor.query<{
				readonly team_id?: unknown;
				readonly incarnation?: unknown;
			}>(
				`SELECT ${columns} FROM ${compiled.teamTable} AS team WHERE ${exactParamEquals(`team.${compiled.teamTenant}`, "$1")} AND ${teamIdEquals(compiled, "$2")}${share(input.lock)}`,
				[input.tenantId, input.group.id],
			);
			if (!foundExactly(result.rows, input.group.id)) return { present: false as const };
			if (!incarnation) return { present: true as const, incarnation: null };
			const value = result.rows.find((row) => row.team_id === input.group.id)?.incarnation;
			return typeof value === "string" && value.length > 0
				? { present: true as const, incarnation: value }
				: { present: false as const };
		},
	});
}
