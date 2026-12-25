/**
 * The authenticated, decoded Sharing-operation response core, shared by `createSharingHandler` and
 * the public `@rolebook/server/core` entry. Internal: not a package export. Callers pass values that
 * were already validated (the handler by its own option checks, `createSharingCore` by the same
 * checks), so nothing here reads an option object.
 */
import {
	decodeRequestBody,
	isValidResult,
	SCHEMAS,
	type SharingOperation,
	serializeResult,
	WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
	WIRE_HIERARCHY_UNAVAILABLE_REASONS,
	type WireAccessListingUnavailableReason,
	type WireHierarchyUnavailableReason,
	type WireIssue,
} from "@rolebook/http";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	AuditHistoryError,
	HierarchyUnavailableError,
	InvalidCursorError,
	PolicyUnavailableError,
	AuditUnavailableError,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantContext,
	type TenantSharing,
	validOpaqueId,
} from "@rolebook/sharing";
import { safeReport } from "@rolebook/sharing/internal/delegation";
import { type JsonBodyFailure, readJsonBody } from "./body.js";
import { isDelegatedOperation, type DelegatedDispatchHandler } from "./delegated.js";
import {
	EXPLAIN_MAX_BODY_BYTES,
	explainResponse,
	hasOnlyExplainKeys,
	inspectionError,
} from "./inspection.js";
import { errorResponse, jsonResponse } from "./respond.js";

/** One admitted, authenticated Sharing operation. `headers` is a fresh object owned by the call. */
export interface SharingOperationInput {
	operation: SharingOperation;
	request: Request;
	context: TenantContext;
	headers: Headers;
}

export interface SharingCore {
	readonly inspectionEnabled: boolean;
	readonly maxBodyBytes: number;
	/** Never rejects: every failure is a response. */
	run(input: SharingOperationInput): Promise<Response>;
}

export function defaultReporter(error: unknown): void {
	console.error(error);
}

async function runOperation<TResources extends SharingResourceConfigurations>(
	operation: Exclude<SharingOperation, "sharing.explain">,
	tenant: TenantSharing<TResources>,
	input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
	switch (operation) {
		case "sharing.authorize":
			return tenant.authorize(input as never);
		case "sharing.permissions":
			return tenant.permissions(input as never);
		case "sharing.describeInheritedAccess":
		case "sharing.describeAccessDetails":
		case "sharing.describeAccess":
			return tenant.describeAccess(input as never);
		case "sharing.listAccessible":
			return tenant.listAccessible(input as never);
		case "sharing.auditHistory":
			return tenant.auditHistory(input as never);
		case "sharing.execute":
			return tenant.execute(input.command as never);
		case "sharing.executeIfUnchanged":
			// The library checks the precondition in the commit. `commandInputIssue` refused a body
			// without one and `run` a tenant without `conditionalExecution`: never unconditional.
			return tenant.execute(
				Object.fromEntries([
					...Object.entries(input.command as Readonly<Record<string, unknown>>),
					["expectedSharingRevision", input.expectedSharingRevision],
				]) as never,
			);
	}
}

const PRECONDITION_KEY = "expectedSharingRevision";

/**
 * The transport refusal of a command body whose precondition is missing or misplaced.
 * `sharing.execute` must carry no precondition, inside its command or beside it: an older server
 * ignores either, so honouring one here would let a client believe a precondition holds where it
 * does not, and decoding drops a top-level one, which would apply the command unconditionally.
 * `sharing.executeIfUnchanged` must carry exactly one, beside a command object.
 */
/** The fields each command declares on the wire, from the schema the OpenAPI document publishes. */
const COMMAND_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	Object.values(SCHEMAS as Readonly<Record<string, unknown>>).flatMap((schema) => {
		const properties = (schema as { readonly properties?: Readonly<Record<string, unknown>> })
			.properties;
		const kind = (properties?.kind as { readonly const?: unknown } | undefined)?.const;
		return typeof kind === "string" && properties !== undefined
			? [[kind, new Set(Object.keys(properties))] as const]
			: [];
	}),
);

/**
 * A field the command's schema does not declare. A restricting field under a misspelled or newer
 * name (`expires_at`, `membershipExpiresAT`) would otherwise be dropped and the broader command
 * applied, so it is refused. A kind this server does not know is left to the library.
 */
function undeclaredCommandField(command: object): string | undefined {
	const kind = (command as { readonly kind?: unknown }).kind;
	const declared = typeof kind === "string" ? COMMAND_FIELDS.get(kind) : undefined;
	if (declared === undefined) return undefined;
	return Object.keys(command).find((key) => !declared.has(key));
}

