import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import { defineSharing } from "./define.js";
import { computeEffectivePolicyDigest } from "./effective-policy-digest.js";
import {
	CUSTOM_POLICY_ROLE_PREFIX,
	MAX_POLICY_COUNTER,
	MAX_POLICY_DOCUMENT_BYTES,
	POLICY_GENERATION,
} from "./policy-store.js";
import type { SharingResourceConfigurations } from "./types.js";

export type VersionFailureCode =
	| "POLICY_TOO_LARGE"
	| "POLICY_INVALID"
	| "RESERVED_ROLE_NAME"
	| "DEFINITION_INCOMPATIBLE";

export type VersionValidation =
	| { readonly ok: true; readonly policy: RolebookPolicy; readonly document: string }
	| { readonly ok: false; readonly code: VersionFailureCode; readonly reason?: string };

/** `"sha256:"` plus the hex digest of the policy's canonical JSON. The version label is excluded. */
export function policyDigest(policy: RolebookPolicy): string {
	return `sha256:${computeEffectivePolicyDigest(policy)}`;
}

/**
 * A decimal generation or revision, or `undefined` when the value is not a canonical counter within
 * `MAX_POLICY_COUNTER`. Comparisons use the bigint, never the string and never `Number`.
 */
export function parseCounter(value: unknown): bigint | undefined {
	if (typeof value !== "string" || !POLICY_GENERATION.test(value)) return undefined;
	const parsed = BigInt(value);
	return parsed <= MAX_POLICY_COUNTER ? parsed : undefined;
}

function failure(code: VersionFailureCode, reason?: string): VersionValidation {
	return reason === undefined ? { ok: false, code } : { ok: false, code, reason };
}

function errorReason(error: unknown): string {
	const message = error instanceof Error ? error.message : "Invalid policy";
	return message.length > 512 ? message.slice(0, 512) : message;
}

/**
 * Validate a stored canonical document. First failure wins: size, parse and `definePolicy`,
 * reserved custom-role prefix, required roles, then `defineSharing` against the instance's
 * resource catalog.
 */
export function validateVersion(
	document: string,
	definitionResources: SharingResourceConfigurations,
	requiredPolicyRoles: readonly string[],
): VersionValidation {
	if (Buffer.byteLength(document, "utf8") > MAX_POLICY_DOCUMENT_BYTES) {
		return failure("POLICY_TOO_LARGE");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(document);
	} catch (error) {
		return failure("POLICY_INVALID", errorReason(error));
	}
	let policy: RolebookPolicy;
	try {
		policy = definePolicy(parsed as never);
	} catch (error) {
		return failure("POLICY_INVALID", errorReason(error));
	}
	if (Object.keys(policy.roles).some((name) => name.startsWith(CUSTOM_POLICY_ROLE_PREFIX))) {
		return failure("RESERVED_ROLE_NAME");
	}
	for (const name of requiredPolicyRoles) {
		if (!Object.hasOwn(policy.roles, name)) {
			return failure("DEFINITION_INCOMPATIBLE", `Missing required policy role ${name}`);
		}
	}
	try {
		defineSharing({ policy, resources: definitionResources });
	} catch (error) {
		return failure("DEFINITION_INCOMPATIBLE", errorReason(error));
	}
	return { ok: true, policy, document };
}
