/**
 * Runtime configuration. Everything secret is derived from one environment variable; nothing has a
 * default secret, and a missing or hand-written value stops the process before anything opens.
 */
import { hkdfSync } from "node:crypto";

/** The only host this example binds and accepts: loopback, never a wildcard address. */
export const LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8788;
export const SECRET_ENV = "ROLEBOOK_EXAMPLE_SECRET";
/** Set by the Node host once its port is bound: the one origin the app serves and trusts. */
export const ORIGIN_ENV = "ROLEBOOK_EXAMPLE_ORIGIN";
/** Set by the Node host and the scripts: the example's directory, whatever the working directory is. */
export const ROOT_ENV = "ROLEBOOK_EXAMPLE_ROOT";
/** Optional: one other origin that may call the Sharing API. Unset, no other origin may. */
export const CORS_ORIGIN_ENV = "ROLEBOOK_EXAMPLE_CORS_ORIGIN";

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigurationError extends Error {
	override readonly name = "ConfigurationError";
}

export interface ExampleKeys {
	/** Better Auth's signing and encryption secret. */
	readonly authSecret: string;
	/** HMAC key for Rolebook invitation token digests. */
	readonly invitationKey: Uint8Array;
	/** The password of the seeded local users, so no password is written into the repository. */
	readonly seedPassword: string;
}

function derive(secret: string, label: string): Uint8Array {
	return new Uint8Array(hkdfSync("sha256", secret, "rolebook-example-tanstack-start", label, 32));
}

/** The output of `openssl rand -base64 48`: 48 bytes as 64 characters. */
const GENERATED_SECRET = /^[A-Za-z0-9+/]{64}$/;

export function deriveKeys(secret: string | undefined): ExampleKeys {
	if (
		secret === undefined ||
		!GENERATED_SECRET.test(secret) ||
		new Set(Buffer.from(secret, "base64")).size < 8
	)
		throw new ConfigurationError(
			`${SECRET_ENV} must be a generated secret. Generate one with: openssl rand -base64 48`,
		);
	return Object.freeze({
		authSecret: Buffer.from(derive(secret, "better-auth-secret")).toString("base64url"),
		invitationKey: derive(secret, "rolebook-invitation-key"),
		seedPassword: Buffer.from(derive(secret, "seed-user-password")).toString("base64url"),
	});
}

/** The port from `PORT`: an integer from 0 (any free port) to 65535. */
export function parsePort(value: string | undefined): number {
	if (value === undefined || value === "") return DEFAULT_PORT;
	const port = /^\d{1,5}$/.test(value) ? Number(value) : Number.NaN;
	if (!(port <= 65_535)) throw new ConfigurationError("PORT must be an integer up to 65535");
	return port;
}

/** A serialized origin such as `https://app.example.com`, exactly as a browser sends it. */
export function parseOrigin(name: string, value: string | undefined): string {
	if (value === undefined || !URL.canParse(value) || new URL(value).origin !== value)
		throw new ConfigurationError(`${name} must be a serialized origin`);
	return value;
}
