import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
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
/** Output for downstream handlers; never used by this adapter as an authority source. */
export interface RolebookLocals<TPolicy extends RolebookPolicy> {
	authorization: BoundAuthorizer<
		RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>
	>;
}
/** `RolebookLocals` whose authorization also offers `allowedScopes`, as the middleware's always does. */
export interface ScopedRolebookLocals<TPolicy extends RolebookPolicy> {
	authorization: ScopedBoundAuthorizer<
		RequestPermission<PolicyPermission<TPolicy>, TPolicy["resources"]>,
		Extract<keyof TPolicy["resources"], string>
	>;
}
export interface RolebookMiddlewareOptions<
	TRole extends string = string,
	TPermission extends string = string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
> {
	readonly decisionTelemetry?: DecisionTelemetryOptions<Request>;
	readonly policy: RolebookPolicy<TRole, TPermission, TResources>;
	readonly getBinding: (
		request: Request,
	) => BindInput<TRole> | undefined | Promise<BindInput<TRole> | undefined>;
	/**
	 * Custom 401 and 403 responders must have started the response (`response.headersSent`) by the
	 * time they return or resolve. One that has not fails closed: the request goes to Express's
	 * error pipeline as an error rather than being left open.
	 */
	readonly onUnauthorized?: (request: Request, response: Response) => unknown | Promise<unknown>;
	readonly onForbidden?: (request: Request, response: Response) => unknown | Promise<unknown>;
	readonly onEvaluationFault?: InternalErrorReporter;
	/** Opt in only for request-invariant identity. Missing/rejected loads are never retained. */
	readonly reuseBindingPerRequest?: boolean;
}
export interface RolebookMiddleware<TPermission extends string> {
	readonly decisionTelemetryMetrics?: DecisionTelemetryMetrics;
	readonly onError: ErrorRequestHandler;
	readonly requirePermission: (
		check:
			| CheckRequest<TPermission>
			| ((request: Request) => CheckRequest<TPermission> | Promise<CheckRequest<TPermission>>),
	) => RequestHandler;
}
/** Express 5 Core adapter. Mount onError after routes to handle downstream enforce() failures. */
export function createRolebookMiddleware<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	options: RolebookMiddlewareOptions<TRole, TPermission, TResources>,
): RolebookMiddleware<RequestPermission<TPermission, TResources>> {
	const authorizationFor = createAuthorizationLoader<Request, TRole, TPermission, TResources>(
		options,
		"middleware.express",
	);
	const unauthorized =
		options.onUnauthorized ??
		((_request: Request, response: Response) =>
			response.status(401).json({ error: "Unauthorized" }));
	const forbidden =
		options.onForbidden ??
		((_request: Request, response: Response) => response.status(403).json({ error: "Forbidden" }));
	const respond = async (
		responder: (request: Request, response: Response) => unknown,
		request: Request,
		response: Response,
	): Promise<void> => {
		await responder(request, response);
		// A handler that returns without responding or calling next leaves the request open. Fail
		// closed through the error pipeline instead, as the Fastify adapter does.
		if (!response.headersSent)
			throw new Error("Rolebook authorization responder must finish the response");
	};
	// All four arguments are required: Express uses arity to recognize an error handler.
	const onError: ErrorRequestHandler = async (error: unknown, request, response, next) => {
		if (response.headersSent) {
			next(error);
			return;
		}
		if (isAuthorizationError(error)) {
			await respond(forbidden, request, response);
			return;
		}
		next(error);
	};
	type CheckedPermission = RequestPermission<TPermission, TResources>;
	return Object.freeze({
		...(authorizationFor.metrics && { decisionTelemetryMetrics: authorizationFor.metrics }),
		onError,
		requirePermission(
			check:
				| CheckRequest<CheckedPermission>
				| ((
						request: Request,
				  ) => CheckRequest<CheckedPermission> | Promise<CheckRequest<CheckedPermission>>),
		): RequestHandler {
			// Express 5 forwards rejected promises to its error pipeline, including resolver failures.
			return async (request, response, next) => {
				const authorization = await authorizationFor(request);
				if (!authorization) {
					await respond(unauthorized, request, response);
					return;
				}
				response.locals.authorization = authorization;
				const checked = typeof check === "function" ? await check(request) : check;
				if (!authorization.check(checked).allowed) {
					await respond(forbidden, request, response);
					return;
				}
				next();
			};
		},
	});
}
