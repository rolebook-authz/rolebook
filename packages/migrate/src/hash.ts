import { createHash } from "node:crypto";
import {
	canonicalPolicyJson,
	canonicalValueJson,
	definePolicy,
	type RolebookPolicy,
} from "@rolebook/core";

/**
 * Lowercase hex SHA-256 of the UTF-8 bytes of Rolebook's canonical JSON of `value`. Canonical JSON
 * escapes lone surrogates, so two different strings never encode to the same bytes. This is the
 * synchronous `node:crypto` hash every other hashing package in the repository uses, so the
 * package runs on Node and Bun, like `@rolebook/sharing`.
 */
export function canonicalDigest(value: unknown): string {
	return createHash("sha256").update(canonicalValueJson(value), "utf8").digest("hex");
}

/** Orders strings by UTF-16 code unit, the order `canonicalValueJson` uses for keys. */
export function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The content digest of a policy: SHA-256 of the canonical JSON of its `version` label (or `null`)
 * and Core's `canonicalPolicyJson`. Any change to resources, roles, rules or the label changes it.
 * Throws Core's `PolicyError` for an invalid policy.
 */
export function policyDigestOf(policy: RolebookPolicy): string {
	const compiled = definePolicy(policy as never) as RolebookPolicy;
	return canonicalDigest({
		version: compiled.version ?? null,
		policy: canonicalPolicyJson(compiled),
	});
}

/** Lowercase hex SHA-256, as every digest this package produces. */
export const DIGEST = /^[0-9a-f]{64}$/;
