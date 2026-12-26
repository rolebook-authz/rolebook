/* oxlint-disable typescript/no-explicit-any -- inference matches a tool of any input and output */
import type { ChatMiddleware, InferToolInput, ModelMessage, ServerTool, Tool } from "@tanstack/ai";
import { assertBindings, createEngine, type Call } from "./engine.js";
import { RESULT_WITHHELD, ToolGuardError, type ToolGuardErrorCode } from "./errors.js";
import type {
	ToolBindingBase,
	ToolCallBinding,
	ToolEditBinding,
	ToolEditResult,
	ToolGuardOptions,
} from "./types.js";

export { ToolGuardError, type ToolGuardErrorCode } from "./errors.js";
export {
	createMemoryInvocationStore,
	type ToolInvocation,
	type ToolInvocationKey,
	type ToolInvocationStore,
} from "./invocations.js";
export { mcpStructuredContent } from "./project.js";
export {
	createToolSession,
	type ToolSession,
	type ToolSessionInput,
	type ToolSessionRun,
} from "./session.js";
export type {
	RedactedOutput,
	RedactedRecord,
	ToolCallRef,
	ToolEditResult,
	ToolOutputRule,
} from "./types.js";

/** The options of `guardTools()` without `approvals`: a call that a guardrail holds is refused. */
export type TanStackToolGuardOptions = Omit<ToolGuardOptions, "approvals">;

/** What every binding has. There is no `confirm`, and `describe` is never shown to anyone. */
export type TanStackToolBindingBase<Input = any> = Omit<ToolBindingBase<Input>, "confirm">;

/** A tool whose own server `execute` runs after the check. */
export interface TanStackToolCallBinding<Input = any> extends TanStackToolBindingBase<Input> {
	readonly output: ToolCallBinding<Input>["output"];
	readonly edit?: never;
}

/** A `toolDefinition()` without `execute` that Rolebook commits through the session's agent run. */
export interface TanStackToolEditBinding<Input = any> extends TanStackToolBindingBase<Input> {
	readonly edit: ToolEditBinding<Input>["edit"];
	readonly output?: never;
}

export type TanStackToolBinding<Input = any> =
	| TanStackToolCallBinding<Input>
	| TanStackToolEditBinding<Input>;

type AnyTool = Omit<Tool<any, any, string, any>, "execute"> & {
	readonly execute?: ((input: any, context?: any) => any) | undefined;
};
// A plain JSON Schema says nothing about the type, so its binding may name any input type.
type InputOf<TOOL> = unknown extends InferToolInput<TOOL> ? any : InferToolInput<TOOL>;

export interface GuardTanStackToolsOptions<
	TOOLS extends readonly AnyTool[],
> extends TanStackToolGuardOptions {
	/** One binding for each tool, by tool name. */
	readonly bindings: {
		readonly [NAME in TOOLS[number]["name"]]: TanStackToolBinding<
			InputOf<Extract<TOOLS[number], { readonly name: NAME }>>
		>;
	};
}

export interface GuardedTanStackTools {
	readonly tools: readonly ServerTool<any, any, string, any>[];
	/** Pass it to the same `chat()` call as `tools`, after every other middleware. */
	readonly middleware: ChatMiddleware;
}

type AnyRecord = Record<string, unknown>;
type HistoryCall = NonNullable<ModelMessage["toolCalls"]>[number];
type ChatRun = Parameters<NonNullable<ChatMiddleware["onConfig"]>>[0];

const EDIT_STATUS = new Set<unknown>(["committed", "replayed", "recovered"]);
/** Refusals that a guarded tool can give here. They hold no data, so they stay in the history. */
const FIXED_ERRORS = new Set<unknown>([
	...(
		[
			"INVALID_CONTEXT",
			"INVALID_INPUT",
			"REFUSED",
			"APPROVAL_MISMATCH",
			"CONFLICT",
			"NOT_COMMITTED",
			"OUTCOME_UNKNOWN",
			"UNAVAILABLE",
			"TOOL_FAILED",
		] satisfies ToolGuardErrorCode[]
	).map((code) => new ToolGuardError(code).message),
	RESULT_WITHHELD,
]);
const failure = (error: string) => ({ error });
const errorOf = (output: unknown) => (output as { error?: unknown } | null | undefined)?.error;
const statusOf = (output: unknown) => {
	const status = (output as Partial<ToolEditResult> | null | undefined)?.status;
	return EDIT_STATUS.has(status) ? { status } : undefined;
};

