/**
 * The opt-in tenant-admin sub-router: a fetch handler for the closed `TENANT_ADMIN_OPERATIONS`
 * table of `@rolebook/http` (governance requests, Guardrails approvals, access inspection). It is
 * mounted apart from `createSharingHandler` and answers nothing until the host's mandatory
 * `authorizeAdministration` hook admits the request and names the tenant and actor. That hook is
 * the only source of `tenantId` and `actor`; no body or path field can name either.
 *
 * Operator surfaces (`policies.*`, `customRoles.*`, `guardrails.activate`) are never mounted here,
 * whatever the host passes: they stay operator- and connector-only (`docs/SECURITY_MODEL.md`).
 */
import {
	isTenantAdminOperation,
	TENANT_ADMIN_OPERATION_KEYS,
	toWireJson,
	DEFAULT_MAX_BODY_BYTES,
	decodeRequestBody,
	type TenantAdminOperation,
} from "@rolebook/http";
import {
	AccessibleListingError,
	InvalidCursorError,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantContext,
} from "@rolebook/sharing";
import { safeReport } from "@rolebook/sharing/internal/delegation";
type ResourceRef = { readonly type: string; readonly id: string };
import { readJsonBody } from "./body.js";
import { createResponseHeaders, isJsonContentType } from "./core.js";
import { csrfAllowed } from "./csrf.js";
import {
	EXPLAIN_MAX_BODY_BYTES,
	explainResponse,
	hasOnlyExplainKeys,
	inspectionError,
} from "./inspection.js";
import { errorResponse, jsonResponse } from "./respond.js";
import {
	authenticatedContext,
	bodyError,
	captureInspectionEnabled,
	defaultReporter,
} from "./sharing-core.js";

/** The caller acting on a Guardrails approval, as `@rolebook/guardrails` takes it. */
export interface TenantAdminApprovalActor {
	readonly subject: ResourceRef;
	readonly principals?: readonly ResourceRef[];
}

/**
 * The part of a `@rolebook/guardrails` `Approvals` queue the sub-router calls. Pass the queue
 * created for the admitted tenant (`createApprovals({ tenant })`).
 */
export interface TenantAdminApprovals {
	list(query?: {
		readonly status?: string;
		readonly subject?: ResourceRef;
		readonly policyId?: string;
		readonly limit?: number;
	}): Promise<readonly unknown[]>;
	approve(input: {
		readonly requestId: string;
		readonly actor: TenantAdminApprovalActor;
		readonly comment?: string;
	}): Promise<unknown>;
	reject(input: {
		readonly requestId: string;
		readonly actor: TenantAdminApprovalActor;
		readonly comment?: string;
	}): Promise<unknown>;
	cancel(input: {
		readonly requestId: string;
		readonly actor: TenantAdminApprovalActor;
	}): Promise<unknown>;
}

export interface TenantAdminHandlerOptions<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly sharing: ResourceSharing<TResources>;
	/**
	 * Mandatory, default-refuse admission. Return the authenticated `{ tenantId, actor }` the
	 * request may administer, or `false`/`null`/`undefined` to refuse (403). A throw also refuses.
	 * It must not read the request body. Never derive the tenant or actor from client input.
	 */
	readonly authorizeAdministration: (
		request: Request,
	) => TenantContext | false | null | undefined | Promise<TenantContext | false | null | undefined>;
	/**
	 * The admitted tenant's Guardrails approval queue. Absent: `guardrails.approvals.*` answer 404
	 * `UNKNOWN_OPERATION`.
	 */
	readonly approvals?: (
		context: TenantContext,
	) => TenantAdminApprovals | undefined | Promise<TenantAdminApprovals | undefined>;
	/** The actor's group principals for approvals, loaded from the same tenant. Default none. */
	readonly approvalPrincipals?: (
		context: TenantContext,
	) => readonly ResourceRef[] | Promise<readonly ResourceRef[]>;
	/** Default "". The operations are served at `${basePath}/v1/<operation>`. */
	readonly basePath?: string;
	/** Default []. Origins whose cross-site requests pass the CSRF check. */
	readonly allowedOrigins?: readonly string[];
	/** Default DEFAULT_MAX_BODY_BYTES, integer 1..1_048_576. */
	readonly maxBodyBytes?: number;
	/** Defaults to console.error. Its own failures, sync or async, are swallowed. */
	readonly onInternalError?: (error: unknown, request: Request) => void;
}

