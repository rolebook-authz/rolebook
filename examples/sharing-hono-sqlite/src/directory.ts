/**
 * Who is calling, and for which organization.
 *
 * The actor comes only from Better Auth's verified session, read from the database on every request
 * (the cookie cache is bypassed). The organization the client names in `x-organization-id` is a
 * selector, never authority: it is accepted only when Better Auth's `member` table has a row for that
 * organization and the session's user. Membership makes the user eligible to act in the
 * organization; it grants no access to any document. Nothing in the body or in any other header
 * (such as `x-rolebook-actor` or `x-rolebook-tenant`) is read.
 */
import type { Database } from "bun:sqlite";
import type { TenantContext } from "@rolebook/sharing";
import type { Auth } from "./auth.js";

export const ORGANIZATION_HEADER = "x-organization-id";
/** Better Auth's identifier alphabet, bounded, so a selector never reaches SQL as anything else. */
const ORGANIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type Admission =
	| { readonly status: "admitted"; readonly context: TenantContext }
	| { readonly status: "unauthenticated" }
	| { readonly status: "not_a_member" };

export interface Directory {
	/** True only when `member` has a row for the organization and the user, right now. */
	isMember(organizationId: string, userId: string): boolean;
	admit(headers: Headers): Promise<Admission>;
}

export function createDirectory(auth: Auth, database: Database): Directory {
	// Prepared on first use (bun:sqlite caches it), so the directory can exist before migrations.
	const isMember = (organizationId: string, userId: string) =>
		database
			.query<{ present: number }, [string, string]>(
				'SELECT 1 AS present FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
			)
			.get(organizationId, userId) !== null;
	return {
		isMember,
		async admit(headers) {
			const session = await auth.api.getSession({
				headers,
				query: { disableCookieCache: true },
			});
			const userId = session?.user.id;
			if (typeof userId !== "string" || userId.length === 0) return { status: "unauthenticated" };
			const organizationId = headers.get(ORGANIZATION_HEADER);
			if (organizationId === null || !ORGANIZATION_ID.test(organizationId))
				return { status: "not_a_member" };
			if (!isMember(organizationId, userId)) return { status: "not_a_member" };
			return {
				status: "admitted",
				context: { tenantId: organizationId, actor: { type: "user", id: userId } },
			};
		},
	};
}
