/** The agent: one guarded tool, and the two functions that run a model with it. */
import { createApprovals, type ApprovalStore, type Guardrails } from "@rolebook/guardrails";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";
import { generateText, isStepCount, tool, type LanguageModel, type ModelMessage } from "ai";
import { z } from "zod";
import { authorizer } from "./policy.ts";
import type { Person, Server } from "./server.ts";

export interface AgentOptions {
	readonly server: Server;
	/** Who the agent acts for, from your server's verified session. */
	readonly person: Person;
	readonly guardrails: Guardrails;
	readonly store: ApprovalStore;
}

export interface Turn {
	readonly messages: ModelMessage[];
	/** The approval prompts that stopped this turn. Empty when the model finished. */
	readonly waiting: readonly string[];
	readonly text: string;
}

export function createAgent({ server, person, guardrails, store }: AgentOptions) {
	const tools = guardTools(
		{
			renameDocument: tool({
				description: "Rename a document",
				inputSchema: z.object({ id: z.string(), title: z.string().min(1).max(80) }),
				// Runs only after the checks. The call ID makes a repeated call save once.
				execute: (input, { toolCallId }) => server.rename(person, toolCallId, input),
			}),
		},
		{
			authorizer,
			guardrails,
			// A function, so each check reads the roles again.
			session: () => server.session(person),
			approvals: (tenant) => createApprovals({ tenant, guardrails, store }),
			bindings: {
				renameDocument: {
					permission: "document:rename",
					// The model picks the ID. The tenant comes from the session.
					resource: ({ id }, session) => server.resource(session.tenantId, id),
					describe: ({ id, title }) => `Rename document ${id} to "${title}"`,
					output: { permission: "document:read", fields: ["id", "title"] },
				},
			},
		},
	);

	async function run(model: LanguageModel, messages: ModelMessage[]): Promise<Turn> {
		const result = await generateText({
			model,
			messages,
			tools,
			toolApproval: guardedToolApproval(tools),
			stopWhen: isStepCount(3),
		});
		return {
			messages: [...messages, ...result.responseMessages],
			waiting: result.content.flatMap((part) =>
				part.type === "tool-approval-request" && !part.isAutomatic ? [part.approvalId] : [],
			),
			text: result.text,
		};
	}

	return {
		tools,
		run,
		/**
		 * Continues a waiting turn. The "yes" only tells the AI SDK to try the call again. It approves
		 * nothing: the guarded tool still looks for Ari's approval in the queue.
		 */
		async resume(model: LanguageModel, { messages, waiting }: Turn): Promise<Turn> {
			if (waiting.length === 0) throw new Error("Nothing is waiting for approval");
			return run(model, [
				...messages,
				{
					role: "tool",
					content: waiting.map((approvalId) => ({
						type: "tool-approval-response",
						approvalId,
						approved: true,
					})),
				},
			]);
		},
	};
}
