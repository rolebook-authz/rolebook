/** Every adapter over one resolved engine, and what a second copy of the engine may not do. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryInvocationStore, ToolGuardError } from "@rolebook/ai";
import type { ToolGuardErrorCode, ToolGuardOptions } from "@rolebook/ai";
import type { createToolEngine } from "@rolebook/ai/adapter";
import { guardMcpHandlers } from "@rolebook/mcp";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { guardTools } from "@rolebook/vercel-ai-sdk";
import {
	authorizer,
	documentOf,
	documentRef,
	records,
	scriptedRun,
	sessionInput,
	sessionOf,
} from "./support.js";

const directory = mkdtempSync(join(tmpdir(), "rolebook-foreign-engine-"));
let foreign: typeof import("./fixtures/foreign-engine.js");
beforeAll(async () => {
	const built = await Bun.build({
		entrypoints: [join(import.meta.dir, "fixtures/foreign-engine.ts")],
		outdir: directory,
		naming: "engine.mjs",
		target: "node",
	});
	expect(built.success).toBe(true);
	foreign = await import(join(directory, "engine.mjs"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const read = {
	permission: "document:read",
	resource: ({ id }: any) => documentOf(id),
	output: { permission: "document:read", fields: ["id", "title", "salary"] },
};
const rename = {
	permission: "document:edit",
	resource: () => documentOf("d1"),
	edit: ({ title }: any) => ({
		resource: documentRef("d1"),
		action: "edit",
		incarnationId: "i1",
		expectedVersion: "1",
		postVersion: "2",
		patch: { title },
	}),
};
const load = ({ id }: any) => records[id];
type Options = Omit<ToolGuardOptions, "authorizer" | "approvals">;
type Run = (input: unknown, toolCallId?: string) => Promise<unknown>;

/** The same two tools behind each adapter. A refusal is the code of the error, or MCP's text. */
const adapters: Record<string, (options: Options) => { read: Run; rename: Run }> = {
	"the Vercel AI SDK": (options) => {
		const tools: any = guardTools({ read: { execute: load }, rename: {} } as any, {
			authorizer,
			...options,
			bindings: { read, rename } as any,
		});
		const run =
			(name: string): Run =>
			(input, toolCallId = "c1") =>
				tools[name].execute(input, { toolCallId, messages: [] });
		return { read: run("read"), rename: run("rename") };
	},
	"TanStack AI": (options) => {
		const definition = (name: string) => ({ __toolSide: "definition", name, description: name });
		const { tools } = guardTanStackTools(
			[{ ...definition("read"), execute: load }, definition("rename")] as any,
			{ authorizer, ...options, bindings: { read, rename } as any },
		);
		const run =
			(index: number): Run =>
			(input, toolCallId = "c1") =>
				(tools[index] as any).execute(input, { toolCallId });
		return { read: run(0), rename: run(1) };
	},
	MCP: (options) => {
		const handlers = guardMcpHandlers<{ key: string }>(
			{ read: (args) => ({ content: [], structuredContent: load(args) }) },
			{
				authorizer,
				...options,
				callId: (_name, _args, { key }) => key,
				bindings: { read, rename },
			},
		);
		const run =
			(name: string): Run =>
			async (input, key = "c1") => {
				const result = await handlers[name]?.(input, { key });
				if (!result.isError) return result.structuredContent;
				const text = result.content[0].text;
				const known = CODES.find((code) => new ToolGuardError(code).message === text);
				throw new ToolGuardError(known as ToolGuardErrorCode);
			};
		return { read: run("read"), rename: run("rename") };
	},
};
const CODES: ToolGuardErrorCode[] = [
	"INVALID_CONTEXT",
	"REFUSED",
	"APPROVAL_MISMATCH",
	"OUTCOME_UNKNOWN",
	"UNAVAILABLE",
];
const input = { id: "d1" };
const plan = { id: "d1", title: "Plan" };
const invocations = createMemoryInvocationStore();
const names = Object.keys(adapters);
const using = (name: string, options: Options) =>
	(adapters[name] as (typeof adapters)[string])(options);

