/**
 * Better Auth: email and password, the organization plugin, and `rolebook(kit)`.
 *
 * The plugin checks that Better Auth's database is the very connection the kit verified, keeps
 * Rolebook's tables out of Better Auth's own migrations, and after Better Auth removes a member it
 * revokes that user's document memberships in the organization.
 */
import type { Database } from "bun:sqlite";
import { rolebook } from "@rolebook/better-auth";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import type { ExampleKeys } from "./config.js";
import type { SharingKit } from "./sharing.js";

export const AUTH_BASE_PATH = "/api/auth";

export function createAuth(options: {
	readonly database: Database;
	readonly kit: SharingKit;
	readonly keys: ExampleKeys;
	/** The one origin the app is served from, for example `http://127.0.0.1:8787`. */
	readonly origin: string;
}) {
	return betterAuth({
		baseURL: options.origin,
		basePath: AUTH_BASE_PATH,
		secret: options.keys.authSecret,
		database: options.database,
		trustedOrigins: [options.origin],
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		telemetry: { enabled: false },
		logger: { disabled: true },
		plugins: [organization(), rolebook(options.kit)],
	});
}

export type Auth = ReturnType<typeof createAuth>;
