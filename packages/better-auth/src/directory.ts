import type {
	BetterAuthDirectoryReader,
	BetterAuthMemberRecord,
	BetterAuthUserRecord,
} from "@rolebook/sharing-better-auth";
import { quote, quotedTable, type ResolvedBetterAuthTables } from "./tables.js";

/** The one query method both SQL executors share. */
export interface QueryExecutor {
	query<TRow extends Record<string, unknown> = Record<string, unknown>>(
		sql: string,
		values?: readonly unknown[],
	): Promise<{ readonly rows: readonly TRow[] }>;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A Better Auth boolean: PostgreSQL `boolean`, SQLite integer `0`/`1`. */
function flag(value: unknown): boolean {
	return value === true || value === 1 || value === 1n;
}

/**
 * Reads Better Auth's own `member` and `user` rows through the Rolebook executor, never through
 * Better Auth's adapter. Every member lookup names both the organization and the user, so the
 * explicit tenant is the only tenant consulted; Better Auth's active organization is not read here.
 * A lookup that finds more than one row, or a row whose values are not exactly the requested IDs,
 * answers `undefined` (not a member), so a malformed directory fails closed.
 */
export function createBetterAuthSqlDirectory(
	executor: QueryExecutor,
	tables: ResolvedBetterAuthTables,
	dialect: "postgres" | "sqlite",
): BetterAuthDirectoryReader {
	const p = (index: number) => (dialect === "postgres" ? `$${index}` : "?");
	const cast = (column: string) =>
		dialect === "postgres" ? `${column}::text` : `CAST(${column} AS TEXT)`;
	const member = quotedTable(tables, tables.member);
	const user = quotedTable(tables, tables.user);
	const memberSql = `SELECT ${cast(quote(tables.memberId))} AS id, ${cast(quote(tables.memberOrganizationId))} AS organization_id, ${cast(quote(tables.memberUserId))} AS user_id, ${cast(quote(tables.memberRole))} AS role
FROM ${member} WHERE ${quote(tables.memberOrganizationId)} = ${p(1)} AND ${quote(tables.memberUserId)} = ${p(2)} LIMIT 2`;
	const userSql = `SELECT ${cast(quote(tables.userId))} AS id, ${quote(tables.userEmail)} AS email, ${quote(tables.userEmailVerified)} AS email_verified, ${quote(tables.userName)} AS name
FROM ${user} WHERE ${quote(tables.userId)} = ${p(1)} LIMIT 2`;
	return Object.freeze({
		async getOrganizationMember(input: {
			readonly organizationId: string;
			readonly userId: string;
		}): Promise<BetterAuthMemberRecord | undefined> {
			const { rows } = await executor.query(memberSql, [input.organizationId, input.userId]);
			if (rows.length !== 1) return undefined;
			const row = rows[0] as Record<string, unknown>;
			const id = text(row.id);
			const organizationId = text(row.organization_id);
			const userId = text(row.user_id);
			const role = text(row.role);
			if (
				id === undefined ||
				role === undefined ||
				organizationId !== input.organizationId ||
				userId !== input.userId
			)
				return undefined;
			return Object.freeze({ id, organizationId, userId, role });
		},
		async getUser(input: { readonly userId: string }): Promise<BetterAuthUserRecord | undefined> {
			const { rows } = await executor.query(userSql, [input.userId]);
			if (rows.length !== 1) return undefined;
			const row = rows[0] as Record<string, unknown>;
			const id = text(row.id);
			const email = text(row.email);
			if (id !== input.userId || email === undefined) return undefined;
			const name = text(row.name);
			return Object.freeze({
				id,
				email,
				emailVerified: flag(row.email_verified),
				...(name === undefined ? {} : { name }),
			});
		},
	});
}
