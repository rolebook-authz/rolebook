/* oxlint-disable typescript/no-explicit-any -- a handler has any argument and request type */
import { assertBindings, createEngine } from "./engine.js";
import { ToolGuardError } from "./errors.js";
import { mcpStructuredContent } from "./project.js";
import type { RedactedOutput, ToolBinding, ToolEditResult, ToolGuardOptions } from "./types.js";

/** A tool callback of an MCP server: the parsed arguments, then the request's extra data. */
export type McpToolHandler<Extra = any> = (args: any, extra: Extra) => unknown;

/** The MCP `CallToolResult` of a guarded handler. */
export interface McpToolResult {
	[key: string]: unknown;
	content: { type: "text"; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

export interface GuardMcpHandlersOptions<Extra = any> extends ToolGuardOptions {
	/** One binding for each handler. An `edit` binding makes its own handler. */
	readonly bindings: Readonly<Record<string, ToolBinding>>;
	/**
	 * A stable ID for one intended call, the same when the client repeats it. Edits and approvals
	 * need one. Do not use the JSON-RPC request ID: it is unique only within one connection.
	 */
	readonly callId?: (toolName: string, args: unknown, extra: Extra) => string | undefined;
}

const failure = (text: string): McpToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
});

function success(value: Record<string, unknown>): McpToolResult {
	const structuredContent = JSON.parse(JSON.stringify(value));
	return {
		content: [{ type: "text", text: JSON.stringify(structuredContent) }],
		structuredContent,
	};
}

/**
 * Wraps the tool callbacks of a standalone MCP server. Each returned function takes the same
 * arguments. A refusal is an MCP result with `isError`, and a list is returned as `{ items }`.
 */
export function guardMcpHandlers<Extra = any>(
	handlers: Readonly<Record<string, McpToolHandler<Extra>>>,
	options: GuardMcpHandlersOptions<Extra>,
): Record<string, (args: unknown, extra: Extra) => Promise<any>> {
	// Without a prototype, a tool may have any name, such as "__proto__".
	const bindings: Record<string, ToolBinding> = Object.assign(
		Object.create(null),
		options.bindings,
	);
	const edits = Object.keys(bindings).filter((name) => bindings[name]?.edit !== undefined);
	assertBindings([...new Set([...Object.keys(handlers), ...edits])], bindings, options);
	const engine = createEngine(options, bindings);
	const guarded: Record<string, (args: unknown, extra: Extra) => Promise<any>> =
		Object.create(null);
	for (const [toolName, source] of Object.entries(bindings)) {
		const handler = Object.hasOwn(handlers, toolName) ? handlers[toolName] : undefined;
		if (source.edit && handler)
			throw new TypeError(`Tool "${toolName}" has an edit binding, so it must not have a handler`);
		if (source.edit && !options.callId)
			throw new TypeError(`Tool "${toolName}" edits a record, so it needs callId`);
		if (source.confirm)
			throw new TypeError(`Tool "${toolName}" cannot use confirm: MCP has no approval prompt`);
		if (source.output && source.output !== "unrestricted")
			bindings[toolName] = { ...source, output: { from: mcpStructuredContent, ...source.output } };
		guarded[toolName] = async (args, extra) => {
			try {
				let toolCallId: string | undefined;
				try {
					toolCallId = options.callId?.(toolName, args, extra);
				} catch (error) {
					// Observed but not awaited, so a rejected reporter cannot end the process.
					void Promise.resolve(options.onInternalError?.(error)).catch(() => {});
					throw new ToolGuardError("INVALID_CONTEXT");
				}
				const call = { toolName, ...(toolCallId === undefined ? {} : { toolCallId }) };
				const target = handler ? { execute: (input: unknown) => handler(input, extra) } : {};
				const approval = await engine.approval(call, args, target);
				if (approval.type === "user-approval") throw new ToolGuardError("APPROVAL_REQUIRED");
				if (approval.type === "denied")
					return failure(approval.reason ?? new ToolGuardError("REFUSED").message);
				const output = await engine.execute(call, args, target);
				if (source.edit) return success({ status: (output as ToolEditResult).status });
				if (source.output === "unrestricted") return output;
				const redacted = output as RedactedOutput;
				return success(
					redacted === null || Array.isArray(redacted)
						? { items: redacted ?? [] }
						: (redacted as Record<string, unknown>),
				);
			} catch (error) {
				// Any other error, such as one from a failing reporter, may quote private data.
				const known = error instanceof ToolGuardError ? error : new ToolGuardError("UNAVAILABLE");
				return failure(known.message);
			}
		};
	}
	return Object.freeze(guarded);
}