function commandInputIssue(
	operation: SharingOperation,
	body: Readonly<Record<string, unknown>>,
	input: Readonly<Record<string, unknown>>,
): WireIssue | undefined {
	if (operation !== "sharing.execute" && operation !== "sharing.executeIfUnchanged")
		return undefined;
	const command = input.command;
	const plain = typeof command === "object" && command !== null && !Array.isArray(command);
	if (plain && Object.hasOwn(command, PRECONDITION_KEY))
		return {
			path: `command.${PRECONDITION_KEY}`,
			message:
				operation === "sharing.execute"
					? "use sharing.executeIfUnchanged for a command with a sharing-revision precondition"
					: "send expectedSharingRevision beside the command, not inside it",
		};
	const undeclared = plain ? undeclaredCommandField(command) : undefined;
	if (undeclared !== undefined)
		return { path: `command.${undeclared}`, message: "is not a field of this command" };
	if (operation === "sharing.execute")
		return Object.hasOwn(body, PRECONDITION_KEY)
			? {
					path: PRECONDITION_KEY,
					message:
						"use sharing.executeIfUnchanged for a command with a sharing-revision precondition",
				}
			: undefined;
	if (!plain) return { path: "command", message: "must be a command object" };
	if (!Object.hasOwn(input, PRECONDITION_KEY))
		return { path: PRECONDITION_KEY, message: "is required" };
	return undefined;
}

/**
 * Whether a tenant declares that its `execute` honours `expectedSharingRevision`. Read once; a
 * missing flag, any other value, or a getter that throws is no.
 */
function executesConditionally(tenant: object): boolean {
	try {
		return (tenant as { readonly conditionalExecution?: unknown }).conditionalExecution === true;
	} catch {
		return false;
	}
}

/** One own data property of `value`, or undefined: never an inherited key and never a getter. */
function ownValue(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * The authenticated context, captured once as frozen data, or undefined when the host's session
 * lookup produced anything but an object with a valid `tenantId` and `actor` (`null`, `{}`, an empty
 * tenant, an actor without a type or id). Such a value is no authentication: it is answered 401,
 * never coerced into an empty tenant and actor that the library would then decide for.
 */
export function authenticatedContext(value: unknown): TenantContext | undefined {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const tenantId = ownValue(value, "tenantId");
		const actor = ownValue(value, "actor");
		if (!validOpaqueId(tenantId)) return undefined;
		if (typeof actor !== "object" || actor === null || Array.isArray(actor)) return undefined;
		const type = ownValue(actor, "type");
		const id = ownValue(actor, "id");
		if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
		return Object.freeze({ tenantId, actor: Object.freeze({ type, id }) });
	} catch {
		// A proxy whose traps throw is not a context either.
		return undefined;
	}
}

