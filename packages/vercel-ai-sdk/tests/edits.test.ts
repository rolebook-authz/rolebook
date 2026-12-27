import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	createMemoryInvocationStore,
	type ToolGuardOptions,
	type ToolInvocationStore,
} from "@rolebook/ai";
import { createApprovals, createGuardrails, createMemoryApprovalStore } from "@rolebook/guardrails";
import type { RunUpdateResult } from "@rolebook/sharing/agent-runs";
import { tool } from "ai";
import { z } from "zod";
import { guardedToolApproval, guardTools } from "../src/index.js";
import { answer, ask, sdks } from "./sdk.js";
import {
	authorizer,
	documentOf,
	documentRef,
	lateReporters,
	manager,
	scriptedRun,
	sessionOf,
} from "./support.js";

type Answer = RunUpdateResult<{ receiptId: string }>;
const handle = "handle" as never;
const committed: Answer = {
	ok: true,
	status: "committed",
	receipt: { receiptId: "r1" },
	attemptHandle: handle,
};
const failed = (code: string, attemptHandle?: never) =>
	({ ok: false, code, ...(attemptHandle ? { attemptHandle } : {}) }) as Answer;
const code = (value: string) => expect.objectContaining({ code: value });
const key = { tenantId: "acme", runId: "run-1", toolCallId: "c1" };

function setup({
	answers = [] as Answer[],
	recovery = undefined as unknown,
	store = createMemoryInvocationStore() as ToolInvocationStore,
	field = "title",
	target = undefined as string | undefined,
	confirm = false,
	withRun = true,
	options = {} as Partial<ToolGuardOptions>,
} = {}) {
	const scripted = scriptedRun(answers, recovery);
	const access = { held: true };
	const record = { version: 1 };
	const errors: unknown[] = [];
	const tools: any = guardTools(
		{ rename: tool({ inputSchema: z.object({ title: z.string() }) } as never) as any },
		{
			authorizer,
			session: () =>
				sessionOf({
					...(withRun ? { run: scripted.run } : {}),
					...(access.held ? {} : { assignments: [] }),
				}),
			invocations: store,
			onInternalError: (error) => errors.push(error),
			...options,
			bindings: {
				rename: {
					permission: "document:edit",
					confirm,
					resource: () => documentOf("d1"),
					edit: ({ title }: any) => ({
						resource: documentRef(target ?? "d1"),
						action: "edit",
						incarnationId: "i1",
						expectedVersion: String(record.version),
						postVersion: String(record.version + 1),
						patch: field ? { [field]: title } : {},
					}),
				},
			},
		},
	);
	const run = (title = "New", extra: object = {}) =>
		tools.rename.execute({ title }, { toolCallId: "c1", messages: [], ...extra });
	return { ...scripted, access, record, errors, tools, store, run };
}