/** Neither side runs on this server, so no check could stop it. */
function assertServerTool(name: string, tool: AnyRecord): void {
	const side = tool.__toolSide;
	if (side !== undefined && side !== "server" && side !== "definition")
		throw new TypeError(`Tool "${name}" runs in the client, where no check can stop it`);
	if (runsAtProvider(tool))
		throw new TypeError(
			`Tool "${name}" runs at the model provider, where no check can stop it. A tool without execute must come from toolDefinition()`,
		);
}

// TanStack AI brands provider tools only in the type system. At run time they are the tools that
// have neither a side nor an `execute`.
const runsAtProvider = (tool: object) => {
	const { __toolSide: side, execute } = tool as AnyRecord;
	return "~provider" in tool || "~toolKind" in tool || (side === undefined && !execute);
};

/** These reach the client without a field check, so a redacted tool cannot use them. */
const drop = () => {};
const quiet = (context: object | undefined) => ({
	...context,
	emitCustomEvent: drop,
	emitActivity: drop,
	setResultMetadata: drop,
});

/** Identifies one call of the history. Providers may use an ID again in a later turn. */
const keyOf = ({ id, function: { name, arguments: args } }: HistoryCall) =>
	JSON.stringify([id, name, args]);

/** The input as the tool got it: parsed, then checked and transformed by its schema. */
async function inputOf(call: HistoryCall, schema: unknown): Promise<unknown> {
	const parsed: unknown = JSON.parse(call.function.arguments.trim() || "{}");
	const input = parsed && typeof parsed === "object" ? parsed : {};
	const standard = (
		schema as { "~standard"?: { validate?: (value: unknown) => any } } | undefined
	)?.["~standard"];
	if (!standard?.validate) return input;
	const checked = await standard.validate(input);
	if (checked.issues) throw new ToolGuardError("INVALID_INPUT");
	return checked.value;
}

/**
 * Wraps the tools of one `chat()` call of TanStack AI. Every tool needs a binding. Each call is
 * checked again right before it runs, and its result is redacted. Pass both `tools` and
 * `middleware` to `chat()`. Nothing here can approve a call: a call that a guardrail holds is
 * refused, and `onInternalError` receives the reason.
 */
