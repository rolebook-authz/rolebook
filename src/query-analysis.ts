import { compilePolicy } from "./internal/policy.js";
import { analyzeCompiledList } from "./internal/runtime.js";
import type {
	BindInput,
	PolicyCondition,
	ResourceRef,
	RolebookPolicy,
	ScopeFilterInvalidCode,
} from "./types.js";

export type ListRelevance =
	| { readonly valid: false; readonly code: ScopeFilterInvalidCode }
	| {
			readonly valid: true;
			readonly conditions: readonly PolicyCondition[];
			readonly scopes: readonly ResourceRef[];
	  };

/** Potential whole-resource observations for a list. Only a point check can grant access. */
export function analyzeListRelevance(
	policy: RolebookPolicy,
	binding: BindInput,
	permission: string,
): ListRelevance {
	return analyzeCompiledList(compilePolicy(policy), binding, permission);
}
