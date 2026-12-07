/**
 * Why the kit refused to send anything. Each is raised before a request leaves the page:
 * - `CRYPTO_UNAVAILABLE`: no Web Crypto (`crypto.subtle` and `crypto.randomUUID`), so no digest or
 *   idempotency key can be made.
 * - `STORAGE_UNAVAILABLE`: the intent store could not be read or written, or holds a record the kit
 *   cannot trust.
 * - `ATOMICITY_UNAVAILABLE`: the intent store cannot serialize admission across registries or tabs
 *   (for example `localStorage` without `navigator.locks`).
 * - `INVITATION_CALLBACK_MISSING`: an invitation would be issued with nowhere to hand its token.
 * - `IDEMPOTENCY_KEY_INVALID`: the key generator returned something other than 1 to 128 visible
 *   ASCII characters (the server's opaque-id limit).
 */
export type SharingKitUnavailableCode =
	| "CRYPTO_UNAVAILABLE"
	| "STORAGE_UNAVAILABLE"
	| "ATOMICITY_UNAVAILABLE"
	| "INVITATION_CALLBACK_MISSING"
	| "IDEMPOTENCY_KEY_INVALID";

export class SharingKitUnavailableError extends Error {
	readonly code: SharingKitUnavailableCode;

	constructor(code: SharingKitUnavailableCode, message: string) {
		super(message);
		this.name = "SharingKitUnavailableError";
		this.code = code;
	}
}

/** A command the kit will not derive an intent from: malformed, an accessor, a non-Date expiry. */
export class SharingCommandError extends TypeError {
	readonly code = "COMMAND_INVALID" as const;

	constructor(message: string) {
		super(message);
		this.name = "SharingCommandError";
	}
}
