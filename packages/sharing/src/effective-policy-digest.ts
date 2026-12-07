import { createHash } from "node:crypto";
import { canonicalPolicyJson, type RolebookPolicy } from "@rolebook/core";

/**
 * The SHA-256 of the UTF-8 `canonicalPolicyJson` of the policy a runtime actually evaluates, as 64
 * lowercase hex characters. Pass the final effective policy: a versioned tenant runtime's policy
 * already carries its materialized custom roles, so they are never appended a second time. The
 * canonical form drops the `version` label, so a version-only change keeps the digest. The digest
 * identifies the public policy snapshot only; it says nothing about facts or provider truth.
 *
 * This is the one implementation. `policyDigest` prefixes it, current-state inspection reports it,
 * and first-party drivers reuse it through `@rolebook/sharing/internal/transaction-runtime`.
 */
export function computeEffectivePolicyDigest(policy: RolebookPolicy): string {
	return createHash("sha256").update(canonicalPolicyJson(policy), "utf8").digest("hex");
}
