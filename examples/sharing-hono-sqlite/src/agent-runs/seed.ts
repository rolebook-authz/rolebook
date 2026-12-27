/** Seed data for agent runs: a folder, its pages, and an agent of one organization. */
import { randomBytes, randomUUID } from "node:crypto";
import { withImmediateRetry } from "@rolebook/sharing-sqlite";
import { secretDigest } from "./jobs.js";
import type { AgentStack } from "./stack.js";

export async function createFolder(
	stack: AgentStack,
	organizationId: string,
	name: string,
): Promise<string> {
	const id = randomUUID();
	await withImmediateRetry(stack.executor, (tx) =>
		tx.query("INSERT INTO folder (organization_id, id, name, incarnation) VALUES (?, ?, ?, ?)", [
			organizationId,
			id,
			name,
			randomUUID(),
		]),
	);
	return id;
}

/** The page and its ownership commit together, as a document's do. */
export async function createPage(
	stack: AgentStack,
	input: {
		readonly organizationId: string;
		readonly folderId: string;
		readonly ownerId: string;
		readonly title: string;
	},
): Promise<string> {
	const id = randomUUID();
	const owner = { type: "user", id: input.ownerId };
	await stack.adapter.withLifecycleTransaction(async (tx) => {
		await tx.query(
			"INSERT INTO page (organization_id, id, folder_id, title, version) VALUES (?, ?, ?, ?, '1')",
			[input.organizationId, id, input.folderId, input.title],
		);
		const result = await stack.adapter.initializeResourceInTransaction(tx, {
			tenantId: input.organizationId,
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		if (result !== "applied") throw new Error(`Page not created: ${result}`);
	});
	return id;
}

/** Returns the agent's random API key once. The database keeps only its digest. */
export async function createAgent(
	stack: AgentStack,
	organizationId: string,
	id: string,
): Promise<string> {
	const apiKey = randomBytes(32).toString("base64url");
	await withImmediateRetry(stack.executor, (tx) =>
		tx.query(
			"INSERT INTO agent (organization_id, id, enabled, revision, key_digest) VALUES (?, ?, 1, 1, ?)",
			[organizationId, id, secretDigest("agent-api-key-digest", apiKey)],
		),
	);
	return apiKey;
}

/** Enabling or disabling an agent decides its next check or edit, in every run it has. */
export async function setAgentEnabled(
	stack: AgentStack,
	organizationId: string,
	agentId: string,
	enabled: boolean,
): Promise<void> {
	await withImmediateRetry(stack.executor, (tx) =>
		tx.query(
			"UPDATE agent SET enabled = ?, revision = revision + 1 WHERE organization_id = ? AND id = ?",
			[enabled ? 1 : 0, organizationId, agentId],
		),
	);
}
