/**
 * Creating a document: the application row and its Rolebook ownership commit together, in one
 * `BEGIN IMMEDIATE` transaction on the kit's connection, so there is never an ownerless document.
 * `initializeResourceInTransaction` re-proves the owner's organization membership inside that
 * transaction; if the owner was removed after the request was admitted, nothing commits.
 */
import { randomUUID } from "node:crypto";
import type { SharingKit } from "./sharing.js";

export class DocumentNotCreatedError extends Error {
	override readonly name = "DocumentNotCreatedError";
	constructor(readonly reason: string) {
		super(`Document not created: ${reason}`);
	}
}

export interface CreateDocumentInput {
	readonly organizationId: string;
	readonly ownerId: string;
	readonly title: string;
	readonly body: string;
}

export async function createDocument(
	kit: SharingKit,
	input: CreateDocumentInput,
): Promise<{ readonly id: string }> {
	const id = randomUUID();
	const owner = { type: "user", id: input.ownerId } as const;
	const occurredAt = new Date();
	const adapter = kit.adapters.document;
	await adapter.withLifecycleTransaction(async (transaction) => {
		await transaction.query(
			"INSERT INTO document (organization_id, id, title, body, version, created_by, created_at) VALUES (?, ?, ?, ?, '1', ?, ?)",
			[input.organizationId, id, input.title, input.body, input.ownerId, occurredAt.toISOString()],
		);
		const result = await adapter.initializeResourceInTransaction(transaction, {
			tenantId: input.organizationId,
			resourceId: id,
			owner,
			actor: owner,
			occurredAt,
		});
		// Throwing rolls back the row as well.
		if (result !== "applied") throw new DocumentNotCreatedError(result);
	});
	return { id };
}

/** The fields a client may send. Anything else in the body, such as an owner or tenant, is ignored. */
export function parseDocumentInput(
	value: unknown,
): { readonly title: string; readonly body: string } | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const { title, body } = value as Record<string, unknown>;
	if (typeof title !== "string" || title.trim().length === 0 || title.length > 200)
		return undefined;
	if (body !== undefined && (typeof body !== "string" || body.length > 10_000)) return undefined;
	return { title, body: body ?? "" };
}
