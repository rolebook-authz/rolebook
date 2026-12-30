import type {
	ClientAccessDescriptionResult,
	ClientAccessMember,
	ClientAuditHistoryResult,
	ClientInheritedAccessDescriptionResult,
	ClientOwnership,
	ClientPendingInvitation,
	WireMutationResult,
	WireResourcePermissionsResult,
} from "@rolebook/client";
import type {
	InheritedAccessMember,
	ResourceKey,
	SharingCommand,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import type { SharingResource } from "./scope.js";

/**
 * A direct member as the details read reports it: the ordinary member, able to carry the
 * literal `roleUnavailable: true` (absent for an available role). Spelled from the client
 * types released in Client 1.0.0 on purpose: the declared peer range is `^1.0.0`, and
 * naming the newer detailed client types here would make this package's declarations fail
 * to load for a consumer still on the released peer. The shapes are identical, so a current
 * client's detailed answers satisfy them structurally.
 */
export type SharingKitDetailedAccessMember<TRole extends string = string> =
	ClientAccessMember<TRole> & { readonly roleUnavailable?: true };

/** A pending invitation as the details read reports it; see `SharingKitDetailedAccessMember`. */
export type SharingKitDetailedPendingInvitation<TRole extends string = string> =
	ClientPendingInvitation<TRole> & { readonly roleUnavailable?: true };

/** The direct description the details read returns; see `SharingKitDetailedAccessMember`. */
export interface SharingKitDetailedAccessDescription<
	TRole extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly owner: ClientOwnership;
	readonly members: readonly SharingKitDetailedAccessMember<TRole>[];
	readonly invitations?: readonly SharingKitDetailedPendingInvitation<TRole>[];
}

/** The details read's answer: the direct description and inherited rows in one result. */
export type SharingKitAccessDescriptionDetailsResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: {
				readonly direct: SharingKitDetailedAccessDescription<TRole, TType>;
				readonly inherited: readonly InheritedAccessMember[];
			};
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

/**
 * The `SharingClient` operations the kit uses, and nothing else: `describeAccess`, `permissions`,
 * `execute` and `auditHistory` from `@rolebook/client`, plus the two optional description reads.
 * A `SharingClient` built by `createSharingClient()` satisfies it, typed or not; a client
 * implementing only the original four methods still satisfies it. The kit adds no endpoint and
 * no receipt lookup: an outcome it cannot read from these calls stays unknown.
 */
export interface SharingKitClient {
	describeAccess(input: {
		readonly resource: SharingResource;
	}): Promise<ClientAccessDescriptionResult>;
	/**
	 * The direct description and inherited rows in one answer, with direct members and pending
	 * invitations able to carry `roleUnavailable: true`. Preferred when present; an old server's
	 * typed 404 falls back to the next description read.
	 */
	describeAccessDetails?(input: {
		readonly resource: SharingResource;
	}): Promise<SharingKitAccessDescriptionDetailsResult>;
	/** The direct description and inherited rows in one answer. Preferred after the details read. */
	describeInheritedAccess?(input: {
		readonly resource: SharingResource;
	}): Promise<ClientInheritedAccessDescriptionResult>;
	permissions(input: {
		readonly resource: SharingResource;
	}): Promise<WireResourcePermissionsResult>;
	/** A scoped adapter can resume an access read it refused locally once that same view reopens. */
	retryInterruptedAccess?(error: unknown, retry: () => void): void;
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
