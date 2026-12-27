/**
 * Who is calling, and for which organization. Every read and write of the app goes through here.
 *
 * - The actor is the user of Better Auth's stored session, with the cookie cache bypassed, so a
 *   revoked session stops working at once.
 * - The tenant is that session's active organization, accepted only while Better Auth's `member`
 *   table has a row for exactly that organization and user.
 * - Nothing else is read: no route parameter, body, `sendContext` or custom header can name either.
 *   The scope a view expects can only turn an admitted request into a refused one.
 */
import type { TenantContext } from "@rolebook/sharing";
import {
	type ExpectedScope,
	EXPECTED_ACTOR_HEADER,
	EXPECTED_TENANT_HEADER,
} from "../shared/scope.ts";
import type { Auth } from "./auth.server.ts";
import type { Directory } from "./directory.server.ts";

export type Refusal = "unauthenticated" | "no_organization" | "stale_scope";

export type Admission =
	| { readonly admitted: true; readonly tenant: TenantContext }
	| { readonly admitted: false; readonly reason: Refusal };

/** The stored session, or undefined. Never the cached copy in the session cookie. */
export async function readSession(auth: Auth, headers: Headers) {
	const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
	return session ?? undefined;
}

/** An absent header matches. A present one must name exactly what the session says. */
export function matchesExpected(headers: Headers, name: string, actual: string): boolean {
	const expected = headers.get(name);
	return expected === null || expected === actual;
}

export async function admit(
	{ auth, directory }: { readonly auth: Auth; readonly directory: Directory },
	headers: Headers,
): Promise<Admission> {
	const session = await readSession(auth, headers);
	if (session === undefined) return { admitted: false, reason: "unauthenticated" };
	const userId = session.user.id;
	const organizationId = session.session.activeOrganizationId;
	if (typeof organizationId !== "string" || organizationId === "")
		return { admitted: false, reason: "no_organization" };
	if ((await directory.getOrganizationMember({ organizationId, userId })) === undefined)
		return { admitted: false, reason: "no_organization" };
	if (
		!matchesExpected(headers, EXPECTED_ACTOR_HEADER, userId) ||
		!matchesExpected(headers, EXPECTED_TENANT_HEADER, organizationId)
	)
		return { admitted: false, reason: "stale_scope" };
	return {
		admitted: true,
		tenant: { tenantId: organizationId, actor: { type: "user", id: userId } },
	};
}

/**
 * Admission for a read whose data names the scope of its view. That scope is required: leaving it
 * out is refused like a wrong one.
 */
export async function admitExpected(
	runtime: { readonly auth: Auth; readonly directory: Directory },
	headers: Headers,
	expected: ExpectedScope,
): Promise<Admission> {
	const admission = await admit(runtime, headers);
	if (!admission.admitted) return admission;
	const { actor, tenantId } = admission.tenant;
	return expected.actor === actor.id && expected.tenant === tenantId
		? admission
		: { admitted: false, reason: "stale_scope" };
}