export function guardTanStackTools<const TOOLS extends readonly AnyTool[]>(
	tools: TOOLS,
	options: GuardTanStackToolsOptions<TOOLS>,
): GuardedTanStackTools {
	if (!Array.isArray(tools)) throw new TypeError("guardTanStackTools() needs an array of tools");
	const sources = tools as readonly AnyTool[];
	const names = sources.map((tool) => tool.name);
	const quoted = names.map((name) => `"${name}"`).join(", ");
	if ((options as unknown as AnyRecord).approvals !== undefined)
		throw new TypeError(
			`Tools ${quoted} cannot use approvals: TanStack AI has no approval support`,
		);
	// Without a prototype, a tool may have any name, such as "__proto__".
	const bindings: Record<string, TanStackToolBinding> = Object.assign(
		Object.create(null),
		options.bindings,
	);
	for (const [index, name] of names.entries())
		if (names.indexOf(name) !== index) throw new TypeError(`Tool "${name}" is given twice`);
	assertBindings(names, bindings, options);
	for (const name of names) {
		const { describe: _describe, ...binding } = bindings[name] as TanStackToolBinding;
		if ((binding as AnyRecord).confirm)
			throw new TypeError(`Tool "${name}" cannot use confirm: TanStack AI has no approval support`);
		bindings[name] = binding as TanStackToolBinding;
	}
	const { authorizer, session, guardrails, invocations, onInternalError } = options;
	const engine = createEngine(
		{
			authorizer,
			session,
			...(guardrails === undefined ? {} : { guardrails }),
			...(invocations === undefined ? {} : { invocations }),
			...(onInternalError === undefined ? {} : { onInternalError }),
		},
		bindings,
	);

	/** The error to show for a call. A held call reads as refused, because nobody can approve it. */
	const refusal = (toolName: string, error: unknown): ToolGuardError => {
		if (!(error instanceof ToolGuardError)) {
			engine.report(error);
			return new ToolGuardError("UNAVAILABLE");
		}
		if (error.code !== "APPROVAL_REQUIRED") return error;
		engine.report(
			new Error(
				`A guardrail requires an approval for the tool "${toolName}". @rolebook/ai/tanstack does not support approvals, so it refused the call`,
			),
		);
		return new ToolGuardError("REFUSED");
	};

	const guarded: Record<string, ServerTool<any, any, string, any>> = Object.create(null);
	for (const source of sources) {
		const { name } = source;
		const binding = bindings[name] as TanStackToolBinding;
		assertServerTool(name, source as unknown as AnyRecord);
		const {
			execute,
			needsApproval,
			outputSchema,
			resultMetadataSchema,
			metadata,
			// Discovery runs through a tool of `chat()` itself, which has no binding.
			lazy: _lazy,
			approvalSchema: _approvalSchema,
			server: _server,
			client: _client,
			...rest
		} = source as AnyTool & AnyRecord;
		if (needsApproval)
			throw new TypeError(
				`Tool "${name}" cannot use needsApproval: TanStack AI has no approval support`,
			);
		if (binding.edit ? execute !== undefined : typeof execute !== "function")
			throw new TypeError(
				binding.edit
					? `Tool "${name}" has an edit binding, so it must not have its own execute`
					: `Tool "${name}" needs an execute function that runs on the server`,
			);
		const unrestricted = binding.output === "unrestricted";
		// `metadata.mcp` can link a UI resource, which `chat()` reads and sends to the client.
		const { mcp: _mcp, ...plainMetadata } = metadata ?? {};
		guarded[name] = Object.freeze({
			...(unrestricted
				? { ...rest, outputSchema, resultMetadataSchema, metadata }
				: // Symbol keys go too. One of them marks a nested agent, which streams its own output.
					{
						...Object.fromEntries(Object.entries(rest)),
						...(metadata === undefined ? {} : { metadata: plainMetadata }),
					}),
			__toolSide: "server",
			name,
			execute: async (input: unknown, context?: AnyRecord) => {
				const { toolCallId, abortSignal } = (context ?? {}) as Partial<Call>;
				const call = {
					toolName: name,
					...(toolCallId === undefined ? {} : { toolCallId }),
					...(abortSignal === undefined ? {} : { abortSignal }),
				};
				const target = execute && {
					execute: (value: unknown) =>
						execute.call(source, value, unrestricted ? context : quiet(context)),
				};
				try {
					return await engine.execute(call, input, target ?? {});
				} catch (error) {
					throw refusal(name, error);
				}
			},
		}) as unknown as ServerTool<any, any, string, any>;
	}

	/** The calls that `onGuardToolCall` decided, so their result comes from a guarded tool. */
	const decided = new WeakSet<object>();
	/** What one `chat()` run knows about its own calls. An older history has only the messages. */
	const runs = new WeakMap<object, { inputs: Map<string, unknown>; invalid: Set<string> }>();
	const runOf = (ctx: ChatRun) => {
		const run = runs.get(ctx) ?? { inputs: new Map(), invalid: new Set() };
		runs.set(ctx, run);
		return run;
	};
	const callOf = (call: HistoryCall) => ({ toolName: call.function.name, toolCallId: call.id });

	/** What the model may read of a result with the access the user has now. Never throws. */
	const review = async (
		ctx: ChatRun,
		call: HistoryCall | undefined,
		output: unknown,
	): Promise<unknown> => {
		const error = errorOf(output);
		if (FIXED_ERRORS.has(error)) return { error };
		const binding = call && bindings[call.function.name];
		if (!binding) return failure(RESULT_WITHHELD);
		const { inputs, invalid } = runOf(ctx);
		const key = keyOf(call);
		// The tool did not run, and the text describes only the model's own arguments.
		if (invalid.has(key) && typeof error === "string") return { error };
		if (binding.edit) {
			return statusOf(output) ?? failure(new ToolGuardError("OUTCOME_UNKNOWN").message);
		}
		const { name } = call.function;
		try {
			const input = inputs.has(key)
				? inputs.get(key)
				: await inputOf(call, guarded[name]?.inputSchema);
			return await engine.redactForModel(callOf(call), input, output);
		} catch (reason) {
			// The tool already ran, so the text of a refused call would be wrong here.
			refusal(name, reason);
			return failure(RESULT_WITHHELD);
		}
	};

	const middleware: ChatMiddleware = {
		name: "rolebook",
		async onConfig(ctx, config) {
			for (const tool of config.tools)
				if (runsAtProvider(tool)) assertServerTool(tool.name, tool as unknown as AnyRecord);
			const calls = new Map<unknown, HistoryCall>();
			const providerMessages = await Promise.all(
				(config.providerMessages ?? config.messages).map((message) => {
					for (const call of message.toolCalls ?? []) calls.set(call.id, call);
					// The nearest earlier call with this ID, before a later message replaces it.
					return message.role === "tool"
						? reviewMessage(ctx, calls.get(message.toolCallId), message)
						: withoutProviderResults(message);
				}),
			);
			// Only what the provider gets. The stored conversation keeps its results, so access that
			// comes back shows them again.
			return { providerMessages };
		},
		async onGuardToolCall(ctx, { toolCall, tool, toolName, toolCallId, args }) {
			decided.add(toolCall);
			try {
				// Not only the name: `chat()` may have been given the original tool.
				if (!tool?.execute || tool.execute !== guarded[toolName]?.execute)
					throw new ToolGuardError("REFUSED");
				await engine.check({ toolName, toolCallId }, args);
				runOf(ctx).inputs.set(keyOf(toolCall), args);
				return undefined;
			} catch (error) {
				return { type: "skip", result: failure(refusal(toolName, error).message) };
			}
		},
		async onAfterToolCall(ctx, { toolCall, toolName, ok, result }) {
			const known = decided.has(toolCall);
			if (!ok) {
				if (!known) runOf(ctx).invalid.add(keyOf(toolCall));
				return undefined;
			}
			const binding = bindings[toolName];
			const replace = (value: unknown) =>
				({ type: "replaceResult", result: value, metadata: {} }) as const;
			if (!known) {
				// Another middleware answered the call, for example from a cache. No check has run.
				if (binding?.output !== "unrestricted") return replace(await review(ctx, toolCall, result));
				try {
					const input = await inputOf(toolCall, guarded[toolName]?.inputSchema);
					await engine.check(callOf(toolCall), input);
					return undefined;
				} catch (error) {
					return replace(failure(refusal(toolName, error).message));
				}
			}
			// The receipt is for your code, not for the model. The result of a call is already redacted.
			const status = binding?.edit && statusOf(result);
			return status && replace(status);
		},
	};

	async function reviewMessage(
		ctx: ChatRun,
		call: HistoryCall | undefined,
		message: ModelMessage,
	): Promise<ModelMessage> {
		if (call && bindings[call.function.name]?.output === "unrestricted") return message;
		let output: unknown = message.content;
		if (typeof output === "string") {
			try {
				output = JSON.parse(output);
			} catch {
				// Plain text stays a string, which is never a record.
			}
		}
		const shown = await review(ctx, call, output);
		const error = errorOf(shown);
		// Built anew, because `error` and `metadata` of the message can repeat the raw result.
		return {
			role: "tool",
			content: JSON.stringify(shown),
			...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
			...(message.id === undefined ? {} : { id: message.id }),
			...(message.error === undefined || typeof error !== "string" ? {} : { error }),
		};
	}

	return Object.freeze({
		tools: Object.freeze(names.map((name) => guarded[name] as ServerTool<any, any, string, any>)),
		middleware: Object.freeze(middleware),
	});
}

/** A provider keeps the result of a tool it ran in the metadata of the call. No check covers it. */
function withoutProviderResults(message: ModelMessage): ModelMessage {
	if (!message.toolCalls) return message;
	return {
		...message,
		toolCalls: message.toolCalls.map((call) => {
			const { metadata, ...rest } = call;
			return (metadata as AnyRecord | undefined)?.providerExecuted === true ? rest : call;
		}),
	};
}
