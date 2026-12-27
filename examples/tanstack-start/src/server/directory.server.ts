/**
 * Better Auth's own rows, read on the application's connection. Every membership lookup names the
 * organization and the user together, so an answer can never come from another tenant.
 */
import type { DatabaseSync } from "node:sqlite";
import type { BetterAuthDirectoryReader } from "@rolebook/sharing-better-auth";

const text = (value: unknown): string => {
	if (typeof value !== "string") throw new Error("Unexpected Better Auth row");
	return value;
};

export function createDirectory(database: DatabaseSync) {
	// Prepared on first use, so a directory can exist before the migrations have run.
	const read = (sql: string, ...values: string[]) => database.prepare(sql).all(...values);
	return {
		async getOrganizationMember({ organizationId, userId }) {
			const rows = read(
				'SELECT id, "organizationId", "userId", role FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
				organizationId,
				userId,
			);
			const row = rows.length === 1 ? rows[0] : undefined;
			return (
				row && {
					id: text(row.id),
					organizationId: text(row.organizationId),
					userId: text(row.userId),
					role: text(row.role),
				}
			);
		},
		async getUser({ userId }) {
			const row = read('SELECT id, email, "emailVerified" FROM "user" WHERE id = ?', userId)[0];
			// SQLite has no boolean: Better Auth stores 0 or 1, and only exactly 1 means verified.
			return (
				row && { id: text(row.id), email: text(row.email), emailVerified: row.emailVerified === 1 }
			);
		},
		/** The organizations the user belongs to now, oldest membership first. */
		organizationsOf(userId: string) {
			return read(
				'SELECT o.id, o.name FROM "member" m JOIN "organization" o ON o.id = m."organizationId" WHERE m."userId" = ? ORDER BY m."createdAt", o.name',
				userId,
			).map((row) => ({ id: text(row.id), name: text(row.name) }));
		},
		/** The members of one organization, by display name. Callers authorize first. */
		peopleIn(organizationId: string) {
			return read(
				'SELECT u.id, u.name FROM "member" m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY u.name',
				organizationId,
			).map((row) => ({ id: text(row.id), name: text(row.name) }));
		},
	} satisfies BetterAuthDirectoryReader & Record<string, unknown>;
}

export type Directory = ReturnType<typeof createDirectory>;
