import type { FastifyReply, FastifyRequest } from "fastify";
import type { DecisionTelemetryOptions, DecisionTelemetryMetrics } from "../decision-telemetry.js";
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
import { createAuthorizationLoader, isAuthorizationError } from "./binding.js";

type PolicyPermission<TPolicy extends RolebookPolicy> =
	TPolicy["roles"][keyof TPolicy["roles"]]["rules"][number]["permission"] & string;
/** Output only. Optional because a request can exist before the authorization preHandler runs. */
export interface RolebookRequest<TPolicy extends RolebookPolicy> extends FastifyRequest {
	authorization?: BoundAuthorizer<
		RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>
	>;
}
/** `RolebookRequest` whose authorization also offers `allowedScopes`, as the middleware's always does. */
export interface ScopedRolebookRequest<TPolicy extends RolebookPolicy> extends FastifyRequest {
	authorization?: ScopedBoundAuthorizer<
		RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>,
		Extract<keyof TPolicy["resources"], string>
	>;
}
export interface RolebookMiddlewareOptions<
	TRole extends string = string,
	TPermission extends string = string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
> {
	readonly decisionTelemetry?: DecisionTelemetryOptions<FastifyRequest>;
	readonly policy: RolebookPolicy<TRole, TPermission, TResources>;
	readonly getBinding: (
		request: FastifyRequest,
	) => BindInput<TRole> | undefined | Promise<BindInput<TRole> | undefined>;
	readonly onUnauthorized?: (
		request: FastifyRequest,
		reply: FastifyReply,
	) => unknown | Promise<unknown>;
	readonly onForbidden?: (
		request: FastifyRequest,
		reply: FastifyReply,
	) => unknown | Promise<unknown>;
	readonly onEvaluationFault?: InternalErrorReporter;
	/** Enable only when the binding is invariant throughout this request. */
	readonly reuseBindingPerRequest?: boolean;
}
export interface RolebookMiddleware<TPermission extends string> {
	/** Install with setErrorHandler inside the same encapsulated plugin as protected routes. */
	readonly decisionTelemetryMetrics?: DecisionTelemetryMetrics;
	readonly onError: (error: unknown, request: FastifyRequest, reply: FastifyReply) => Promise<void>;
	readonly requirePermission: (
		check:
			| CheckRequest<TPermission>
			| ((
					request: FastifyRequest,
			  ) => CheckRequest<TPermission> | Promise<CheckRequest<TPermission>>),
	) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}
/** Optional Fastify 5 Core adapter. requirePermission is an async preHandler, not an onRequest hook. */
export function createRolebookMiddleware<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	options: RolebookMiddlewareOptions<TRole, TPermission, TResources>,
): RolebookMiddleware<RequestPermission<TPermission, TResources>> {
	const authorizationFor = createAuthorizationLoader<
		FastifyRequest,
		TRole,
		TPermission,
		TResources
	>(options, "middleware.fastify");
	const unauthorized =
		options.onUnauthorized ??
		((_request: FastifyRequest, reply: FastifyReply) =>
			reply.code(401).send({ error: "Unauthorized" }));
	const forbidden =
		options.onForbidden ??
		((_request: FastifyRequest, reply: FastifyReply) =>
			reply.code(403).send({ error: "Forbidden" }));
	const respond = async (
		responder: (request: FastifyRequest, reply: FastifyReply) => unknown | Promise<unknown>,
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<void> => {
		await responder(request, reply);
		// An async preHandler that returns without sending continues to the protected route.
		// A mistaken custom responder must therefore fail closed, not silently authorize.
		if (!reply.sent) throw new Error("Rolebook authorization responder must finish the reply");
	};
	const onError = async (
		error: unknown,
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<void> => {
		if (reply.sent) return;
		if (isAuthorizationError(error)) {
			await respond(forbidden, request, reply);
			return;
		}
		// Fastify rethrows to the parent/default error handler, preserving plugin encapsulation.
		throw error;
	};
	type CheckedPermission = RequestPermission<TPermission, TResources>;
	return Object.freeze({
		...(authorizationFor.metrics && { decisionTelemetryMetrics: authorizationFor.metrics }),
		onError,
		requirePermission(
			check:
				| CheckRequest<CheckedPermission>
				| ((
						request: FastifyRequest,
				  ) => CheckRequest<CheckedPermission> | Promise<CheckRequest<CheckedPermission>>),
		) {
			return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
				if (reply.sent) return;
				const authorization = await authorizationFor(request);
				if (!authorization) {
					await respond(unauthorized, request, reply);
					return;
				}
				Object.assign(request, { authorization });
				const checked = typeof check === "function" ? await check(request) : check;
				if (!authorization.check(checked).allowed) {
					await respond(forbidden, request, reply);
				}
			};
		},
	});
}
