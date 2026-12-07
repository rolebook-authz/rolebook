import type { Context, Env, Next } from "hono";
import { AuthorizationError } from "../authorizer.js";
import type { DecisionTelemetryOptions } from "../decision-telemetry.js";
import type {
	BindInput,
	BoundAuthorizer,
	CheckRequest,
	InternalErrorReporter,
	RequestPermission,
	ResourceDefinitions,
	RolebookPolicy,
	ScopedBoundAuthorizer,
} from "../types.js";
import { createAuthorizationLoader } from "./binding.js";

type PolicyPermission<TPolicy extends RolebookPolicy> =
	TPolicy["roles"][keyof TPolicy["roles"]]["rules"][number]["permission"] & string;

function responseFromError(error: unknown): Response | undefined {
	if (error === null || typeof error !== "object" || !("getResponse" in error)) return;
	// Read once and preserve the receiver used by Hono's HTTPException method.
	const getResponse = error.getResponse;
	if (typeof getResponse !== "function") return;
	const response: unknown = Reflect.apply(getResponse, error, []);
	return response instanceof Response ? response : undefined;
}

export interface RolebookEnv<TPolicy extends RolebookPolicy> extends Env {
	Variables: {
		authorization: BoundAuthorizer<
			RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>
		>;
	};
}
/** `RolebookEnv` whose authorization also offers `allowedScopes`, as the middleware's always does. */
export interface ScopedRolebookEnv<TPolicy extends RolebookPolicy> extends Env {
	Variables: {
		authorization: ScopedBoundAuthorizer<
			RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>,
			Extract<keyof TPolicy["resources"], string>
		>;
	};
}
export interface RolebookMiddlewareOptions<
	TRole extends string = string,
	TPermission extends string = string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
> {
	readonly decisionTelemetry?: DecisionTelemetryOptions<Context>;
	readonly policy: RolebookPolicy<TRole, TPermission, TResources>;
	/**
	 * Load the request's binding. By default every `requirePermission` calls it and binds afresh; see
	 * `reuseBindingPerRequest`. An `undefined` result becomes a 401 and is never remembered.
	 */
	readonly getBinding: (
		context: Context,
	) => BindInput<TRole> | undefined | Promise<BindInput<TRole> | undefined>;
	/**
	 * Custom 401 and 403 responders must return a `Response`. Any other result fails closed: it is
	 * reported through `onInternalError` and answered with the generic 500.
	 */
	readonly onUnauthorized?: (context: Context) => Response | Promise<Response>;
	readonly onForbidden?: (context: Context) => Response | Promise<Response>;
	/**
	 * Report an unexpected downstream error before the generic 500. Defaults to `console.error`.
	 * Supply a logger to keep request context out of stdout, or a no-op to silence it; the response
	 * is unchanged either way. If producing the error response also fails, both the original
	 * error and the distinct response failure are reported.
	 */
	readonly onInternalError?: (error: unknown, context: Context) => void;
	/**
	 * Report a fault raised by evaluation itself. Rolebook still fails closed - the request is
	 * denied, so this middleware still answers 403 - which is exactly why an evaluator regression is
	 * otherwise indistinguishable from an ordinary denial. Passed straight to `createAuthorizer`.
	 */
	readonly onEvaluationFault?: InternalErrorReporter;
	/**
	 * Bind once per request and reuse that authorization for every later `requirePermission` of this
	 * middleware instance on the same request. Off by default, where each check calls `getBinding`.
	 *
	 * Enable it only when `getBinding` depends solely on request-invariant data, such as the
	 * authenticated session. With reuse on, a later check keeps the first binding even if its answer
	 * would differ: an app-level check on `/api/*` cannot see a route parameter such as `:tenant`
	 * that a route-level check can, and middleware between two checks may swap or step down the
	 * identity. The reuse is private to this instance and keyed by Hono's per-request Context; it is
	 * never read back from a Context variable, where other code could have placed one.
	 */
	readonly reuseBindingPerRequest?: boolean;
}
/**
 * Optional HTTP adapter. Install `app.onError(middleware.onError)` to map AuthorizationError
 * instances thrown by downstream handlers. It also preserves Hono HTTPException responses and
 * returns Hono's generic 500 response for unexpected errors.
 *
 * Each `requirePermission` loads and binds its own authorization unless `reuseBindingPerRequest` is
 * enabled; read that option's caveat before turning it on.
 */
export function createRolebookMiddleware<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(options: RolebookMiddlewareOptions<TRole, TPermission, TResources>) {
	const configuredReporter = options.onInternalError ?? ((error: unknown) => console.error(error));
	const reportInternalError = (error: unknown, context: Context) => {
		// Diagnostics must never replace the response. Without this, a logger that throws escapes
		// onError and the request rejects instead of returning the generic 500 below. Matches the
		// containment the core applies to its own fault reporter. Consume async rejections too,
		// without making diagnostic delivery a prerequisite for the response.
		try {
			void Promise.resolve(configuredReporter(error, context)).catch(() => {});
		} catch {}
	};
	const unauthorized =
		options.onUnauthorized ?? ((context: Context) => context.json({ error: "Unauthorized" }, 401));
	const forbidden =
		options.onForbidden ?? ((context: Context) => context.json({ error: "Forbidden" }, 403));
	const respond = async (
		responder: (context: Context) => Response | Promise<Response>,
		context: Context,
	): Promise<Response> => {
		const response: unknown = await responder(context);
		// Matches the Express and Fastify adapters: a responder that produced no response fails
		// closed with an error the operator can see, rather than relying on Hono's generic one.
		if (!(response instanceof Response))
			throw new Error("Rolebook authorization responder must return a Response");
		return response;
	};
	type CheckedPermission = RequestPermission<TPermission, TResources>;
	const authorizationFor = createAuthorizationLoader<Context, TRole, TPermission, TResources>(
		options,
		"middleware.hono",
	);
	// Always a promise, even for a synchronous onForbidden: callers other than Hono's own
	// app.onError must await it. Hono's ErrorHandler accepts either form.
	const onError = async (error: unknown, context: Context): Promise<Response> => {
		// Even classification can throw: instanceof, `in`, and property reads may invoke proxy
		// traps or accessors on a downstream error. Keep that whole path inside the boundary.
		try {
			// Unlike the Express and Fastify adapters, which hand an unclassifiable error to their
			// framework, this is the terminal handler: a throwing check is reported below as well.
			if (error instanceof AuthorizationError) return await respond(forbidden, context);
			const response = responseFromError(error);
			if (response) return context.newResponse(response.body, response);
		} catch (failure) {
			reportInternalError(error, context);
			if (failure !== error) reportInternalError(failure, context);
			return context.text("Internal Server Error", 500);
		}
		reportInternalError(error, context);
		return context.text("Internal Server Error", 500);
	};
	return Object.freeze({
		...(authorizationFor.metrics && { decisionTelemetryMetrics: authorizationFor.metrics }),
		onError,
		requirePermission(
			request:
				| CheckRequest<CheckedPermission>
				| ((
						context: Context,
				  ) => CheckRequest<CheckedPermission> | Promise<CheckRequest<CheckedPermission>>),
		) {
			return async (context: Context, next: Next) => {
				const authorization = await authorizationFor(context);
				if (!authorization) return respond(unauthorized, context);
				context.set("authorization", authorization);
				const checked = typeof request === "function" ? await request(context) : request;
				if (!authorization.check(checked).allowed) return respond(forbidden, context);
				await next();
			};
		},
	});
}