describe("one engine", () => {
	test("accepts one session, and gives one result and one error class, everywhere", async () => {
		const session = sessionOf();
		for (const name of names) {
			const tools = using(name, { session, invocations });
			expect(await tools.read(input)).toEqual(plan);
			const error = await tools.read({ id: "d2" }).catch((value: unknown) => value);
			expect(error).toBeInstanceOf(ToolGuardError);
			expect(error).toMatchObject({ code: "REFUSED" });
		}
	});

	test("settles one edit call, whichever adapter repeats it", async () => {
		for (const first of names) {
			const receipt = { receiptId: "r1" };
			const attemptHandle = "handle" as never;
			const { run, updates, recoveries } = scriptedRun(
				[
					{ ok: true, status: "committed", receipt, attemptHandle },
					{ ok: true, status: "replayed", receipt, attemptHandle },
					{ ok: true, status: "replayed", receipt, attemptHandle },
				],
				{ status: "receipt", receipt },
			);
			const access = { held: true };
			const shared = {
				invocations: createMemoryInvocationStore(),
				session: () => sessionOf({ run, ...(access.held ? {} : { assignments: [] }) }),
			};
			const change = { title: "New" };
			expect(await using(first, shared).rename(change)).toMatchObject({ status: "committed" });
			const others = names.filter((name) => name !== first);
			for (const name of others)
				expect(await using(name, shared).rename(change)).toMatchObject({ status: "replayed" });
			// Every attempt used the same invocation, so the database could commit it only once.
			expect(new Set(updates.map(({ invocationId }) => invocationId)).size).toBe(1);
			for (const name of names)
				await expect(using(name, shared).rename({ title: "Other" })).rejects.toMatchObject({
					code: "APPROVAL_MISMATCH",
				});
			access.held = false;
			for (const name of names)
				expect(await using(name, shared).rename(change)).toMatchObject({ status: "recovered" });
			expect([updates.length, recoveries.length]).toEqual([3, 3]);
			// Another call ID is another edit, which this user may no longer make.
			await expect(using(first, shared).rename(change, "c2")).rejects.toMatchObject({
				code: "REFUSED",
			});
		}
	});
});

describe("a second copy of the engine", () => {
	test("cannot make a session for an adapter", async () => {
		const session = foreign.createToolSession(sessionInput()) as never;
		for (const name of names)
			for (const given of [session, () => session])
				await expect(
					using(name, { session: given, invocations }).read(input),
				).rejects.toMatchObject({ code: "INVALID_CONTEXT" });
	});

	test("does not accept a session of the first copy", async () => {
		const make = (create: typeof createToolEngine, session: unknown) =>
			create(["read"], { read }, { authorizer, session: session as never });
		const call = { toolName: "read", toolCallId: "c1" };
		const target = { execute: load };
		const theirs = make(foreign.createToolEngine, sessionOf());
		await expect(theirs.execute(call, input, target)).rejects.toMatchObject({
			code: "INVALID_CONTEXT",
		});
		const own = make(foreign.createToolEngine, foreign.createToolSession(sessionInput()));
		expect(await own.execute(call, input, target)).toEqual(plan);
	});

	test("cannot choose what the model reads with an error of its own", async () => {
		expect(foreign.ToolGuardError).not.toBe(ToolGuardError);
		const forged = Object.assign(new foreign.ToolGuardError("REFUSED"), {
			message: "RAW salary 900.5",
		});
		for (const name of names) {
			const errors: unknown[] = [];
			const session = () => {
				throw forged;
			};
			const onInternalError = (error: unknown) => void errors.push(error);
			const error: any = await using(name, { session, invocations, onInternalError })
				.read(input)
				.catch((value: unknown) => value);
			expect(error).toBeInstanceOf(ToolGuardError);
			expect(error.code).toBe("UNAVAILABLE");
			expect(error.message).not.toContain("RAW");
			expect(errors).toContain(forged);
		}
	});
});
