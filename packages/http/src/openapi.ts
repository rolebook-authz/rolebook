import { SHARING_OPERATIONS } from "./operations.js";
import { SCHEMAS } from "./schemas.js";
import { REQUEST_SCHEMA_NAMES, RESULT_SCHEMA_NAMES } from "./validate.js";

function ref(name: string) {
	return { $ref: `#/components/schemas/${name}` };
}

const ERROR_RESPONSES = {
	"400": "The request body is invalid, or a listing, audit, or cursor check failed.",
	"401": "No authenticated tenant context.",
	"403": "Cross-site request refused.",
	"404": "Unknown operation.",
	"405": "Method not allowed.",
	"413": "Request body exceeds the configured limit.",
	"415": "Content-Type must be application/json.",
	"500": "Internal error.",
} as const;

const HIERARCHY_UNAVAILABLE_RESPONSE =
	"The tenant's hierarchy state cannot be used (lifecycle, profile/codec, evidence or budget): HIERARCHY_UNAVAILABLE with its allowlisted `reason`. Nothing is decided, listed or applied; never retried silently. A mutation's ordinary domain rejection is the 200 result instead.";

const POLICY_UNAVAILABLE_RESPONSE =
	"The active policy or the tenant's custom roles cannot be loaded (the policy store is unreachable, stale or invalid): POLICY_UNAVAILABLE, with a fixed message and no reason. Nothing is decided, listed or applied; a later request may succeed. sharing.execute and sharing.executeIfUnchanged report the same cause as their 200 result { ok: false, code: POLICY_UNAVAILABLE } instead.";

function errorResponse(description: string, schema: Record<string, unknown> = ref("Error")) {
	return {
		description,
		content: { "application/json": { schema } },
	};
}

/**
 * `sharing.explain` answers its own failures with fixed bodies and statuses, and keeps the
 * transport's 401, 403, 405, 413, 415, and 500. There is no unknown-operation 404 on its path.
 */
function explainResponses(): Record<string, unknown> {
	return {
		"200": {
			description:
				"The current-state explanation, for an inspector allowed the configured inspection permission. Every response of this operation is sent with Cache-Control: no-store.",
			content: { "application/json": { schema: ref(RESULT_SCHEMA_NAMES["sharing.explain"]) } },
		},
		"400": errorResponse(
			"The body is not exactly the explain input (the fixed INVALID_REQUEST body), or is not UTF-8 or not JSON (the ordinary transport error).",
			{ anyOf: [ref("ExplainInvalidRequest"), ref("Error")] },
		),
		"401": errorResponse(ERROR_RESPONSES["401"]),
		"403": errorResponse(ERROR_RESPONSES["403"]),
		"404": errorResponse(
			"Inspection is disabled, the resource is missing or hidden, the inspector is denied, or the target is unavailable. One fixed body for all of them.",
			ref("ExplainNotFoundOrDenied"),
		),
		"405": errorResponse(ERROR_RESPONSES["405"]),
		"413": errorResponse(
			"Request body exceeds 8 KiB, or the configured limit when that is smaller.",
		),
		"415": errorResponse(ERROR_RESPONSES["415"]),
		"429": errorResponse("Inspection is rate limited.", ref("ExplainRateLimited")),
		"500": errorResponse(ERROR_RESPONSES["500"]),
		"503": errorResponse(
			"Inspection could not be completed or audited. Do not retry automatically.",
			ref("ExplainUnavailable"),
		),
	};
}

