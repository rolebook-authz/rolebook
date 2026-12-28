// Calls the real guard of each AI package directly. No model, SDK runtime, chat middleware or MCP
// transport runs here, so nothing in this file shows what those would do.
import {
	ToolGuardError,
	type ToolGuardOptions,
	type ToolOutputRule,
	type ToolSession,
} from "@rolebook/ai";
import type { TrustedResource } from "@rolebook/core";
import { guardMcpHandlers, type McpToolResult } from "@rolebook/mcp";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";
import { authorizer, documentFields } from "./policy";

export const adapters = [
	{ id: "vercel", name: "Vercel AI SDK", guard: "guardTools" },
	{ id: "tanstack", name: "TanStack AI", guard: "guardTanStackTools" },
	{ id: "mcp", name: "MCP server", guard: "guardMcpHandlers" },
] as const;
export type AdapterId = (typeof adapters)[number]["id"];

export type ToolName = "readDocument" | "renameDocument";
export interface ToolCall {
	readonly toolName: ToolName;
	readonly toolCallId: string;
	readonly input: { readonly id: string; readonly title?: string };
}

/** What the lab gives the guards: who is calling, which record is meant, and the tools themselves. */
export interface ToolHost {
	/** Runs for every check, so a later step sees revoked and expired grants. */
	readonly session: () => ToolSession;
	readonly resource: (id: unknown) => TrustedResource | undefined;
	readonly execute: Readonly<
		Record<ToolName, (input: ToolCall["input"]) => Record<string, unknown>>
	>;
}

export type ToolReply =
	| { readonly ok: true; readonly output: unknown }
	| { readonly ok: false; readonly refused: boolean; readonly message: string };

const readOutput: ToolOutputRule = { permission: "document:read", fields: documentFields };

function guardOptions(host: ToolHost) {
	const resource = (input: ToolCall["input"]) => host.resource(input.id);
	return {
		options: { authorizer, session: () => host.session() } satisfies ToolGuardOptions,
		read: { permission: "document:read", resource, output: readOutput },
		// Its result only says that the rename happened, so it holds no document data.
		rename: { permission: "document:rename", resource, output: "unrestricted" },
	} as const;
}

function vercelTools(host: ToolHost) {
	const { options, read, rename } = guardOptions(host);
	const { readDocument, renameDocument } = host.execute;
	// The SDK validates input with a tool's schema. It does not run here, so these have none.
	const tools = {
		readDocument: { execute: readDocument },
		renameDocument: { execute: renameDocument },
	} as unknown as Parameters<typeof guardTools>[0];
	return guardTools(tools, {
		...options,
		bindings: { readDocument: read, renameDocument: { ...rename, confirm: true } },
	});
}

/**
 * The message history after a person confirmed exactly this call, in the format of the AI SDK. The
 * lab writes both parts. Normally the SDK emits the request and the application adds the answer.
 */
export function approvalHistory({ toolName, toolCallId, input }: ToolCall) {
	const approvalId = `approval-${toolCallId}`;
	return [
		{
			role: "assistant",
			content: [
				{ type: "tool-call", toolCallId, toolName, input },
				{ type: "tool-approval-request", approvalId, toolCallId },
			],
		},
		{ role: "tool", content: [{ type: "tool-approval-response", approvalId, approved: true }] },
	];
}

/** The fixed text that every guard gives the model for a refused call. */
const REFUSED = new ToolGuardError("REFUSED").message;

/** Asks the AI SDK guard for a person's confirmation. `ok` means that the guard wants one. */
export async function askToConfirm(host: ToolHost, call: ToolCall): Promise<ToolReply> {
	const approval = await guardedToolApproval(vercelTools(host))({ toolCall: call, messages: [] });
	if (approval.type === "user-approval") return { ok: true, output: approval.type };
	if (approval.type !== "denied") throw new Error("The rename must always need a confirmation");
	const message = approval.reason ?? REFUSED;
	return { ok: false, refused: message === REFUSED, message };
}

type Invoke = (input: unknown, options: object) => unknown;

/** Sends one call through the real guard of an adapter and returns what the model would get. */
export async function callTool(
	adapter: AdapterId,
	host: ToolHost,
	call: ToolCall,
	messages: readonly unknown[] = [],
): Promise<ToolReply> {
	const { toolName, toolCallId, input } = call;
	if (adapter === "mcp") {
		const { options, read, rename } = guardOptions(host);
		const { readDocument, renameDocument } = host.execute;
		const result = (record: Record<string, unknown>) => ({
			content: [],
			structuredContent: record,
		});
		const handlers = guardMcpHandlers(
			{
				readDocument: (args) => result(readDocument(args)),
				renameDocument: (args) => result(renameDocument(args)),
			},
			{
				...options,
				bindings: { readDocument: read, renameDocument: rename },
				callId: () => toolCallId,
			},
		);
		const reply = (await handlers[toolName]?.(input, {})) as McpToolResult;
		if (!reply.isError) return { ok: true, output: reply.structuredContent };
		const message = reply.content[0]?.text ?? "";
		return { ok: false, refused: message === REFUSED, message };
	}
	try {
		if (adapter === "vercel") {
			const execute = vercelTools(host)[toolName]?.execute as unknown as Invoke;
			return { ok: true, output: await execute(input, { toolCallId, messages }) };
		}
		const { options, read, rename } = guardOptions(host);
		const { tools } = guardTanStackTools(
			[
				{ name: "readDocument", description: "Read it", execute: host.execute.readDocument },
				{ name: "renameDocument", description: "Rename it", execute: host.execute.renameDocument },
			],
			{ ...options, bindings: { readDocument: read, renameDocument: rename } },
		);
		const execute = tools.find((tool) => tool.name === toolName)?.execute as unknown as Invoke;
		return { ok: true, output: await execute(input, { toolCallId }) };
	} catch (error) {
		if (!(error instanceof ToolGuardError)) throw error;
		return { ok: false, refused: error.code === "REFUSED", message: error.message };
	}
}
