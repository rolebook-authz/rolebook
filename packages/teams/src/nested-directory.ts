import { HierarchyUnavailableError } from "@rolebook/sharing";
import { TEAM_SUBJECT_TYPE, TeamDirectoryError, type TeamRef, teamRefsFromIds } from "./index.js";

/**
 * Nested directory output. `teamRefsFromIds` stays the flat directory's error.
 * More than 64 distinct teams is `principal_cap`. A malformed registry id is
 * `registry_unavailable`. A driver failure is not one of those codes and propagates
 * unchanged, so it is never labeled `graph_corrupt`.
 */
export function nestedTeamRefsFromIds(
	ids: readonly unknown[],
	teamType: string = TEAM_SUBJECT_TYPE,
): readonly TeamRef[] {
	try {
		return teamRefsFromIds(ids, teamType);
	} catch (error) {
		if (!(error instanceof TeamDirectoryError)) throw error;
		if (error.code === "TOO_MANY_TEAMS")
			throw new HierarchyUnavailableError("principal_cap", { cause: error });
		if (error.code === "TEAM_RECORD_INVALID")
			throw new HierarchyUnavailableError("registry_unavailable", { cause: error });
		throw error;
	}
}