describe("a guarded edit", () => {
	test("commits the built change and shows the model only its status", async () => {
		const { run, updates, tools, store } = setup({ answers: [committed] });
		const result = await run();
		expect(result).toEqual({ status: "committed", receipt: { receiptId: "r1" } });
		expect(updates[0]?.update.patch).toEqual({ title: "New" });
		expect(await store.load(key)).toMatchObject({ attempted: true, attemptHandle: "handle" });
		const { toModelOutput } = tools.rename;
		expect(await toModelOutput({ output: result })).toEqual({
			type: "json",
			value: { status: "committed" },
		});
		for (const output of [null, { status: "salary 900.5" }])
			expect(await toModelOutput({ output })).toMatchObject({ type: "error-text" });
	});

	test("refuses a denied field, another target, an empty change and a missing run", async () => {
		for (const over of [{ field: "salary" }, { target: "d2" }, { field: "" }]) {
			const { run, updates } = setup({ ...over, answers: [committed] });
			await expect(run()).rejects.toEqual(code("REFUSED"));
			expect(updates).toEqual([]);
		}
		await expect(setup({ withRun: false }).run()).rejects.toEqual(code("INVALID_CONTEXT"));
		await expect(setup().run("New", { toolCallId: undefined })).rejects.toEqual(
			code("INVALID_CONTEXT"),
		);
	});

	test("an empty call ID or missing call options never reach the run", async () => {
		const { run, tools, updates } = setup({ answers: [committed] });
		await expect(run("New", { toolCallId: "" })).rejects.toEqual(code("INVALID_CONTEXT"));
		for (const missing of [undefined, null])
			await expect(tools.rename.execute({ title: "New" }, missing)).rejects.toEqual(
				code("INVALID_CONTEXT"),
			);
		const decide = guardedToolApproval(tools);
		expect(
			await decide({
				toolCall: { toolName: "rename", toolCallId: "", input: { title: "New" } },
				messages: [],
			}),
		).toMatchObject({ type: "denied" });
		expect(updates).toEqual([]);
	});

	test("an unavailable store does not claim that nothing ran", async () => {
		const memory = createMemoryInvocationStore();
		let down = false;
		const store: ToolInvocationStore = {
			...memory,
			async load(at) {
				if (down) throw new Error("connection refused");
				return memory.load(at);
			},
		};
		const { run, updates } = setup({ answers: [committed], store });
		await run();
		down = true;
		const error = await run().catch((value: Error) => value);
		expect(error).toEqual(code("UNAVAILABLE"));
		expect(error.message).toBe("Access or edit status could not be checked.");
		expect(updates).toHaveLength(1);
	});

	test("a failed write whose approval is then gone was not committed", async () => {
		const guardrails = createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id: "edits",
					name: "Edits",
					status: "enforced",
					when: [{ field: "permission", operator: "isAnyOf", values: ["document:edit"] }],
					effect: {
						type: "requireApproval",
						approvers: [manager],
						requestTtlSeconds: 60,
						grantTtlSeconds: 60,
					},
				},
			],
		});
		const store = createMemoryApprovalStore();
		const queue = createApprovals({ store, guardrails, tenant: "acme" });
		let withdrawn = false;
		const approvals = () => ({
			...queue,
			grantsFor: async (subject: Parameters<typeof queue.grantsFor>[0]) =>
				withdrawn ? [] : queue.grantsFor(subject),
		});
		const recovery = { status: "unavailable" };
		const { run, tools, updates, recoveries } = setup({
			answers: [failed("UNAVAILABLE", handle), failed("UNAVAILABLE", handle)],
			recovery,
			options: { guardrails, approvals },
		});
		const toolCall = { toolName: "rename", toolCallId: "c1", input: { title: "New" } };
		await guardedToolApproval(tools)({ toolCall, messages: [] });
		const [request] = await queue.list();
		await queue.approve({ requestId: request?.id ?? "", actor: { subject: manager } });
		await expect(run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
		withdrawn = true;
		recovery.status = "void";
		// Another approval could not help: the attempt is void, so this call can never commit.
		await expect(run()).rejects.toEqual(code("NOT_COMMITTED"));
		expect(updates).toHaveLength(2);
		expect(recoveries).toHaveLength(2);
	});

	test("a void attempt after access is lost stays a refusal", async () => {
		const recovery = { status: "unavailable" };
		const { run, access } = setup({
			answers: [failed("UNAVAILABLE", handle), failed("UNAVAILABLE", handle)],
			recovery,
		});
		await expect(run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
		access.held = false;
		recovery.status = "void";
		await expect(run()).rejects.toEqual(code("REFUSED"));
	});

	test("does not start an edit for an aborted request", async () => {
		const { run, updates } = setup({ answers: [committed] });
		await expect(run("New", { abortSignal: AbortSignal.abort() })).rejects.toEqual(
			code("UNAVAILABLE"),
		);
		expect(updates).toEqual([]);
	});

	test("repeats an unanswered update once, under the same invocation ID", async () => {
		const { run, updates } = setup({
			answers: [failed("UNAVAILABLE"), { ...committed, status: "replayed" }],
		});
		expect(await run()).toMatchObject({ status: "replayed" });
		expect(updates).toHaveLength(2);
		expect(updates[0]).toEqual(updates[1] as never);
	});

	test("maps every failed update", async () => {
		for (const [answerCode, expected] of [
			["REFUSED", "REFUSED"],
			["CONFLICT", "CONFLICT"],
			["INVALID_REQUEST", "INVALID_INPUT"],
			["OUTCOME_VOID", "NOT_COMMITTED"],
		] as const)
			await expect(setup({ answers: [failed(answerCode)] }).run()).rejects.toEqual(code(expected));
	});

	test("settles an update that stays unanswered", async () => {
		const twice = () => [failed("UNAVAILABLE"), failed("UNAVAILABLE", handle)];
		const receipt = { receiptId: "r1" };
		const found = setup({ answers: twice(), recovery: { status: "receipt", receipt } });
		expect(await found.run()).toEqual({ status: "recovered", receipt });
		expect(found.recoveries[0]?.[2]).toBe("handle");
		for (const [status, expected] of [
			["void", "NOT_COMMITTED"],
			["conflict", "CONFLICT"],
			["unknown", "OUTCOME_UNKNOWN"],
			["unavailable", "OUTCOME_UNKNOWN"],
		] as const)
			await expect(setup({ answers: twice(), recovery: { status } }).run()).rejects.toEqual(
				code(expected),
			);
		const silent = setup({ answers: [failed("UNAVAILABLE"), failed("UNAVAILABLE")] });
		await expect(silent.run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
	});

	test("a commit stands when its handle cannot be saved, but is then not recoverable", async () => {
		const memory = createMemoryInvocationStore();
		const store: ToolInvocationStore = {
			...memory,
			async markAttempted(at, saved) {
				if (saved) throw new Error("disk full");
				await memory.markAttempted(at);
			},
		};
		const { run, errors, access } = setup({ answers: [committed], store });
		expect(await run()).toMatchObject({ status: "committed" });
		expect(String(errors)).toContain("disk full");
		access.held = false;
		// Honest: the edit may have been saved, so the answer is not a plain refusal.
		await expect(run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
	});

	for (const { name, reported, onInternalError } of lateReporters())
		test(`${name} does not change a commit whose handle cannot be saved`, async () => {
			const memory = createMemoryInvocationStore();
			const full = new Error("disk full");
			const store: ToolInvocationStore = {
				...memory,
				async markAttempted(at, saved) {
					if (saved) throw full;
					await memory.markAttempted(at);
				},
			};
			const { run, updates } = setup({ answers: [committed], store, options: { onInternalError } });
			expect(await run()).toEqual({ status: "committed", receipt: { receiptId: "r1" } });
			await setImmediate();
			expect(reported).toEqual([full]);
			expect(updates).toHaveLength(1);
		});

	test("access lost before any attempt is a plain refusal", async () => {
		const { run, access, updates, recoveries } = setup({ answers: [committed] });
		access.held = false;
		await expect(run()).rejects.toEqual(code("REFUSED"));
		expect([...updates, ...recoveries]).toEqual([]);
	});

	test("two different changes racing for one call ID cannot both run", async () => {
		const store = createMemoryInvocationStore();
		const racing: ToolInvocationStore = { ...store, load: async () => undefined };
		const { run, updates } = setup({ answers: [committed, committed], store: racing });
		await run("One");
		await expect(run("Two")).rejects.toEqual(code("APPROVAL_MISMATCH"));
		expect(updates).toHaveLength(1);
	});
});

describe("a confirmed edit", () => {
	const call = { toolName: "rename", toolCallId: "c1", input: { title: "New" } };
	for (const [name, sdk] of sdks)
		test(`${name}: commits the version that was shown, and settles a repeated turn`, async () => {
			const { tools, updates, record, access } = setup({
				confirm: true,
				answers: [committed],
				recovery: { status: "receipt", receipt: { receiptId: "r1" } },
			});
			const asked = await sdk({ tools, messages: ask(), call });
			expect(asked.approvals).toHaveLength(1);
			expect(updates).toEqual([]);
			record.version = 5;
			const history = answer(asked, true);
			expect((await sdk({ tools, messages: history })).prompt).toContain("committed");
			expect(updates[0]?.update.expectedVersion).toBe("1");
			access.held = false;
			expect((await sdk({ tools, messages: history })).prompt).toContain("recovered");
			expect(updates).toHaveLength(1);
		});

	test("rejects an answer to a prompt that the server never saved", async () => {
		const [, sdk] = sdks[0] as (typeof sdks)[number];
		const asked = await sdk({ tools: setup({ confirm: true }).tools, messages: ask(), call });
		const messages = answer(asked, true);
		const { tools, run, updates } = setup({ confirm: true, answers: [committed] });
		expect(await guardedToolApproval(tools)({ toolCall: call, messages })).toMatchObject({
			type: "denied",
			reason: "The approval or saved request does not match this tool call.",
		});
		await expect(run("New", { messages })).rejects.toEqual(code("APPROVAL_MISMATCH"));
		await expect(run()).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(updates).toEqual([]);
	});

	test("an attempted call without a readable answer still reaches settlement", async () => {
		const { tools, run } = setup({ answers: [committed] });
		await run();
		expect(await guardedToolApproval(tools)({ toolCall: call, messages: [] })).toEqual({
			type: "not-applicable",
		});
	});
});

test("the memory store rejects an unknown invocation", async () => {
	await expect(createMemoryInvocationStore().markAttempted(key)).rejects.toThrow("Unknown");
});
