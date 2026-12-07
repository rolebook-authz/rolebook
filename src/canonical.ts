import {
	canonicalPolicyJson as serializePolicy,
	canonicalValueJson as serializeValue,
} from "./internal/canonical.js";
import type { RolebookPolicy } from "./types.js";

/**
 * The deterministic serialization of a policy's meaning: the compiled, frozen policy with
 * `version` removed, every object's keys sorted by UTF-16 code unit, arrays in their order, no
 * whitespace. Throws the same `Error` as `definePolicy()` for an invalid policy.
 */
export function canonicalPolicyJson(policy: RolebookPolicy): string {
	return serializePolicy(policy);
}

/**
 * The §5.1 writer applied to an already validated, JSON-like value (null, boolean, finite
 * number, string, dense array, plain object). Throws TypeError for anything else, including
 * `undefined`, non-finite numbers, functions and non-plain objects; never calls `toJSON`.
 */
export function canonicalValueJson(value: unknown): string {
	return serializeValue(value);
}
