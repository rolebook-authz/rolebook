import { telemetry } from "./decision-telemetry.js";
import { MAX } from "./internal/input.js";
import { compilePolicy } from "./internal/policy.js";
import { createCompiledAuthorizer } from "./internal/runtime.js";
import type {
	AllowedScopesResult,
	AuthorizationDecision,
	AuthorizationRequest,
	AuthorizationScopeFilterRequest,
	AuthorizerOptions,
	DecisionExplanation,
	ExplainOptions,
	RequestPermission,
	ResourceDefinitions,
	RolebookPolicy,
	ScopedAuthorizer,
} from "./types.js";

export { AuthorizationError, prepareAssignments } from "./internal/runtime.js";

/** The most group principals, such as teams, one binding may carry beside its subject. */
export const MAX_PRINCIPALS: 64 = MAX.principals;

const authorizers = new WeakMap<object, ScopedAuthorizer<string, string, string>>();
export function createAuthorizer<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	options?: AuthorizerOptions,
): ScopedAuthorizer<
	TRole,
	RequestPermission<TPermission, TResources>,
	Extract<keyof TResources, string>
> {
	type Result = ScopedAuthorizer<
		TRole,
		RequestPermission<TPermission, TResources>,
		Extract<keyof TResources, string>
	>;
	const compiled = compilePolicy(policy);
	const onInternalError = options?.onInternalError;
	// The shared cache is keyed on the policy alone, so it can only serve authorizers that carry no
	// caller-specific reporter. Compilation is cached separately and still reused either way.
	if (options?.decisionTelemetry) {
		const recorder = telemetry(options.decisionTelemetry, "core");
		return Object.freeze({
			...createCompiledAuthorizer(compiled, onInternalError, recorder.forRequest()),
			decisionTelemetryMetrics: recorder.metrics,
		}) as Result;
	}
	if (!onInternalError) {
		const cached = authorizers.get(compiled.policy);
		if (cached) return cached as unknown as Result;
		const authorizer = createCompiledAuthorizer(compiled) as unknown as Result;
		authorizers.set(
			compiled.policy,
			authorizer as unknown as ScopedAuthorizer<string, string, string>,
		);
		return authorizer;
	}
	return createCompiledAuthorizer(compiled, onInternalError) as unknown as Result;
}
export function check<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: AuthorizationRequest<TRole, RequestPermission<TPermission, TResources>>,
): AuthorizationDecision {
	return createAuthorizer(policy).check(request);
}
export function enforce<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: AuthorizationRequest<TRole, RequestPermission<TPermission, TResources>>,
): AuthorizationDecision {
	return createAuthorizer(policy).enforce(request);
}
export function explain<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: AuthorizationRequest<TRole, RequestPermission<TPermission, TResources>>,
	options?: ExplainOptions,
): DecisionExplanation {
	return createAuthorizer(policy).explain(request, options);
}
/**
 * Which scopes could hold a resource the binding may be allowed `permission` on, for narrowing a
 * list query before each row is checked. It is a pre-filter, never a grant: run `check` on every
 * row it selects. An invalid policy throws `PolicyError`, as `check` does.
 */
export function allowedScopes<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: AuthorizationScopeFilterRequest<
		TRole,
		RequestPermission<TPermission, TResources>,
		Extract<keyof TResources, string>
	>,
): AllowedScopesResult {
	return createAuthorizer(policy).allowedScopes(request);
}