const ORIGIN_MESSAGE = "origins must be serialized origins such as https://app.example.com";

function ownRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: undefined;
}

function onlyKeys(body: Readonly<Record<string, unknown>>, operation: TenantAdminOperation) {
	const allowed = TENANT_ADMIN_OPERATION_KEYS[operation];
	return Object.keys(body).every((key) => allowed.includes(key));
}

function requestIdOf(body: Readonly<Record<string, unknown>>): string | undefined {
	const id = body.requestId;
	return typeof id === "string" && id.length > 0 && id.length <= 512 ? id : undefined;
}

const APPROVAL_STATUSES: readonly string[] = [
	"pending",
	"approved",
	"rejected",
	"cancelled",
	"expired",
];

const boundedString = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max;

/**
 * The `guardrails.approvals.list` filter, checked field by field before the queue sees it: a bad
 * filter is the caller's 400, never the queue's failure.
 */
function approvalsListQuery(
	body: Readonly<Record<string, unknown>>,
): Parameters<TenantAdminApprovals["list"]>[0] | undefined {
	const { status, subject, policyId, limit } = body;
	if (status !== undefined && !(typeof status === "string" && APPROVAL_STATUSES.includes(status)))
		return undefined;
	const ref = subject === undefined ? undefined : ownRecord(subject);
	if (
		subject !== undefined &&
		!(
			ref &&
			Object.keys(ref).length === 2 &&
			boundedString(ref.type, 128) &&
			boundedString(ref.id, 512)
		)
	)
		return undefined;
	if (policyId !== undefined && !boundedString(policyId, 512)) return undefined;
	if (
		limit !== undefined &&
		!(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100)
	)
		return undefined;
	return {
		...(status === undefined ? {} : { status: status as string }),
		...(ref === undefined ? {} : { subject: { type: ref.type as string, id: ref.id as string } }),
		...(policyId === undefined ? {} : { policyId: policyId as string }),
		...(limit === undefined ? {} : { limit: limit as number }),
	};
}

const GOVERNANCE_STATUSES: readonly string[] = [
	"PENDING",
	"APPROVED",
	"REJECTED",
	"APPLIED",
	"VOID",
	"REFUSED",
	"UNAVAILABLE",
	"UNKNOWN_REQUEST",
];

/**
 * Whether the `governance.listRequests` body is one Sharing's own query check accepts. Checked here
 * because Sharing refuses a malformed query with a plain `TypeError`, which a failed `fetch` or an
 * unserializable result also is: past this point a `TypeError` is a fault, not the caller's input.
 */
function governanceListQuery(body: Readonly<Record<string, unknown>>): boolean {
	const { cursor, limit, status, resource } = body;
	if (cursor !== undefined && typeof cursor !== "string") return false;
	if (
		limit !== undefined &&
		limit !== null &&
		!(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100)
	)
		return false;
	if (
		status !== undefined &&
		!(
			Array.isArray(status) &&
			status.length > 0 &&
			status.every((value) => GOVERNANCE_STATUSES.includes(value))
		)
	)
		return false;
	if (resource === undefined) return true;
	const ref = ownRecord(resource);
	return ref !== undefined && boundedString(ref.type, 128) && boundedString(ref.id, 128);
}

function invalid(headers: Headers, message = "Invalid request body"): Response {
	return errorResponse(400, "INVALID_REQUEST", message, headers);
}

function unknown(headers: Headers): Response {
	return errorResponse(404, "UNKNOWN_OPERATION", "Unknown operation", headers);
}

