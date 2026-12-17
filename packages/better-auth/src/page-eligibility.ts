import type { QueryExecutor } from "./directory.js";
import { quote, quotedTable, type ResolvedBetterAuthTables } from "./tables.js";

/** What a strict listing page reads from the adapter's eligibility authority. */
export interface PageEligibilityEvidence {
	readonly eligible: boolean;
	readonly expiryDependencies: readonly string[];
}

export type PageEligibilityReader = (input: {
	readonly executor: QueryExecutor;
	readonly tenantId: string;
	readonly subjects: readonly { readonly type: string; readonly id: string }[];
	readonly evaluatedAt: string;
}) => Promise<PageEligibilityEvidence>;

/**
 * The read-only equivalent, for strict listing pages, of the PostgreSQL team admission fence the
 * kit gives its adapters with teams enabled (`createBetterAuthTeamFences().lockEligibleSubjects`
 * over `createPostgresMembershipEligibilityFence`). That fence carries no read-only equivalent of
 * its own, and `FOR SHARE` cannot run in a page's READ ONLY transaction, so this reads the same
 * rows with the same predicates, unlocked, through the page transaction:
 *
 * - a `user` subject is eligible only when exactly one Better Auth `member` row names exactly that
 *   organization and user (both read back as text and compared exactly);
 * - a `team` subject is eligible only when exactly one Better Auth `team` row of that organization
 *   has exactly that ID;
 * - any other subject type is ineligible.
 *
 * Row existence depends on no time, so the evidence has no expiry dependency.
 */
export function createPostgresTeamPageEligibility(
	tables: ResolvedBetterAuthTables,
	teamTable: string,
): PageEligibilityReader {
	const member = quotedTable(tables, tables.member);
	const team = quotedTable(tables, teamTable);
	const organization = quote(tables.memberOrganizationId);
	const user = quote(tables.memberUserId);
	const memberSql = `SELECT ${organization}::text AS tenant_id, ${user}::text AS subject_id FROM ${member}
WHERE ${organization} = $1 AND ${user} = $2`;
	// Better Auth's team model: `team(id, organizationId)`, the same columns the team fence reads.
	const teamSql = `SELECT ${quote("id")}::text AS team_id FROM ${team}
WHERE ${quote("organizationId")} = $1 AND ${quote("id")}::text = $2`;
	return async (input) => {
		for (const subject of input.subjects) {
			if (subject.type === "user") {
				const { rows } = await input.executor.query(memberSql, [input.tenantId, subject.id]);
				const row = rows.length === 1 ? (rows[0] as Record<string, unknown>) : undefined;
				if (row?.tenant_id !== input.tenantId || row.subject_id !== subject.id)
					return { eligible: false, expiryDependencies: [] };
			} else if (subject.type === "team") {
				const { rows } = await input.executor.query(teamSql, [input.tenantId, subject.id]);
				const row = rows.length === 1 ? (rows[0] as Record<string, unknown>) : undefined;
				if (row?.team_id !== subject.id) return { eligible: false, expiryDependencies: [] };
			} else return { eligible: false, expiryDependencies: [] };
		}
		return { eligible: true, expiryDependencies: [] };
	};
}

/**
 * Read-only equivalent of the Better Auth `member` eligibility fence for strict listing pages
 * (PostgreSQL and SQLite, without teams): each `user` subject is eligible only when exactly one
 * `member` row names that exact organization and user.
 */
export function createMemberPageEligibility(
	tables: ResolvedBetterAuthTables,
	dialect: "postgres" | "sqlite",
): PageEligibilityReader {
	const member = quotedTable(tables, tables.member);
	const organization = quote(tables.memberOrganizationId);
	const user = quote(tables.memberUserId);
	const memberSql =
		dialect === "postgres"
			? `SELECT ${organization}::text AS tenant_id, ${user}::text AS subject_id FROM ${member}
WHERE ${organization} = $1 AND ${user} = $2`
			: `SELECT CAST(${organization} AS TEXT) AS tenant_id, CAST(${user} AS TEXT) AS subject_id FROM ${member}
WHERE ${organization} = ? AND ${user} = ?`;
	return async (input) => {
		for (const subject of input.subjects) {
			if (subject.type !== "user") return { eligible: false, expiryDependencies: [] };
			const { rows } = await input.executor.query(memberSql, [input.tenantId, subject.id]);
			const row = rows.length === 1 ? (rows[0] as Record<string, unknown>) : undefined;
			if (row?.tenant_id !== input.tenantId || row.subject_id !== subject.id)
				return { eligible: false, expiryDependencies: [] };
		}
		return { eligible: true, expiryDependencies: [] };
	};
}

/** The read verifier a bound page reads through (structural: no membership module loads here). */
export interface BoundPageVerifier {
	verify(input: {
		readonly purpose: "read";
		readonly executor: QueryExecutor;
		readonly tenantId: string;
		readonly subjects: readonly { readonly type: string; readonly id: string }[];
	}): Promise<{ readonly verified: boolean }>;
}

/**
 * A bound kit's strict-page eligibility: the binding read verifier, through the page's own
 * executor only. No pool fallback, row locking clause, DDL, writability probe or enrollment. Any
 * subject other than a `user` is ineligible before a read; bindings depend on no time, so the
 * evidence has no expiry dependency.
 */
export function createBoundPageEligibility(verifier: BoundPageVerifier): PageEligibilityReader {
	return async (input) => {
		if (typeof input.executor?.query !== "function")
			throw new TypeError("a page transaction executor is required");
		if (input.subjects.some((subject) => subject.type !== "user"))
			return { eligible: false, expiryDependencies: [] };
		const answer = await verifier.verify({
			purpose: "read",
			executor: input.executor,
			tenantId: input.tenantId,
			subjects: input.subjects.map((subject) => ({ type: "user", id: subject.id })),
		});
		return { eligible: answer.verified === true, expiryDependencies: [] };
	};
}