export function openApiDocument(): Record<string, unknown> {
	const paths: Record<string, unknown> = {};
	for (const operation of SHARING_OPERATIONS) {
		let responses: Record<string, unknown> = {
			"200": {
				description: "Domain outcome. The status does not reveal whether a resource exists.",
				content: { "application/json": { schema: ref(RESULT_SCHEMA_NAMES[operation]) } },
			},
		};
		for (const [status, description] of Object.entries(ERROR_RESPONSES)) {
			responses[status] = errorResponse(description);
		}
		// R6 §7 / C0-1 (closure F2): every normal sharing operation answers a THROWN tenant-level
		// hierarchy unavailability as the typed 503 with its allowlisted reason; an ordinary domain
		// rejection stays the 200 result. Listing adds its own consistent-snapshot refusal; explain
		// keeps its separate inspection response model (replaced below).
		// A policy-store outage is the typed 503 POLICY_UNAVAILABLE (no reason), never a 500.
		responses["503"] = errorResponse(
			`${HIERARCHY_UNAVAILABLE_RESPONSE} Or: ${POLICY_UNAVAILABLE_RESPONSE}`,
		);
		if (operation === "sharing.authorize")
			responses["503"] = errorResponse(
				`${HIERARCHY_UNAVAILABLE_RESPONSE} Or: ${POLICY_UNAVAILABLE_RESPONSE} Strict decision evidence failure returns AUDIT_UNAVAILABLE with the message Decision audit unavailable.`,
			);
		if (operation === "sharing.listAccessible")
			responses["503"] = errorResponse(
				`The listing could not establish one consistent snapshot: ACCESS_LISTING_UNAVAILABLE with a \`reason\` (capability_missing, identity_evidence_missing, policy_evidence_missing and unrepresentable_identity are configuration or evidence problems; expiry_crossed, session_expired, snapshot_unavailable and changed may succeed on a later request). No page, partial page or weaker page is returned. Or: ${HIERARCHY_UNAVAILABLE_RESPONSE} Or: ${POLICY_UNAVAILABLE_RESPONSE}`,
			);
		// A newer server whose sharing runtime does not declare `conditionalExecution` answers exactly
		// as an older server without the operation: the precondition is never dropped.
		if (operation === "sharing.executeIfUnchanged")
			responses["404"] = errorResponse(
				"UNKNOWN_OPERATION: the server does not have this operation, or its sharing runtime does not declare conditionalExecution (a runtime that would ignore expectedSharingRevision). Sent after authentication and the body checks; the runtime is never called and nothing is applied.",
			);
		if (operation.startsWith("sharing.delegated.")) {
			delete responses["503"];
			responses["404"] = errorResponse(
				"UNKNOWN_OPERATION when delegated dispatch is unavailable on this server.",
			);
			responses["400"] = errorResponse(
				"Request must match the complete, closed delegated operation schema.",
			);
		}
		if (operation === "sharing.explain") responses = explainResponses();
		paths[`/v1/${operation}`] = {
			post: {
				operationId: operation,
				requestBody: {
					required: true,
					content: { "application/json": { schema: ref(REQUEST_SCHEMA_NAMES[operation]) } },
				},
				responses,
			},
		};
	}
	return {
		openapi: "3.1.0",
		info: {
			title: "Rolebook Sharing API",
			version: "1.0.0",
			description:
				"Tenant and actor come from the server session, not the request body. A domain outcome is HTTP 200, so the status code does not reveal whether a resource exists. These schemas describe valid input, but the server forwards field values unchanged to Rolebook Sharing, which answers most malformed values with 200 domain codes. The exceptions, returned as HTTP 400, are invalid listing and audit limits, unknown resource types and actions, too many assignments, and cursors that do not open. Every direct Sharing operation except sharing.explain answers HTTP 503 HIERARCHY_UNAVAILABLE, with an allowlisted reason, when the tenant's hierarchy state cannot be used; nothing is decided, listed or applied. It answers HTTP 503 POLICY_UNAVAILABLE, an ordinary error with no reason, when the active policy or the tenant's custom roles cannot be loaded from the policy store. sharing.listAccessible also answers HTTP 503 ACCESS_LISTING_UNAVAILABLE, with its own reason, when it cannot read a consistent page. An error body therefore has one of three shapes: an ordinary error (no reason), ACCESS_LISTING_UNAVAILABLE with its required reason, or HIERARCHY_UNAVAILABLE with its required allowlisted reason. sharing.executeIfUnchanged applies a command only while the resource's sharing revision is still the expectedSharingRevision sent beside it, checked in the same commit; it answers SHARING_REVISION_CHANGED otherwise. A server that predates it, and a newer server whose sharing runtime does not declare the conditionalExecution capability, answer 404 UNKNOWN_OPERATION without applying anything. sharing.execute refuses a command that carries expectedSharingRevision with HTTP 400, so a precondition is never silently dropped. Delegated operations accept only their closed request schemas. Delegated checks, grant operations and outcome recovery report authority unavailability in their 200 result. sharing.explain is a privileged inspection, disabled unless the server's sharing instance is configured for it, that rejects unknown body keys and answers its failures with fixed bodies, HTTP 400, 404, 429, and 503, where one identical 404 covers a disabled feature, a missing or hidden resource, a denied inspector, and an unavailable target.",
		},
		paths,
		components: { schemas: SCHEMAS },
	};
}
