/* oxlint-disable typescript/no-explicit-any -- inference matches a tool of any input and output */
import type { Tool, ToolSet } from "ai";
import { assertBindings, createEngine, type Call, type Engine, type Target } from "./engine.js";
import { ToolGuardError } from "./errors.js";
import type {
	RedactedOutput,
	ToolBinding,
	ToolCallBinding,
	ToolEditBinding,
	ToolEditResult,
	ToolGuardApproval,
	ToolGuardOptions,
} from "./types.js";

// The SDK's own InferToolInput rejects a ToolSet member under exactOptionalPropertyTypes.
type InputOf<TOOL> = TOOL extends Tool<infer INPUT, any> ? INPUT : never;

/** One binding for each tool, typed by that tool's input. */
export type ToolBindings<TOOLS extends ToolSet> = {
	readonly [NAME in keyof TOOLS]: ToolBinding<InputOf<TOOLS[NAME]>>;
};

type GuardedOutput<TOOL, BINDING> = BINDING extends ToolEditBinding
	? ToolEditResult
	: BINDING extends ToolCallBinding & { readonly output: "unrestricted" }
		? TOOL extends Tool<any, infer OUTPUT>
			? OUTPUT
			: never
		: RedactedOutput;

/** The same tools with the same inputs. A redacted tool returns `RedactedOutput`. */
export type GuardedTools<TOOLS extends ToolSet, BINDINGS> = {
	[NAME in keyof TOOLS]: Tool<
		InputOf<TOOLS[NAME]>,
		GuardedOutput<TOOLS[NAME], NAME extends keyof BINDINGS ? BINDINGS[NAME] : never>
	>;
};

export interface GuardToolsOptions<
	TOOLS extends ToolSet,
	BINDINGS extends ToolBindings<TOOLS> = ToolBindings<TOOLS>,
> extends ToolGuardOptions {
	readonly bindings: BINDINGS;
}

type ToolRecord = Record<string, unknown>;
interface Guarded {
	readonly engine: Engine;
	readonly targets: Readonly<Record<string, (extra: object) => Target>>;
}
const guardedTools = new WeakMap<object, Guarded>();

/** The parts of the SDK's call options that are used. The rest is passed to the tool untouched. */
interface SdkCall {
	readonly toolCallId?: string;
	readonly messages?: unknown;
	readonly abortSignal?: AbortSignal;
}
const callOf = (toolName: string, options: SdkCall): Call => ({
	toolName,
	...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
	...(options.messages === undefined ? {} : { messages: options.messages }),
	...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
});

/**
 * Wraps the tools of one request, for AI SDK 6 and 7 and for `@ai-sdk/mcp` clients. Every tool
 * needs a binding. Each call is checked again right before it runs, and its result is redacted.
 */
export function guardTools<const TOOLS extends ToolSet, const BINDINGS extends ToolBindings<TOOLS>>(
	tools: TOOLS,
	options: GuardToolsOptions<TOOLS, BINDINGS>,
): GuardedTools<TOOLS, BINDINGS> {
	const names = Object.keys(tools);
	const bindings: Record<string, ToolBinding> = { ...options.bindings };
	assertBindings(names, bindings, options);
	const engine = createEngine(options, bindings);
	const targets: Record<string, (extra: object) => Target> = Object.create(null);
	const result: Record<string, ToolRecord> = {};
	for (const name of names) {
		const source = tools[name] as unknown as ToolRecord;
		const binding = bindings[name] as ToolBinding;
		const { execute, needsApproval, toModelOutput, outputSchema: _schema, ...rest } = source;
		if (source.isProviderExecuted === true)
			throw new TypeError(`Tool "${name}" runs at the model provider, where no check can stop it`);
		if (binding.edit ? execute !== undefined : typeof execute !== "function")
			throw new TypeError(
				binding.edit
					? `Tool "${name}" has an edit binding, so it must not have its own execute`
					: `Tool "${name}" needs an execute function that runs on the server`,
			);
		const target = (extra: object): Target => ({
			...(typeof execute === "function"
				? { execute: (input: unknown) => execute.call(source, input, extra) }
				: {}),
			needsApproval: (input) =>
				typeof needsApproval === "function"
					? needsApproval.call(source, input, extra)
					: needsApproval === true,
		});
		targets[name] = target;
		const unrestricted = binding.output === "unrestricted";
		result[name] = {
			...rest,
			// A redacted result no longer matches the tool's own output schema.
			...(unrestricted && _schema !== undefined ? { outputSchema: _schema } : {}),
			needsApproval: async (input: unknown, sdk: SdkCall) =>
				(await engine.approval(callOf(name, sdk), input, target(sdk))).type === "user-approval",
			execute: (input: unknown, sdk: SdkCall) =>
				engine.execute(callOf(name, sdk), input, target(sdk)),
			...(unrestricted
				? toModelOutput === undefined
					? {}
					: { toModelOutput }
				: { toModelOutput: modelOutput(engine, name, binding) }),
		};
	}
	Object.freeze(result);
	guardedTools.set(result, { engine, targets });
	return result as unknown as GuardedTools<TOOLS, BINDINGS>;
}

const EDIT_STATUS = new Set<unknown>(["committed", "replayed", "recovered"]);

/**
 * Replaces the tool's own `toModelOutput`, which could close over the raw record. Old results in
 * the message history come from the client, so they are redacted again with current access.
 */
function modelOutput(engine: Engine, toolName: string, binding: ToolBinding) {
	return async (value: { toolCallId: string; input: unknown; output: unknown }) => {
		if (binding.edit) {
			const status = (value.output as { status?: unknown } | null)?.status;
			return EDIT_STATUS.has(status)
				? { type: "json", value: { status } }
				: { type: "error-text", value: new ToolGuardError("OUTCOME_UNKNOWN").message };
		}
		try {
			const call = { toolName, toolCallId: value.toolCallId };
			const redacted = await engine.redactForModel(call, value.input, value.output);
			return { type: "json", value: JSON.parse(JSON.stringify(redacted)) };
		} catch (error) {
			return { type: "error-text", value: (error as ToolGuardError).message };
		}
	};
}

interface ApprovalCall {
	readonly toolCall: {
		readonly toolName: string;
		readonly toolCallId: string;
		readonly input: unknown;
	};
	readonly messages: unknown;
	readonly toolsContext?: unknown;
}

/**
 * The `toolApproval` function of AI SDK 7 for tools from `guardTools()`. Pass the object that
 * `guardTools()` returned. A call to any other tool is denied. It decides only what to ask:
 * `execute` checks the call again. AI SDK 6 uses the guarded tools' `needsApproval` instead.
 */
export function guardedToolApproval(
	tools: object,
): (options: ApprovalCall) => Promise<ToolGuardApproval> {
	const guarded = guardedTools.get(tools);
	if (!guarded) throw new TypeError("guardedToolApproval() needs the result of guardTools()");
	return async ({ toolCall, messages, toolsContext }) => {
		const { toolName, toolCallId, input } = toolCall;
		const target = guarded.targets[toolName];
		if (!target) return { type: "denied", reason: new ToolGuardError("REFUSED").message };
		const context = (toolsContext as Record<string, unknown> | undefined)?.[toolName];
		const extra = { toolCallId, messages, context };
		return guarded.engine.approval({ toolName, toolCallId, messages }, input, target(extra));
	};
}