/** A Guardrails refusal: `GuardrailsError` carries a fixed `code`, never request detail. */
function guardrailsCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || error.name !== "GuardrailsError") return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" && /^[A-Z_]{1,64}$/.test(code) ? code : undefined;
}

/** Create the opt-in tenant-admin fetch handler. */
export function createTenantAdminHandler<TResources extends SharingResourceConfigurations>(
	options: TenantAdminHandlerOptions<TResources>,
): (request: Request) => Promise<Response> {
	const sharing = options?.sharing;
	if (typeof sharing?.forTenant !== "function")
		throw new TypeError("sharing must be a ResourceSharing");
	const authorizeAdministration = options.authorizeAdministration;
	if (typeof authorizeAdministration !== "function")
		throw new TypeError("authorizeAdministration is required and must be a function");
	if (options.approvals !== undefined && typeof options.approvals !== "function")
		throw new TypeError("approvals must be a function");
	if (options.approvalPrincipals !== undefined && typeof options.approvalPrincipals !== "function")
		throw new TypeError("approvalPrincipals must be a function");
	const basePath = options.basePath ?? "";
	if (!/^(?:\/[A-Za-z0-9._~-]+)*$/.test(basePath))
		throw new TypeError('basePath must be "" or start with "/" and not end with "/"');
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 1_048_576)
		throw new TypeError("maxBodyBytes must be an integer from 1 to 1048576");
	const allowed = new Set<string>();
	for (const origin of options.allowedOrigins ?? []) {
		let parsed: string;
		try {
			parsed = new URL(origin).origin;
		} catch {
			throw new TypeError(ORIGIN_MESSAGE);
		}
		if (parsed !== origin) throw new TypeError(ORIGIN_MESSAGE);
		allowed.add(origin);
	}
	if (options.onInternalError !== undefined && typeof options.onInternalError !== "function")
		throw new TypeError("onInternalError must be a function");
	const reporter = options.onInternalError ?? defaultReporter;
	const report = (error: unknown, request: Request) => safeReport(reporter, error, request);
	const approvalsFor = options.approvals;
	const principalsFor = options.approvalPrincipals;
	const inspectionEnabled = captureInspectionEnabled(sharing);
	const explainMaxBodyBytes = Math.min(maxBodyBytes, EXPLAIN_MAX_BODY_BYTES);

	/** Default refuse: only a complete context the hook returned admits the request. */
	async function admit(request: Request): Promise<TenantContext | undefined> {
		try {
			const answer = await authorizeAdministration(request);
			if (answer === false || answer === null || answer === undefined) return undefined;
			return authenticatedContext(answer);
		} catch (error) {
			report(error, request);
			return undefined;
		}
	}

	async function explain(request: Request, context: TenantContext, headers: Headers) {
		if (!inspectionEnabled) return inspectionError("NOT_FOUND_OR_DENIED", headers);
		try {
			const body = await readJsonBody(request, explainMaxBodyBytes);
			if (!body.ok) return bodyError(body.failure, explainMaxBodyBytes, headers);
			const decoded = decodeRequestBody("sharing.explain", body.value);
			if (!decoded.ok || !hasOnlyExplainKeys(body.value as Readonly<Record<string, unknown>>))
				return inspectionError("INVALID_REQUEST", headers);
			return explainResponse(
				await sharing.forTenant(context).explain(decoded.input as never),
				headers,
			);
		} catch {
			return inspectionError("INSPECTION_UNAVAILABLE", headers);
		}
	}

	async function dispatch(
		operation: Exclude<TenantAdminOperation, "access.explain">,
		context: TenantContext,
		body: Readonly<Record<string, unknown>>,
		headers: Headers,
	): Promise<Response> {
		const ok = (result: unknown) => jsonResponse(200, toWireJson(result), headers);
		if (operation.startsWith("governance.")) {
			const governance = sharing.forTenant(context).governance;
			if (!governance) return unknown(headers);
			if (operation === "governance.listRequests") {
				if (!governanceListQuery(body)) return invalid(headers);
				return ok(await governance.listRequests(body as never));
			}
			const requestId = requestIdOf(body);
			if (requestId === undefined) return invalid(headers, "requestId is required");
			switch (operation) {
				case "governance.approve":
					return ok(await governance.approve(requestId));
				case "governance.reject":
					return ok(await governance.reject(requestId));
				case "governance.cancel":
					return ok(await governance.cancel(requestId));
				default:
					return ok(await governance.apply(requestId));
			}
		}
		if (operation.startsWith("guardrails.approvals.")) {
			const approvals = approvalsFor ? await approvalsFor(context) : undefined;
			if (!approvals) return unknown(headers);
			if (operation === "guardrails.approvals.list") {
				const query = approvalsListQuery(body);
				if (query === undefined)
					return invalid(
						headers,
						"status, subject, policyId or limit is not a valid approvals filter",
					);
				return ok({ items: await approvals.list(query) });
			}
			const requestId = requestIdOf(body);
			if (requestId === undefined) return invalid(headers, "requestId is required");
			const comment = body.comment;
			if (comment !== undefined && (typeof comment !== "string" || comment.length > 2_000))
				return invalid(headers, "comment must be a string of at most 2000 characters");
			const principals = principalsFor ? await principalsFor(context) : undefined;
			const actor: TenantAdminApprovalActor = {
				subject: context.actor,
				...(principals === undefined ? {} : { principals }),
			};
			const input = { requestId, actor, ...(comment === undefined ? {} : { comment }) };
			switch (operation) {
				case "guardrails.approvals.approve":
					return ok({ request: await approvals.approve(input) });
				case "guardrails.approvals.reject":
					return ok({ request: await approvals.reject(input) });
				default:
					return ok({ request: await approvals.cancel({ requestId, actor }) });
			}
		}
		// access.forPerson
		const tenant = sharing.forTenant(context);
		if (typeof tenant.listSubjectAccess !== "function") return unknown(headers);
		return ok(await tenant.listSubjectAccess(body as never));
	}

	return async (request) => {
		const headers = createResponseHeaders();
		try {
			const url = new URL(request.url);
			const prefix = `${basePath}/v1/`;
			const name = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
			if (!isTenantAdminOperation(name)) return unknown(headers);
			const operation: TenantAdminOperation = name;
			if (request.method !== "POST") {
				headers.set("allow", "POST");
				return errorResponse(405, "METHOD_NOT_ALLOWED", "Use POST", headers);
			}
			if (!csrfAllowed(request, allowed))
				return errorResponse(403, "CSRF", "Cross-site request refused", headers);
			if (!isJsonContentType(request.headers.get("content-type")))
				return errorResponse(
					415,
					"UNSUPPORTED_MEDIA_TYPE",
					"Content-Type must be application/json",
					headers,
				);
			const context = await admit(request);
			if (!context)
				return errorResponse(403, "FORBIDDEN", "Administration not authorized", headers);
			if (operation === "access.explain") return await explain(request, context, headers);
			const read = await readJsonBody(request, maxBodyBytes);
			if (!read.ok) return bodyError(read.failure, maxBodyBytes, headers);
			const body = ownRecord(read.value);
			if (!body || !onlyKeys(body, operation)) return invalid(headers);
			try {
				return await dispatch(operation, context, body, headers);
			} catch (error) {
				if (error instanceof InvalidCursorError)
					return errorResponse(400, "INVALID_CURSOR", "Invalid cursor", headers);
				if (error instanceof AccessibleListingError)
					return errorResponse(400, error.code, error.message, headers);
				const code = guardrailsCode(error);
				if (code) return errorResponse(409, code, "Approval refused", headers);
				throw error;
			}
		} catch (error) {
			report(error, request);
			return errorResponse(500, "INTERNAL", "Internal error", headers);
		}
	};
}
