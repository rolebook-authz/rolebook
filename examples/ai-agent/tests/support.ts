/** One fresh server, approval queue and agent, with a clock that the test moves. */
import { createApprovals, createMemoryApprovalStore } from "@rolebook/guardrails";
import type { ModelMessage } from "ai";
import { createAgent } from "../src/agent.ts";
import { guardrails as activeGuardrails } from "../src/policy.ts";
import { ari, createServer, maya, type Person, type Rename } from "../src/server.ts";

export const ask: ModelMessage[] = [{ role: "user", content: "Please rename the document." }];
export const rename: Rename = { id: "atlas", title: "Atlas launch plan" };
export const user = (tenantId: string, id: string): Person => ({
	tenantId,
	subject: { type: "user", id },
});

export function start(guardrails = activeGuardrails) {
	// Guardrails checks expiry against both the store and the system clock.
	let now = Date.now();
	const server = createServer();
	const store = createMemoryApprovalStore({ clock: () => new Date(now) });
	const queueOf = (tenant: string) => createApprovals({ tenant, guardrails, store });
	const queue = queueOf(ari.tenantId);
	const agentFor = (person: Person) => createAgent({ server, person, guardrails, store });
	const agent = agentFor(maya);
	return {
		server,
		queue,
		queueOf,
		agent,
		agentFor,
		passSeconds: (seconds: number) => {
			now += seconds * 1000;
		},
		/** Runs the guarded tool itself, without the AI SDK around it. */
		call: async (toolCallId: string, input: Rename, person = maya) => {
			const { execute } = agentFor(person).tools.renameDocument;
			if (!execute) throw new Error("The guarded tool has no execute function");
			return execute(input, { toolCallId, messages: [], context: undefined });
		},
		/** Ari approves the one request that is waiting. */
		approve: async () => {
			const [request, ...others] = await queue.list({ status: "pending" });
			if (!request || others.length > 0) throw new Error("Expected one waiting request");
			return queue.approve({ requestId: request.id, actor: { subject: ari.subject } });
		},
	};
}
