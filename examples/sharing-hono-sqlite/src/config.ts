/**
 * Runtime configuration. Everything secret comes from one environment variable; nothing has a
 * default secret, and a missing or short value stops the process before anything opens.
 */
import { hkdfSync } from "node:crypto";

/** The only host this example binds and accepts: loopback, never a wildcard address. */
export const LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export const SECRET_ENV = "ROLEBOOK_EXAMPLE_SECRET";
export const MIN_SECRET_LENGTH = 32;

export class ConfigurationError extends Error {
	override readonly name = "ConfigurationError";
}

/** The keys the example needs, each derived from the one local secret under its own label. */
export interface ExampleKeys {
	/** Better Auth's signing and encryption secret. */
	readonly authSecret: string;
	/** HMAC key for Rolebook invitation token digests. */
	readonly invitationKey: Uint8Array;
	/** Seals Rolebook listing and audit cursors. */
	readonly listingCursorKey: Uint8Array;
	/** Seals the attempt handles of agent edits. */
	readonly attemptKey: Uint8Array;
	/** The password of the seeded local users, so no password is written into the repository. */
	readonly seedPassword: string;
	/** The seeded agent's own API key. */
	readonly seedAgentKey: string;
}

function derive(secret: string, label: string): Uint8Array {
	return new Uint8Array(
		hkdfSync("sha256", secret, "rolebook-example-sharing-hono-sqlite", label, 32),
	);
}

/** Fails closed: a missing, short or whitespace-padded secret is refused. */
export function deriveKeys(secret: string | undefined): ExampleKeys {
	if (secret === undefined || secret.length === 0)
		throw new ConfigurationError(
			`${SECRET_ENV} is not set. Generate one with: openssl rand -base64 48`,
		);
	if (secret.trim() !== secret)
		throw new ConfigurationError(`${SECRET_ENV} must not start or end with whitespace`);
	if (secret.length < MIN_SECRET_LENGTH)
		throw new ConfigurationError(`${SECRET_ENV} must be at least ${MIN_SECRET_LENGTH} characters`);
	return Object.freeze({
		authSecret: Buffer.from(derive(secret, "better-auth-secret")).toString("base64url"),
		invitationKey: derive(secret, "rolebook-invitation-key"),
		listingCursorKey: derive(secret, "rolebook-listing-cursor-key"),
		attemptKey: derive(secret, "rolebook-attempt-key"),
		seedAgentKey: Buffer.from(derive(secret, "seed-agent-key")).toString("base64url"),
		seedPassword: Buffer.from(derive(secret, "seed-user-password")).toString("base64url"),
	});
}

/** The port from `PORT`: an integer from 0 (any free port) to 65535. */
export function parsePort(value: string | undefined): number {
	if (value === undefined || value === "") return DEFAULT_PORT;
	if (!/^\d{1,5}$/.test(value)) throw new ConfigurationError("PORT must be an integer");
	const port = Number(value);
	if (port > 65_535) throw new ConfigurationError("PORT must be at most 65535");
	return port;
}

/** The one origin the app serves and trusts, for a loopback port that is already bound. */
export function loopbackOrigin(port: number): string {
	if (!Number.isInteger(port) || port < 1 || port > 65_535)
		throw new ConfigurationError("A bound port from 1 to 65535 is required");
	return `http://${LOOPBACK_HOST}:${port}`;
}
