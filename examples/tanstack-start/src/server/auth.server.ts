/**
 * Better Auth on its own `node:sqlite` connection: email and password, the organization plugin, and
 * `tanstackStartCookies()` last, so a cookie set by `auth.api` inside a server function reaches the
 * browser.
 *
 * The demo's people and organizations are fixed. Sign-up and organization creation are off, and the
 * auth route serves only the calls in `AUTH_ROUTES`: nobody can add, remove or re-add a member
 * through HTTP, which would need a decision about their earlier document roles.
 */
import type { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import type { ExampleKeys } from "./config.server.ts";
import type { Directory } from "./directory.server.ts";

export const AUTH_BASE_PATH = "/api/auth";
/** The only Better Auth endpoints a client may call. */
const AUTH_ROUTES: ReadonlySet<string> = new Set([
	`POST ${AUTH_BASE_PATH}/sign-in/email`,
	`POST ${AUTH_BASE_PATH}/sign-out`,
	`GET ${AUTH_BASE_PATH}/get-session`,
]);

export function createAuth(options: {
	readonly database: DatabaseSync;
	readonly directory: Directory;
	readonly keys: ExampleKeys;
	readonly origin: string;
	/** Only the seed script creates people and organizations. */
	readonly seeding?: boolean;
}) {
	const { directory, seeding = false } = options;
	return betterAuth({
		baseURL: options.origin,
		basePath: AUTH_BASE_PATH,
		secret: options.keys.authSecret,
		database: options.database,
		trustedOrigins: [options.origin],
		emailAndPassword: { enabled: true, disableSignUp: !seeding },
		// The one password is 32 random bytes on a loopback-only server. Rate-limit a real sign-in.
		rateLimit: { enabled: false },
		telemetry: { enabled: false },
		logger: { disabled: true },
		databaseHooks: {
			session: {
				create: {
					// A new session starts in the user's first organization, if there is one.
					before: async (session) => ({
						data: {
							...session,
							activeOrganizationId: directory.organizationsOf(session.userId)[0]?.id ?? null,
						},
					}),
				},
			},
		},
		plugins: [
			organization({ allowUserToCreateOrganization: false }),
			// Outside a TanStack Start request there is no response to set a cookie on.
			...(seeding ? [] : [tanstackStartCookies()]),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;

export async function handleAuthRequest(auth: Auth, request: Request): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (!AUTH_ROUTES.has(`${request.method} ${pathname}`))
		return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
	const response = await auth.handler(request);
	response.headers.set("cache-control", "no-store");
	return response;
}
