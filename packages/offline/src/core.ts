import {
	canonicalPolicyJson,
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
} from "@rolebook/core";
import { sha256Hex } from "./bytes.js";
import { refuse } from "./failure.js";
import type { P1Value } from "./json.js";
import type { SnapshotParts } from "./snapshot.js";

export interface CompiledPolicy {
	readonly policy: RolebookPolicy;
	/** Lowercase hex SHA-256 of the UTF-8 `canonicalPolicyJson` of the compiled carried policy. */
	readonly digest: string;
}

/** Compiles the exact carried policy. A rejection is `policy_rejected`, never a deny. */
export function compilePolicy(policy: P1Value): CompiledPolicy {
	let compiled: RolebookPolicy;
	try {
		compiled = definePolicy(policy as never) as RolebookPolicy;
	} catch {
		refuse("policy_rejected");
	}
	return { policy: compiled, digest: sha256Hex(canonicalPolicyJson(compiled)) };
}

export type CompletedCode = "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED";

const INCOMPLETE = new Set([
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);

/** The Core authorizer factory; a parameter only so tests can simulate an evaluator fault. */
export type AuthorizerFactory = typeof createAuthorizer;

/**
 * Invokes Core exactly once on `{...binding, resource, ...request}` through the bound path, with
 * no local facts or defaults. An internal-error notification overrides any returned code with
 * `internal_fault`; Core's invalid-input codes are `incomplete_snapshot`.
 */
export function evaluateCore(
	compiled: CompiledPolicy,
	snapshot: SnapshotParts,
	factory: AuthorizerFactory = createAuthorizer,
): CompletedCode {
	let faulted = false;
	let decision: { readonly allowed: unknown; readonly code: unknown };
	try {
		const authorizer = factory(compiled.policy, {
			onInternalError: () => {
				faulted = true;
			},
		});
		const request: Record<string, unknown> = {
			permission: snapshot.permission,
			resource: snapshot.resource,
		};
		if (snapshot.field !== undefined) request.field = snapshot.field;
		// Core snapshots and validates both values itself; exact presence is preserved by the spread.
		decision = authorizer.bind({ ...snapshot.binding } as never).check(request as never);
	} catch {
		refuse("internal_fault");
	}
	if (faulted) refuse("internal_fault");
	const { allowed, code } = decision;
	if (code === "ALLOWED" && allowed === true) return code;
	if ((code === "EXPLICIT_DENY" || code === "NOT_GRANTED") && allowed === false) return code;
	if (typeof code === "string" && INCOMPLETE.has(code) && allowed === false)
		refuse("incomplete_snapshot");
	return refuse("internal_fault");
}
