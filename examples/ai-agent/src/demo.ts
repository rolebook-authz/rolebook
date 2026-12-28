/** One rename from request to refusal. `bun run demo` prints it. */
import { createApprovals, createMemoryApprovalStore, type Guardrails } from "@rolebook/guardrails";
import type { ModelMessage } from "ai";
import { createAgent, type Turn } from "./agent.ts";
import { scriptedModel } from "./model.ts";
import { guardrails as activeGuardrails } from "./policy.ts";
import { ari, createServer, maya } from "./server.ts";

export async function runDemo(
	print: (line: string) => void,
	guardrails: Guardrails = activeGuardrails,
): Promise<void> {
	const server = createServer();
	const store = createMemoryApprovalStore();
	const agent = createAgent({ server, person: maya, guardrails, store });
	const queue = createApprovals({ tenant: ari.tenantId, guardrails, store });
	const ask: ModelMessage[] = [{ role: "user", content: "Please rename the document." }];
	const show = (step: string, { waiting, text }: Turn) => {
		print(step);
		print(`   Answer:   ${waiting.length > 0 ? "waiting for Ari" : text}`);
		print(`   Tool ran: ${server.count.toolRuns}, titles changed: ${server.count.writes}\n`);
	};

	const rename = { id: "atlas", title: "Atlas launch plan" };
	const model = scriptedModel("rename-1", rename);
	const asked = await agent.run(model, ask);
	show("1. Maya's agent asks to rename Atlas", asked);

	show("2. The chat says yes, but Ari has not approved", await agent.resume(model, asked));

	const [request] = await queue.list({ status: "pending" });
	if (!request) throw new Error("The rename did not ask for an approval");
	await queue.approve({ requestId: request.id, actor: { subject: ari.subject } });
	show("3. Ari approves, and the agent continues", await agent.resume(model, asked));

	show("4. The same call is sent again", await agent.resume(model, asked));

	const other = scriptedModel("rename-2", rename);
	show("5. The same rename with a new call ID", await agent.run(other, ask));

	const draft = scriptedModel("rename-3", { id: "budget", title: "Budget 2027" });
	show("6. Maya's agent asks to rename a draft, Budget", await agent.run(draft, ask));

	server.revoke(maya, "atlas");
	show("7. Maya loses the role, and call 1 is sent again", await agent.resume(model, asked));
}

if (import.meta.main) await runDemo(console.log);
