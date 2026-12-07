import { AuthorizationError, createAuthorizer } from "../authorizer.js";
import { telemetry, type DecisionTelemetryOptions } from "../decision-telemetry.js";
import { compilePolicy } from "../internal/policy.js";
import { createCompiledAuthorizer } from "../internal/runtime.js";
import type {
	BindInput,
	InternalErrorReporter,
	RequestPermission,
	ResourceDefinitions,
	RolebookPolicy,
	ScopedBoundAuthorizer,
} from "../types.js";

/**
 * Whether a downstream error is Rolebook's denial. `instanceof` reads the prototype chain, which a
 * proxy can trap and throw from; a classification that throws means "not ours", so each adapter
 * hands the original error to its framework's own error handling instead of the trap's error.
 */
export function isAuthorizationError(error: unknown): boolean {
	try {
		return error instanceof AuthorizationError;
	} catch {
		return false;
	}
}

/** Private framework-neutral loading contract. Never reads request-attached authority. */
export function createAuthorizationLoader<
	TRequest extends object,
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions,
>(
	options: {
		readonly decisionTelemetry?: DecisionTelemetryOptions<TRequest>;
		readonly policy: RolebookPolicy<TRole, TPermission, TResources>;
		readonly getBinding: (
			request: TRequest,
		) => BindInput<TRole> | undefined | Promise<BindInput<TRole> | undefined>;
		readonly reuseBindingPerRequest?: boolean;
		readonly onEvaluationFault?: InternalErrorReporter;
	},
	surface: "middleware.hono" | "middleware.express" | "middleware.fastify",
) {
	const configured = options.decisionTelemetry;
	const recorder = configured ? telemetry(configured, surface) : undefined;
	const policy = options.policy;
	const compiled = recorder ? compilePolicy(policy) : undefined;
	const reporter = options.onEvaluationFault;
	const authorizer = compiled
		? undefined
		: createAuthorizer(policy, reporter ? { onInternalError: reporter } : {});
	type Authorization = ScopedBoundAuthorizer<
		RequestPermission<TPermission, TResources>,
		Extract<keyof TResources, string>
	>;
	const cache = options.reuseBindingPerRequest
		? new WeakMap<TRequest, Promise<Authorization | undefined>>()
		: undefined;
	const load = async (request: TRequest): Promise<Authorization | undefined> => {
		const binding = await options.getBinding(request);
		if (!binding) return undefined;
		if (recorder && compiled)
			return createCompiledAuthorizer(compiled, reporter, recorder.forRequest(request)).bind(
				binding,
			);
		return authorizer?.bind(binding);
	};
	const loader = (request: TRequest): Promise<Authorization | undefined> => {
		if (!cache) return load(request);
		const cached = cache.get(request);
		if (cached) return cached;
		const pending = load(request);
		cache.set(request, pending);
		const forget = () => {
			if (cache.get(request) === pending) cache.delete(request);
		};
		pending.then((authorization) => {
			if (!authorization) forget();
		}, forget);
		return pending;
	};
	return Object.assign(loader, { metrics: recorder?.metrics });
}