/** The existing transport response for a body that cannot be read as JSON. */
export function bodyError(failure: JsonBodyFailure, limit: number, headers: Headers): Response {
	if (failure === "too-large")
		return errorResponse(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes`, headers);
	return errorResponse(
		400,
		"INVALID_REQUEST",
		failure === "utf8" ? "Request body is not valid UTF-8" : "Request body is not valid JSON",
		headers,
	);
}

/** True only for a root whose `inspectionEnabled` reads as exactly `true`. */
export function captureInspectionEnabled(sharing: {
	readonly inspectionEnabled?: boolean;
}): boolean {
	try {
		return sharing.inspectionEnabled === true;
	} catch {
		return false;
	}
}

/** Whether a `describeAccess` answer carries the inherited section the wire cannot represent. */
function describesInheritedAccess(result: unknown): boolean {
	const access = (result as { readonly access?: unknown } | null)?.access;
	return (
		typeof access === "object" &&
		access !== null &&
		Object.hasOwn(access, "inherited") &&
		(access as { readonly inherited?: unknown }).inherited !== undefined
	);
}

/**
 * Whether a storage adapter's bounded retries ended on a PostgreSQL serialization failure or
 * deadlock, on the error or its causes (an ORM executor wraps the driver's). The transaction rolled
 * back, so nothing was written. A COMMIT whose outcome is unknown is never one.
 */
function serializationConflict(error: unknown): boolean {
	const seen = new Set<object>();
	let current = error;
	try {
		while (typeof current === "object" && current !== null && !seen.has(current)) {
			if (seen.size > 8) return false;
			seen.add(current);
			const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
			if (code === "COMMIT_OUTCOME_UNKNOWN") return false;
			if (code === "40001" || code === "40P01") return true;
			current = cause;
		}
	} catch {
		// An unreadable error proves nothing.
	}
	return false;
}

function domainError(
	error: unknown,
	operation: string,
):
	| {
			code: string;
			message: string;
			report: boolean;
			status?: number;
			reason?: WireAccessListingUnavailableReason | WireHierarchyUnavailableReason;
	  }
	| undefined {
	// A strict listing that could not read one consistent page (ROLEBOOK-33): a typed, expected
	// refusal, never an internal fault. The reason is allowlisted; the message is fixed, so nothing
	// the error carries reaches the wire. Only `sharing.listAccessible` declares this 503: the same
	// error thrown by any other operation is unexpected there and stays a reported 500.
	if (operation === "sharing.listAccessible" && error instanceof AccessListingUnavailableError) {
		// Read `reason` exactly once: the value checked is the value sent, whatever a getter on a
		// caller-built error does. A reason that cannot be read, or is not allowlisted, falls
		// through to the reported 500.
		let reason: unknown;
		try {
			reason = error.reason;
		} catch {
			return undefined;
		}
		if ((WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS as readonly unknown[]).includes(reason))
			return {
				code: "ACCESS_LISTING_UNAVAILABLE",
				message: "Access listing unavailable",
				report: false,
				status: 503,
				reason: reason as WireAccessListingUnavailableReason,
			};
	}
	// R6 §7: tenant-level hierarchy unavailability from any sharing operation is a typed, expected
	// 503 with an allowlisted reason and a fixed message. `reason` is read exactly once; an
	// unreadable or unlisted reason falls through to the reported 500.
	if (error instanceof HierarchyUnavailableError) {
		let reason: unknown;
		try {
			reason = error.reason;
		} catch {
			return undefined;
		}
		if ((WIRE_HIERARCHY_UNAVAILABLE_REASONS as readonly unknown[]).includes(reason))
			return {
				code: "HIERARCHY_UNAVAILABLE",
				message: "Hierarchy unavailable",
				report: false,
				status: 503,
				reason: reason as WireHierarchyUnavailableReason,
			};
		return undefined;
	}
	// A policy-store outage (the active policy or the tenant's custom roles cannot be loaded) is a
	// typed, expected 503 like its sibling unavailabilities, never a reported 500. The message is
	// fixed and no reason crosses the wire, so nothing about the store reaches a caller.
	if (error instanceof AuditUnavailableError)
		return {
			code: "AUDIT_UNAVAILABLE",
			message: "Decision audit unavailable",
			report: false,
			status: 503,
		};
	if (error instanceof PolicyUnavailableError)
		return {
			code: "POLICY_UNAVAILABLE",
			message: "Policy unavailable",
			report: false,
			status: 503,
		};
	if (error instanceof InvalidCursorError) {
		return { code: error.code, message: error.message, report: false };
	}
	if (error instanceof AccessibleListingError) {
		return {
			code: error.code,
			message: error.message,
			report: error.code === "TOO_MANY_ASSIGNMENTS",
		};
	}
	if (error instanceof AuditHistoryError)
		return { code: error.code, message: error.message, report: false };
	// Contention that outlasted the adapter's retries: the retryable 503 a tenant with a hierarchy
	// already gets for the same cause.
	if (serializationConflict(error))
		return {
			code: "HIERARCHY_UNAVAILABLE",
			message: "Hierarchy unavailable",
			report: false,
			status: 503,
			reason: "serialization_conflict",
		};
	return undefined;
}

/**
 * The core over already-validated values. Reads `sharing.inspectionEnabled` once, here; the
 * reporter is called through a wrapper that ignores its own throw or rejected promise.
 */
export function buildSharingCore<TResources extends SharingResourceConfigurations>(
	sharing: ResourceSharing<TResources>,
	maxBodyBytes: number,
	reporter: (error: unknown, request: Request) => void,
	delegatedDispatch?: DelegatedDispatchHandler,
): SharingCore {
	if (delegatedDispatch !== undefined && typeof delegatedDispatch !== "function")
		throw new TypeError("Invalid delegatedDispatch");
	const report = (error: unknown, request: Request) => safeReport(reporter, error, request);

	// The root's inspection capability, read once: absent, false, or anything but `true` (including
	// a getter that throws) is disabled, and nothing the root does later can enable it.
	const inspectionEnabled = captureInspectionEnabled(sharing);
	const explainMaxBodyBytes = Math.min(maxBodyBytes, EXPLAIN_MAX_BODY_BYTES);

	/**
	 * `sharing.explain` after the request was admitted and authenticated. Disabled is the private
	 * 404 before the body is touched. Otherwise every outcome is a fixed response, and every throw
	 * is the fixed 503: nothing is reported, and no exception text reaches the response.
	 */
	async function explain(
		request: Request,
		context: TenantContext,
		headers: Headers,
	): Promise<Response> {
		if (!inspectionEnabled) return inspectionError("NOT_FOUND_OR_DENIED", headers);
		try {
			const body = await readJsonBody(request, explainMaxBodyBytes);
			if (!body.ok) return bodyError(body.failure, explainMaxBodyBytes, headers);
			const decoded = decodeRequestBody("sharing.explain", body.value);
			// decodeRequestBody accepts only a plain JSON object, whose keys are then checked whole.
			if (!decoded.ok || !hasOnlyExplainKeys(body.value as Readonly<Record<string, unknown>>))
				return inspectionError("INVALID_REQUEST", headers);
			const result: unknown = await sharing.forTenant(context).explain(decoded.input as never);
			return explainResponse(result, headers);
		} catch {
			return inspectionError("INSPECTION_UNAVAILABLE", headers);
		}
	}

	async function run({ operation, request, context: supplied, headers }: SharingOperationInput) {
		try {
			const context = authenticatedContext(supplied);
			if (context === undefined)
				return errorResponse(401, "UNAUTHENTICATED", "No authenticated tenant context", headers);
			if (isDelegatedOperation(operation) && !delegatedDispatch)
				return errorResponse(404, "UNKNOWN_OPERATION", "Unknown operation", headers);
			if (operation === "sharing.explain") return await explain(request, context, headers);
			const body = await readJsonBody(request, maxBodyBytes);
			if (!body.ok) return bodyError(body.failure, maxBodyBytes, headers);
			const decoded = decodeRequestBody(operation, body.value);
			if (!decoded.ok) {
				return errorResponse(
					400,
					"INVALID_REQUEST",
					"Request body must be a JSON object",
					headers,
					decoded.issues as readonly WireIssue[],
				);
			}
			const issue = commandInputIssue(
				operation,
				body.value as Readonly<Record<string, unknown>>,
				decoded.input,
			);
			if (issue !== undefined)
				return errorResponse(400, "INVALID_REQUEST", "Invalid command request", headers, [issue]);
			if (isDelegatedOperation(operation) && delegatedDispatch) {
				const answer = serializeResult(
					operation,
					await delegatedDispatch(operation, context, decoded.input, (error) =>
						report(error, request),
					),
					decoded.input,
				);
				if (!isValidResult(operation, answer)) throw new TypeError("Invalid delegated response");
				return jsonResponse(200, answer, headers);
			}
			let result: unknown;
			try {
				const tenant = sharing.forTenant(context);
				// A tenant that predates the precondition would ignore it and apply the command
				// unconditionally: it is never called, and answers as a server without the operation.
				if (operation === "sharing.executeIfUnchanged" && !executesConditionally(tenant))
					return errorResponse(404, "UNKNOWN_OPERATION", "Unknown operation", headers);
				result = await runOperation(operation, tenant, decoded.input);
				// sharing.inheritance/1: the describe wire has no inherited section, and its schema is
				// closed, so adding one would break strict older clients. An inherited description is
				// refused exactly as before inherited reads were public (503 HIERARCHY_UNAVAILABLE,
				// reason `enrolled`), never served as a member list missing its inherited members.
				if (operation === "sharing.describeAccess" && describesInheritedAccess(result))
					throw new HierarchyUnavailableError("enrolled");
			} catch (error) {
				const mapped = domainError(error, operation);
				if (mapped) {
					if (mapped.report) report(error, request);
					return errorResponse(
						mapped.status ?? 400,
						mapped.code,
						mapped.message,
						headers,
						undefined,
						mapped.reason,
					);
				}
				throw error;
			}
			const payload = serializeResult(operation, result, decoded.input);
			return jsonResponse(200, payload, headers);
		} catch (error) {
			// A request named sharing.explain is never reported (its own failures are already fixed
			// responses); every other unexpected failure is reported, then the generic 500.
			if (operation !== "sharing.explain") report(error, request);
			return errorResponse(500, "INTERNAL", "Internal error", headers);
		}
	}

	return Object.freeze({ inspectionEnabled, maxBodyBytes, run });
}
