/**
 * DEMO ONLY, NOT FOR PRODUCTION. This file stands in for sign-in: everyone who can reach the server is
 * Maya. In your app, verify the session here, then load the person's assignments from your database
 * with a query scoped to the session's tenant.
 */
import "server-only";
import type { RoleAssignment } from "@rolebook/core";
import type { Role } from "./policy.ts";

export interface Session {
	readonly tenantId: string;
	readonly subject: { readonly type: "user"; readonly id: string };
	readonly assignments: readonly RoleAssignment<Role>[];
}

const maya = { type: "user", id: "maya" } as const;

/** Makes Maya a viewer of one document. */
export function viewerOf(documentId: string): RoleAssignment<Role> {
	return {
		subject: maya,
		role: "viewer",
		scope: { resource: { type: "document", id: documentId }, appliesTo: "self" },
	};
}

/**
 * The person, the tenant and the roles come from this file and the server's environment, never from
 * the request. Without `ROLEBOOK_LOCAL_DEMO=1`, which only `bun run dev` and `bun run start` set,
 * there is no session, so a copy that is deployed by mistake answers 404 for every document.
 */
export function currentSession(
	env: Readonly<Record<string, string | undefined>> = process.env,
): Session | undefined {
	if (env.ROLEBOOK_LOCAL_DEMO !== "1") return undefined;
	return {
		tenantId: "studio",
		subject: maya,
		// Any value takes the role away, so a typo cannot leave it in place.
		assignments: env.ROLEBOOK_DEMO_REVOKED ? [] : [viewerOf("atlas")],
	};
}
