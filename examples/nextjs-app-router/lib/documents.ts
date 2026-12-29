/** Reads a document after a check. The records stand in for a database table. */
import "server-only";
import { trustedResource } from "@rolebook/core";
import type { Session } from "./demo-session.ts";
import { authorizer } from "./policy.ts";

/** What the browser may receive. */
export interface DocumentView {
	readonly id: string;
	readonly title: string;
	readonly body: string;
}

/** Two organizations have a document called `atlas`, so a lookup by ID alone finds the wrong one. */
const records: readonly (DocumentView & { readonly tenantId: string })[] = [
	{ tenantId: "harbor", id: "atlas", title: "Harbor atlas", body: "Survey the north pier in May." },
	{ tenantId: "studio", id: "atlas", title: "Atlas launch plan", body: "Review it with design." },
	{ tenantId: "studio", id: "budget", title: "Atlas budget", body: "Hold ten percent in reserve." },
	{ tenantId: "harbor", id: "permits", title: "Harbor permits", body: "Renew them in October." },
];

/**
 * `undefined` covers a missing document, another tenant's document and one this person may not read,
 * so the caller cannot tell them apart.
 */
export function readDocument(session: Session | undefined, id: unknown): DocumentView | undefined {
	if (session === undefined) return undefined;
	const { tenantId, subject, assignments } = session;
	// WHERE tenant_id = $1 AND id = $2
	const record = records.find((row) => row.tenantId === tenantId && row.id === id);
	if (record === undefined) return undefined;
	const resource = trustedResource({ type: "document", id: record.id }, [
		{ type: "organization", id: record.tenantId },
	]);
	const decision = authorizer
		.bind({ subject, assignments })
		.check({ permission: "document:read", resource });
	if (!decision.allowed) return undefined;
	return { id: record.id, title: record.title, body: record.body };
}
