/** Reading and creating documents. */
import type { DatabaseSync } from "node:sqlite";
import type { TenantContext } from "@rolebook/sharing";
import type { DocumentView } from "../shared/document.ts";
import type { createDocumentAdapter, DocumentSharing } from "./sharing.server.ts";

const DOCUMENT_ID = /^[a-z0-9-]{1,64}$/;

/**
 * Authorizes first, then reads the row by organization and ID together. `undefined` covers a
 * malformed ID, a missing document, another organization's document and one the caller may not read,
 * so a caller cannot tell them apart.
 */
export async function readDocument(
	{ database, sharing }: { readonly database: DatabaseSync; readonly sharing: DocumentSharing },
	tenant: TenantContext,
	id: unknown,
): Promise<DocumentView | undefined> {
	if (typeof id !== "string" || !DOCUMENT_ID.test(id)) return undefined;
	const resource = { type: "document", id } as const;
	const access = sharing.forTenant(tenant);
	if (!(await access.authorize({ resource, action: "read" })).allowed) return undefined;
	const manage = await access.authorize({ resource, action: "manage_members" });
	const row = database
		.prepare(
			'SELECT d.id, d.title, d.body, o.name AS organization FROM document d JOIN "organization" o ON o.id = d.organization_id WHERE d.organization_id = ? AND d.id = ?',
		)
		.get(tenant.tenantId, id);
	return (
		row && {
			id: String(row.id),
			title: String(row.title),
			body: String(row.body),
			organization: String(row.organization),
			canManage: manage.allowed,
		}
	);
}

/** Inserts the row and its owner in one transaction, so no document ever exists without an owner. */
export async function createDocument(
	adapter: ReturnType<typeof createDocumentAdapter>,
	input: {
		readonly organizationId: string;
		readonly ownerId: string;
		readonly id: string;
		readonly title: string;
		readonly body: string;
	},
): Promise<void> {
	const owner = { type: "user", id: input.ownerId } as const;
	await adapter.withLifecycleTransaction(async (transaction) => {
		await transaction.query(
			"INSERT INTO document (organization_id, id, title, body, version) VALUES (?, ?, ?, ?, '1')",
			[input.organizationId, input.id, input.title, input.body],
		);
		const result = await adapter.initializeResourceInTransaction(transaction, {
			tenantId: input.organizationId,
			resourceId: input.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		// Throwing rolls back the row as well.
		if (result !== "applied") throw new Error(`Document not created: ${result}`);
	});
}
