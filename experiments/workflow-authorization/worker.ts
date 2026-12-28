/**
 * One process that runs workflows, for the tests that kill it. It reads its orders as JSON from
 * stdin, which keeps the synthetic secret and credential off the command line.
 */
import { writeSync } from "node:fs";
import { openRolebook } from "./fixture.js";
import { createStepHost, openWorkflows, type PageEdit } from "./host.js";

export interface WorkerOrders {
	readonly databaseFile: string;
	readonly secret: string;
	readonly dataDir: string;
	readonly credentials: Readonly<Record<string, string>>;
	/** `start` a run and stay paused, `approve` a paused run, or only `continue` one. */
	readonly action:
		| { readonly kind: "start"; readonly edit: PageEdit }
		| { readonly kind: "approve" | "continue"; readonly runId: string };
	/** Kill this process after Rolebook has answered and before Workflow hears of it. */
	readonly dieAfterEdit?: boolean;
}

const say = (message: unknown) => writeSync(1, `${JSON.stringify(message)}\n`);

if (import.meta.main) {
	const orders = (await Bun.stdin.json()) as WorkerOrders;
	const example = await openRolebook(orders.databaseFile, orders.secret);
	const workflows = await openWorkflows(
		orders.dataDir,
		createStepHost({
			stack: await example.agentStack(),
			credential: (ref) => orders.credentials[ref],
			async around(edit, { attempt }) {
				const outcome = await edit();
				say({ attempt, outcome });
				if (orders.dieAfterEdit) process.kill(process.pid, "SIGKILL");
				return outcome;
			},
		}),
	);
	const { action } = orders;
	if (action.kind === "start") {
		say(await workflows.startPaused(action.edit));
		// Stays paused until the test kills it.
		await new Promise(() => setInterval(() => {}, 60_000));
	} else {
		if (action.kind === "approve") await workflows.resume(await workflows.pausedAt(action.runId));
		say({ result: await workflows.result(action.runId) });
		await workflows.close();
		await example.close();
	}
}
