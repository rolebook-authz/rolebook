import type { ClientAuditEvent } from "@rolebook/client";
import { type SharingKitClient, errorCode } from "./client.js";
import type { SharingResource } from "./scope.js";

/**
 * Audit history for one resource, newest first. `denied` is `NOT_FOUND_OR_DENIED`. A failure to
 * read a later page keeps the events already read and reports `unavailable` with them.
 */
export type SharingAuditState =
	| { readonly status: "loading" }
	| {
			readonly status: "ready";
			readonly events: readonly ClientAuditEvent[];
			readonly nextCursor?: string;
			readonly loadingMore: boolean;
	  }
	| { readonly status: "denied" }
	| {
			readonly status: "unavailable";
			readonly code: string;
			readonly events: readonly ClientAuditEvent[];
	  };

export const AUDIT_LOADING: SharingAuditState = Object.freeze({ status: "loading" });

/** Read one audit page and fold it into the events already read. */
export async function readAuditPage(
	client: SharingKitClient,
	resource: SharingResource,
	limit: number,
	previous: readonly ClientAuditEvent[],
	cursor?: string,
): Promise<SharingAuditState> {
	try {
		const result = await client.auditHistory({
			resource: { type: resource.type, id: resource.id },
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		if (!result.ok) return Object.freeze({ status: "denied" });
		const page = result.page;
		if (page.resource.type !== resource.type || page.resource.id !== resource.id) {
			return Object.freeze({
				status: "unavailable",
				code: "UNEXPECTED_RESPONSE",
				events: previous,
			});
		}
		const events = Object.freeze([...previous, ...page.events]);
		return Object.freeze({
			status: "ready",
			events,
			loadingMore: false,
			...(page.exhausted || page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
		});
	} catch (error) {
		return Object.freeze({ status: "unavailable", code: errorCode(error), events: previous });
	}
}
