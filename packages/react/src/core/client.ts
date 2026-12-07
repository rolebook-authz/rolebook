import type {
	ClientAccessDescriptionResult,
	ClientAuditHistoryResult,
	WireMutationResult,
	WireResourcePermissionsResult,
} from "@rolebook/client";
import type { SharingCommand, SharingResourceConfigurations } from "@rolebook/sharing";
import type { SharingResource } from "./scope.js";

/**
 * The four `SharingClient` operations the kit uses, and nothing else: `describeAccess`,
 * `permissions`, `execute` and `auditHistory` from `@rolebook/client`. A `SharingClient` built by
 * `createSharingClient()` satisfies it, typed or not. The kit adds no endpoint and no receipt
 * lookup: an outcome it cannot read from these four calls stays unknown.
 */
export interface SharingKitClient {
	describeAccess(input: {
		readonly resource: SharingResource;
	}): Promise<ClientAccessDescriptionResult>;
	permissions(input: {
		readonly resource: SharingResource;
	}): Promise<WireResourcePermissionsResult>;
	auditHistory(input: {
		readonly resource: SharingResource;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<ClientAuditHistoryResult>;
	execute(command: SharingCommand<SharingResourceConfigurations>): Promise<WireMutationResult>;
}

/** A short, non-secret code for a thrown client error: its `code` when it has one, else `NETWORK`. */
export function errorCode(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const code = (error as { readonly code?: unknown }).code;
		if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
	}
	return "NETWORK";
}

/**
 * Server error codes that the Sharing HTTP handler answers before it runs a command: the request
 * was rejected at authentication, CSRF, routing, or body validation. Only these, with a 4xx status
 * and a contract-shaped body, prove a command was not applied. `TIMEOUT`, `UNEXPECTED_RESPONSE`,
 * `INTERNAL`, a 5xx, and any network failure prove nothing.
 */
const PRE_EXECUTION_CODES: ReadonlySet<string> = new Set([
	"INVALID_REQUEST",
	"UNAUTHENTICATED",
	"CSRF",
	"UNKNOWN_OPERATION",
	"METHOD_NOT_ALLOWED",
	"PAYLOAD_TOO_LARGE",
	"UNSUPPORTED_MEDIA_TYPE",
]);

/** Whether a thrown `execute()` error proves the server refused the command without running it. */
export function provesNotApplied(error: unknown): boolean {
	const status = errorStatus(error);
	return (
		status !== undefined &&
		status >= 400 &&
		status < 500 &&
		PRE_EXECUTION_CODES.has(errorCode(error))
	);
}

/** The HTTP status of a thrown `SharingHttpError`, or undefined for any other error. */
export function errorStatus(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	if ((error as { readonly name?: unknown }).name !== "SharingHttpError") return undefined;
	const status = (error as { readonly status?: unknown }).status;
	return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}
