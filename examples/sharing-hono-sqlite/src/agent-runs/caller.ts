/**
 * Who calls the generic page Sharing API: a signed-in member, or an agent by its own API key. A run
 * credential is neither, so it is refused here. It works only with the agent tools.
 */
import type { Database } from "bun:sqlite";
import type { TenantContext } from "@rolebook/sharing";
import type { Directory } from "../directory.js";
import { secretDigest } from "./jobs.js";

export function bearer(headers: Headers): string | undefined {
	return /^Bearer ([A-Za-z0-9_-]{1,512})$/.exec(headers.get("authorization") ?? "")?.[1];
}

export async function callerOf(
	request: Request,
	directory: Directory,
	database: Database,
): Promise<TenantContext | undefined> {
	if (!request.headers.has("authorization")) {
		const admission = await directory.admit(request.headers);
		return admission.status === "admitted" ? admission.context : undefined;
	}
	const key = bearer(request.headers);
	const agent =
		key === undefined
			? null
			: database
					.query<{ organization_id: string; id: string }, [string]>(
						"SELECT organization_id, id FROM agent WHERE key_digest = ? AND enabled = 1",
					)
					.get(secretDigest("agent-api-key-digest", key));
	return agent === null
		? undefined
		: { tenantId: agent.organization_id, actor: { type: "agent", id: agent.id } };
}
