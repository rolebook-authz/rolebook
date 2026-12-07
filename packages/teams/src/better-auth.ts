import type { ParameterizedSqlExecutor } from "@rolebook/sharing-postgres";
import type { TeamMemberDirectory, TeamRegistry } from "./index.js";
import {
	createPostgresTeamFences,
	createSqlTeamDirectory,
	type PostgresTeamFenceOptions,
	type PostgresTeamFences,
	type SqlTeamTables,
} from "./sql.js";

/**
 * Where Better Auth's organization plugin stores teams (enabled with `teams: { enabled: true }`).
 * Defaults are Better Auth's model and field names: `team(id, organizationId)` and
 * `teamMember(teamId, userId)`. Override them when the application renamed models or fields or
 * keeps Better Auth's tables in another schema.
 */
export interface BetterAuthTeamTableOptions {
	/** Optional PostgreSQL schema holding Better Auth's tables. */
	readonly schema?: string;
	readonly teamTable?: string;
	readonly teamMemberTable?: string;
	readonly fields?: {
		readonly teamId?: string;
		readonly teamOrganizationId?: string;
		readonly memberTeamId?: string;
		readonly memberUserId?: string;
	};
	/** Defaults to `"user"`, matching `@rolebook/sharing-better-auth`. */
	readonly subjectType?: string;
	/** Defaults to `"team"`. */
	readonly teamType?: string;
}

/** The SQL table description of Better Auth's team tables. */
export function betterAuthTeamTables(options: BetterAuthTeamTableOptions = {}): SqlTeamTables {
	const table = (name: string) => (options.schema === undefined ? [name] : [options.schema, name]);
	const fields = options.fields ?? {};
	return Object.freeze({
		team: Object.freeze({
			table: table(options.teamTable ?? "team"),
			idColumn: fields.teamId ?? "id",
			tenantColumn: fields.teamOrganizationId ?? "organizationId",
		}),
		member: Object.freeze({
			table: table(options.teamMemberTable ?? "teamMember"),
			teamIdColumn: fields.memberTeamId ?? "teamId",
			subjectIdColumn: fields.memberUserId ?? "userId",
		}),
		// `teamMember` has no organization column, but Better Auth keys `team` by its primary key `id`
		// alone (text, or uuid or integer by `advanced.database.generateId`), and `teamMember.teamId`
		// references it: a team ID names one team across every organization.
		teamIdsGloballyUnique: true,
		...(options.subjectType === undefined ? {} : { subjectType: options.subjectType }),
		...(options.teamType === undefined ? {} : { teamType: options.teamType }),
	});
}

/**
 * A team directory over Better Auth's `team` and `teamMember` tables. Every lookup filters by the
 * explicit organization ID (the sharing tenant) and user ID; Better Auth's active organization and
 * active team are never consulted. It is also a `TeamMemberDirectory`: `team` carries the
 * organization and `teamMember.teamId` references the team's globally unique ID, so one team's
 * direct members are an exact, organization-scoped page ordered by user ID.
 */
export function createBetterAuthTeamDirectory(
	options: { readonly executor: ParameterizedSqlExecutor } & BetterAuthTeamTableOptions,
): TeamRegistry & TeamMemberDirectory {
	return createSqlTeamDirectory({
		executor: options.executor,
		tables: betterAuthTeamTables(options),
	});
}

/** `createPostgresTeamFences()` over Better Auth's team tables. */
export function createBetterAuthTeamFences(
	options: Omit<PostgresTeamFenceOptions, "tables"> & BetterAuthTeamTableOptions,
): PostgresTeamFences {
	return createPostgresTeamFences({ ...options, tables: betterAuthTeamTables(options) });
}
