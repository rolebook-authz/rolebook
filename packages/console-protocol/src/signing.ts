import { createHash } from "node:crypto";
import { canonicalJson, unsigned } from "./canonical.js";
import { MAX_INSTANCE_SKEW_MS } from "./constants.js";
import type { Command, UnsignedEnvelope } from "./frames.js";
export interface SigningPublicKey {
	kid: string;
	publicKey: string;
}
export interface SigningKeyPair extends SigningPublicKey {
	privateKey: string;
}
export function keyIdFor(publicKey: string): string {
	return `sk_${createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16)}`;
}
export async function generateSigningKeyPair(): Promise<SigningKeyPair> {
	const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
	const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString(
		"base64url",
	);
	return {
		kid: keyIdFor(publicKey),
		publicKey,
		privateKey: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString(
			"base64url",
		),
	};
}
export async function signEnvelope(frame: UnsignedEnvelope, privateKey: string): Promise<Command> {
	const key = await crypto.subtle.importKey(
		"pkcs8",
		Buffer.from(privateKey, "base64url"),
		{ name: "Ed25519" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"Ed25519",
		key,
		new TextEncoder().encode(canonicalJson(unsigned(frame))),
	);
	return { ...frame, sig: Buffer.from(signature).toString("base64url") };
}
export type Verification =
	| { ok: true }
	| {
			ok: false;
			code:
				| "UNKNOWN_KEY"
				| "BAD_SIGNATURE"
				| "WRONG_ENVIRONMENT"
				| "COMMAND_EXPIRED"
				| "CLOCK_SKEW";
	  };
export async function verifyEnvelope(
	frame: Command,
	keys: readonly SigningPublicKey[],
	options: { environmentId: string; now: Date },
): Promise<Verification> {
	const configured = keys.find((key) => key.kid === frame.kid);
	if (!configured) return { ok: false, code: "UNKNOWN_KEY" };
	try {
		const signature = Buffer.from(frame.sig, "base64url");
		if (signature.length !== 64 || signature.toString("base64url") !== frame.sig)
			throw new Error("Invalid signature encoding");
		const key = await crypto.subtle.importKey(
			"raw",
			Buffer.from(configured.publicKey, "base64url"),
			"Ed25519",
			false,
			["verify"],
		);
		if (
			!(await crypto.subtle.verify(
				"Ed25519",
				key,
				signature,
				new TextEncoder().encode(canonicalJson(unsigned(frame))),
			))
		)
			return { ok: false, code: "BAD_SIGNATURE" };
	} catch {
		return { ok: false, code: "BAD_SIGNATURE" };
	}
	if (frame.environmentId !== options.environmentId)
		return { ok: false, code: "WRONG_ENVIRONMENT" };
	// Every comparison is written to pass only on valid numbers: an invalid clock, or an
	// unparseable timestamp, refuses the command instead of skipping the check.
	const now = options.now instanceof Date ? options.now.getTime() : Number.NaN;
	if (!Number.isFinite(now)) return { ok: false, code: "CLOCK_SKEW" };
	const expires = Date.parse(frame.expiresAt);
	if (!(Number.isFinite(expires) && now <= expires)) return { ok: false, code: "COMMAND_EXPIRED" };
	const issued = Date.parse(frame.issuedAt);
	if (!(Number.isFinite(issued) && issued <= now + MAX_INSTANCE_SKEW_MS))
		return { ok: false, code: "CLOCK_SKEW" };
	return { ok: true };
}
