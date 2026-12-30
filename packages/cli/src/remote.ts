import {
	AccessibleListingError,
	AccessListingUnavailableError,
	AuditHistoryError,
	AuditUnavailableError,
	type ClientAccessDescriptionResult,
	type ClientDetailedAccessDescription,
	createSharingClient,
	HierarchyUnavailableError,
	InvalidCursorError,
	type SharingClient,
	SharingHttpError,
} from "@rolebook/client";
import type { InheritedAccessMember, SharingResourceConfigurations } from "@rolebook/sharing";
import type { ServerConfig } from "./config.js";
import { CliError } from "./io.js";
import type { Ref } from "./refs.js";
import { checkedDescription } from "./verify.js";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * The typed client for the configured server. The credential headers are fixed here, from the
 * configuration; no caller can add, remove or replace one.
 */
export function client(config: ServerConfig, fetchImpl?: Fetch): Client {
	const headers = { ...config.headers };
	return createSharingClient({
		baseUrl: config.baseUrl,
		headers: () => headers,
		timeoutMs: config.timeoutMs,
		credentials: "omit",
		...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
	});
}

export type Client = SharingClient<SharingResourceConfigurations>;

/** Keep the existing direct fields at access.* and add a separate list for ancestor rows. */
export type DescriptionResult =
	| Extract<ClientAccessDescriptionResult, { ok: false }>
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: ClientDetailedAccessDescription & {
				readonly inherited?: readonly InheritedAccessMember[];
			};
	  };

/** Old handlers return UNKNOWN_OPERATION. A router without the route can return its own 404. */
export function isUnsupportedOperation(error: unknown): boolean {
	return (
		error instanceof SharingHttpError &&
		error.status === 404 &&
		(error.code === "UNKNOWN_OPERATION" || error.code === "UNEXPECTED_RESPONSE")
	);
}

/** Negotiate missing reads in order. A denial or a failure of the last read is final. */
export async function describeAccess(sharing: Client, resource: Ref): Promise<DescriptionResult> {
	for (const method of ["describeAccessDetails", "describeInheritedAccess"] as const) {
		try {
			const result = await sharing[method]({ resource });
			if (!result.ok) return result;
			const { direct, inherited } = result.access;
			return checkedDescription(
				{
					ok: true,
					code: result.code,
					access: inherited.length === 0 ? direct : { ...direct, inherited },
				},
				resource,
			);
		} catch (error) {
			if (isUnsupportedOperation(error)) continue;
			throw remoteFailure(error);
		}
	}
	return checkedDescription(await call(() => sharing.describeAccess({ resource })), resource);
}

/** A code from the server, shown only when it is a plain upper-case identifier. */
function code(value: string): string {
	return /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : "UNKNOWN";
}

/**
 * A failed call as a short, safe `CliError`. The message is written here, from the status and the
 * validated code: no text the server or a gateway sent is repeated, so a server that echoes a
 * request header cannot put a credential, or a control sequence, into the output.
 */
export function remoteFailure(error: unknown): CliError {
	if (error instanceof CliError) return error;
	if (error instanceof SharingHttpError) {
		if (error.code === "TIMEOUT") {
			return new CliError("UNREACHABLE", "The Rolebook server did not answer in time");
		}
		if (error.status === 401) {
			return new CliError(
				"UNAUTHENTICATED",
				"The Rolebook server did not accept the configured credentials (HTTP 401)",
			);
		}
		if (error.status === 403 && error.code === "CSRF") {
			return new CliError("FORBIDDEN", "The Rolebook server refused the request as cross-site");
		}
		if (error.code === "UNEXPECTED_RESPONSE") {
			return new CliError(
				"UNEXPECTED_RESPONSE",
				`The configured URL did not answer as a Rolebook Sharing API (HTTP ${error.status})`,
			);
		}
		const shown = code(error.code);
		return new CliError(
			shown,
			`The Rolebook server refused the request (HTTP ${error.status}, ${shown})`,
		);
	}
	if (error instanceof AuditUnavailableError) {
		return new CliError(
			error.code,
			"The Rolebook server's decision audit is unavailable (AUDIT_UNAVAILABLE)",
		);
	}
	if (
		error instanceof AccessibleListingError ||
		error instanceof AuditHistoryError ||
		error instanceof InvalidCursorError
	) {
		return new CliError(
			error.code,
			`The Rolebook server refused the request (${code(error.code)})`,
		);
	}
	if (
		error instanceof AccessListingUnavailableError ||
		error instanceof HierarchyUnavailableError
	) {
		return new CliError(
			error.code,
			`The Rolebook server could not answer right now (${code(error.code)}: ${code(error.reason.toUpperCase())})`,
		);
	}
	return new CliError("UNREACHABLE", "Could not reach the Rolebook server");
}

/** Runs one call, turning every failure into a `CliError`. */
export async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		throw remoteFailure(error);
	}
}
