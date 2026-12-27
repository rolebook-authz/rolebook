/** Runs in plain Node.js, where a rejection that nobody observes ends the process. */
import { setImmediate } from "node:timers/promises";
import { createMemoryInvocationStore, type ToolGuardOptions } from "@rolebook/ai";
import { guardMcpHandlers } from "@rolebook/mcp";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { guardTools } from "@rolebook/vercel-ai-sdk";
import {
	authorizer,
	documentOf,
	documentRef,
	lateReporters,
	scriptedRun,
	sessionOf,
} from "../support.js";

const call = { toolCallId: "c1", messages: [] };
const read = {
	permission: "document:read",
	resource: () => documentOf("d1"),
	output: "unrestricted",
} as const;
const edit = {
	permission: "document:edit",
	resource: () => documentOf("d1"),
	edit: () => ({
		resource: documentRef("d1"),
		action: "edit",
		incarnationId: "i1",
		expectedVersion: "1",
		postVersion: "2",
		patch: { title: "New" },
	}),
};
const down = {
	authorizer,
	session: () => {
		throw new Error("RAW database down");
	},
};
const codeOf = (work: Promise<unknown>) => work.catch((error) => error.code);

/** Each path that reports: what the caller gets for one failure. */
const paths: Record<string, (report: Pick<ToolGuardOptions, "onInternalError">) => unknown> = {
	tool: (report) => {
		const tools: any = guardTools({ read: { execute: () => "ran" } } as any, {
			...down,
			...report,
			bindings: { read } as any,
		});
		return codeOf(tools.read.execute({}, call));
	},
	tanstack: (report) => {
		const source = {
			__toolSide: "server",
			name: "read",
			description: "Read",
			execute: () => "ran",
		};
		const { tools } = guardTanStackTools([source] as any, {
			...down,
			...report,
			bindings: { read } as any,
		});
		return codeOf((tools[0] as any).execute({}, call));
	},
	mcp: (report) =>
		guardMcpHandlers(
			{ read: () => "ran" },
			{
				authorizer,
				session: sessionOf(),
				...report,
				callId: () => {
					throw new Error("RAW no key");
				},
				bindings: { read },
			},
		).read?.({}, {}),
	edit: (report) => {
		const { run } = scriptedRun([
			{
				ok: true,
				status: "committed",
				receipt: { receiptId: "r1" },
				attemptHandle: "handle" as never,
			},
		]);
		const memory = createMemoryInvocationStore();
		const tools: any = guardTools({ rename: {} } as any, {
			authorizer,
			session: sessionOf({ run }),
			invocations: {
				...memory,
				async markAttempted(key, handle) {
					if (handle) throw new Error("RAW disk full");
					await memory.markAttempted(key);
				},
			},
			...report,
			bindings: { rename: edit } as any,
		});
		return tools.rename.execute({}, call);
	},
};

const results = [];
for (const [path, run] of Object.entries(paths))
	for (const { reported, onInternalError } of lateReporters()) {
		const outcome = await run({ onInternalError });
		await setImmediate();
		results.push({ path, outcome, reports: reported.length });
	}
console.log(JSON.stringify(results));
