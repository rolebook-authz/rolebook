import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders, setResponseHeader } from "@tanstack/react-start/server";
import { admit, matchesExpected, readSession } from "../server/admission.server.ts";
import { POLICY_VERSION } from "../server/policy.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";
import type { Viewer } from "../shared/answers.ts";
import { EXPECTED_ACTOR_HEADER } from "../shared/scope.ts";

/** Who is signed in, for the page's header and redirects. It authorizes nothing. */
export const getViewer = createServerFn({ method: "GET" }).handler(
	async (): Promise<Viewer | null> => {
		serverOnly("server-only:get-viewer");
		setResponseHeader("cache-control", "no-store");
		const runtime = getRuntime();
		const headers = getRequestHeaders();
		const session = await readSession(runtime.auth, headers);
		if (session === undefined) return null;
		const admission = await admit(runtime, headers);
		return {
			id: session.user.id,
			name: session.user.name,
			organizations: runtime.directory.organizationsOf(session.user.id),
			...(admission.admitted
				? {
						scope: {
							actor: admission.tenant.actor.id,
							tenant: admission.tenant.tenantId,
							policy: POLICY_VERSION,
						},
					}
				: {}),
		};
	},
);

/** Makes another of the caller's organizations active. Answers whether it did. */
export const selectOrganization = createServerFn({ method: "POST" })
	.validator((input: unknown): { readonly organizationId: string } => {
		const id =
			typeof input === "object" && input !== null && "organizationId" in input
				? input.organizationId
				: undefined;
		return { organizationId: typeof id === "string" ? id : "" };
	})
	.handler(async ({ data }): Promise<boolean> => {
		serverOnly("server-only:select-organization");
		setResponseHeader("cache-control", "no-store");
		const { auth, directory } = getRuntime();
		const headers = getRequestHeaders();
		const session = await readSession(auth, headers);
		if (session === undefined) return false;
		const userId = session.user.id;
		// A tab that still shows another account must not move this one.
		if (!matchesExpected(headers, EXPECTED_ACTOR_HEADER, userId)) return false;
		const { organizationId } = data;
		if ((await directory.getOrganizationMember({ organizationId, userId })) === undefined)
			return false;
		await auth.api.setActiveOrganization({ body: { organizationId }, headers });
		return true;
	});

/** Deletes the session. `tanstackStartCookies()` carries the cleared cookie to the browser. */
export const signOut = createServerFn({ method: "POST" }).handler(async (): Promise<void> => {
	serverOnly("server-only:sign-out");
	setResponseHeader("cache-control", "no-store");
	await getRuntime().auth.api.signOut({ headers: getRequestHeaders() });
});
