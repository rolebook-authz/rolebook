/* oxlint-disable typescript/no-explicit-any -- inference matches a tool of any input and output */
import {
	ToolGuardError,
	type ToolBinding,
	type ToolBindingBase,
	type ToolCallBinding,
	type ToolEditBinding,
	type ToolEditResult,
	type ToolGuardErrorCode,
	type ToolGuardOptions,
} from "@rolebook/ai";
import {
	captureOptions,
	createToolEngine,
	RESULT_WITHHELD,
	validateBindings,
	type Call,
} from "@rolebook/ai/adapter";
import type { ChatMiddleware, InferToolInput, ModelMessage, ServerTool, Tool } from "@tanstack/ai";

/** The engine options without `approvals`: a call that a guardrail holds is refused. */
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

/** One allowed call, from its guard to the hook that sees its result. */
interface Flight {
	readonly toolName: string;
	readonly toolCallId: string;
	/** The input of the last check that allowed the call. */
	input: unknown;
	/** Only exactly one run names the result. More than one says that the match is ambiguous. */
	runs: number;
	/** The redacted result. It is frozen, so the same reference is the same value. */
	output?: unknown;
	/** The status of an edit, copied before any other middleware can reach the result. */
	editStatus?: unknown;
}
type GuardDecision =
	| {
			readonly kind: "refused";
			readonly result: { readonly error: string };
			/** What an earlier decision of the same call allowed. It can have run already. */
			readonly flight: Flight | undefined;
	  }
	| { readonly kind: "allowed"; readonly flight: Flight };

const EDIT_STATUS = new Set<unknown>(["committed", "replayed", "recovered"]);
/** The output limit of the model cut the call off. */
const TRUNCATED_CALL = "The tool call was interrupted before it could run.";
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
	TRUNCATED_CALL,
]);
const failure = (error: string) => ({ error });
const replace = (value: unknown) =>
	({ type: "replaceResult", result: value, metadata: {} }) as const;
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
	// Each option is read once. The rest of this function uses only these copies.
	const { bindings: given } = options;
	const captured = captureOptions(options);
	if (captured.approvals !== undefined)
		throw new TypeError(
			`Tools ${quoted} cannot use approvals: TanStack AI has no approval support`,
		);
	for (const [index, name] of names.entries())
		if (names.indexOf(name) !== index) throw new TypeError(`Tool "${name}" is given twice`);
	// Without a prototype, a tool may have any name, such as "__proto__".
	const undescribed: Record<string, ToolBinding> = Object.create(null);
	const checked = validateBindings(names, given, captured);
	for (const name of names) {
		const { describe: _describe, ...binding } = checked[name] as ToolBinding;
		if (binding.confirm)
			throw new TypeError(`Tool "${name}" cannot use confirm: TanStack AI has no approval support`);
		undescribed[name] = binding as ToolBinding;
	}
	const engine = createToolEngine(names, undescribed, captured);
	const { bindings } = engine;

	/** The error to show for a call. A held call reads as refused, because nobody can approve it. */
	const refusal = (toolName: string, error: unknown): ToolGuardError => {
		if (!(error instanceof ToolGuardError)) {
			engine.report(error);
			return new ToolGuardError("UNAVAILABLE");
		}
		if (error.code !== "APPROVAL_REQUIRED") return error;
		engine.report(
			new Error(
				`A guardrail requires an approval for the tool "${toolName}". @rolebook/tanstack-ai does not support approvals, so it refused the call`,
			),
		);
		return new ToolGuardError("REFUSED");
	};

	const guarded: Record<string, ServerTool<any, any, string, any>> = Object.create(null);
	/**
	 * `execute` does not get the call object, so it finds its call by name, ID and the input object
	 * that `chat()` passes on from the guard. If two calls match, neither result is trusted.
	 */
	const flights = new Set<Flight>();
	const startFlight = (toolName: string, toolCallId: unknown, input: unknown) => {
		const found = [...flights].filter(
			(flight) =>
				flight.toolName === toolName &&
				flight.toolCallId === toolCallId &&
				Object.is(flight.input, input),
		);
		for (const flight of found) flight.runs += found.length;
		return found[0];
	};
	for (const source of sources) {
		const { name } = source;
		const binding = bindings[name] as ToolBinding;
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
				const flight = startFlight(name, toolCallId, input);
				try {
					const output = await engine.execute(call, input, target ?? {});
					if (flight && binding.edit) flight.editStatus = statusOf(output)?.status;
					else if (flight) flight.output = output;
					return output;
				} catch (error) {
					throw refusal(name, error);
				}
			},
		}) as unknown as ServerTool<any, any, string, any>;
	}

	/** What one `chat()` run knows about its own calls. An older history has only the messages. */
	interface Run {
		readonly inputs: Map<string, unknown>;
		readonly decisions: Map<object, GuardDecision>;
		/** A check can still be waiting when the run ends. It must not leave anything behind. */
		ended: boolean;
	}
	const runs = new WeakMap<object, Run>();
	const runOf = (ctx: ChatRun): Run => {
		const run = runs.get(ctx) ?? { inputs: new Map(), decisions: new Map(), ended: false };
		runs.set(ctx, run);
		return run;
	};
	/** Takes the decision of a call, so nothing later can use it again. */
	const takeDecision = (ctx: ChatRun, toolCall: object): GuardDecision | undefined => {
		const { decisions } = runOf(ctx);
		const decision = decisions.get(toolCall);
		decisions.delete(toolCall);
		if (decision?.flight) flights.delete(decision.flight);
		return decision;
	};
	/** A run can end between the guard and the result, for example when it is aborted. */
	const endRun = (ctx: ChatRun) => {
		const run = runOf(ctx);
		run.ended = true;
		for (const toolCall of run.decisions.keys()) takeDecision(ctx, toolCall);
		run.inputs.clear();
	};
	const callOf = (call: HistoryCall) => ({ toolName: call.function.name, toolCallId: call.id });

	/** Messages can come from a browser, so a call may have no usable name. */
	const bindingOf = (call: HistoryCall | undefined) => {
		const name: unknown = call?.function?.name;
		return typeof name === "string" ? bindings[name] : undefined;
	};

	/** What the model may read of a result with the access the user has now. Never throws. */
	const review = async (
		ctx: ChatRun,
		call: HistoryCall | undefined,
		output: unknown,
	): Promise<unknown> => {
		const error = errorOf(output);
		if (FIXED_ERRORS.has(error)) return { error };
		const binding = bindingOf(call);
		if (!call || !binding) return failure(RESULT_WITHHELD);
		const { inputs } = runOf(ctx);
		const key = keyOf(call);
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
			const calls = new Map<unknown, HistoryCall | undefined>();
			let seenInAssistant = new Set<string>();
			const index = (call: HistoryCall | null) => {
				const id: unknown = call?.id;
				if (!call || typeof id !== "string" || id.length === 0) return;
				// Two calls of one turn share this ID, so its result could belong to either.
				calls.set(id, seenInAssistant.has(id) ? undefined : call);
				seenInAssistant.add(id);
			};
			const providerMessages = await Promise.all(
				(config.providerMessages ?? config.messages).map((message) => {
					if (message.role === "assistant") message.toolCalls?.forEach(index);
					else seenInAssistant = new Set();
					// The nearest earlier call with this ID, before a later message replaces it. An empty
					// or missing ID is never a key.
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
			const run = runOf(ctx);
			const { inputs, decisions } = run;
			try {
				// Not only the name: `chat()` may have been given the original tool.
				if (!tool?.execute || tool.execute !== guarded[toolName]?.execute)
					throw new ToolGuardError("REFUSED");
				if (!run.ended) await engine.check({ toolName, toolCallId }, args);
				if (run.ended) throw new ToolGuardError("REFUSED");
				inputs.set(keyOf(toolCall), args);
				// A call that is checked again keeps its flight, so an earlier run of it still counts.
				const flight: Flight = decisions.get(toolCall)?.flight ?? {
					toolName,
					toolCallId,
					input: args,
					runs: 0,
				};
				flight.input = args;
				flights.add(flight);
				decisions.set(toolCall, { kind: "allowed", flight });
				return undefined;
			} catch (error) {
				const result = Object.freeze(failure(refusal(toolName, error).message));
				if (!run.ended) {
					const flight = takeDecision(ctx, toolCall)?.flight;
					decisions.set(toolCall, { kind: "refused", result, flight });
				}
				return { type: "skip", result };
			}
		},
		async onAfterToolCall(ctx, { toolCall, toolName, ok, result, error, metadata }) {
			const decision = takeDecision(ctx, toolCall);
			const binding = bindings[toolName];
			const hasMetadata = metadata !== undefined;
			// The run has ended, so nothing here knows whether the edit ran. Only a refusal is certain.
			if (!decision && binding?.edit && runOf(ctx).ended)
				return replace(await review(ctx, toolCall, { error: errorOf(result) }));
			if (!decision) return ok ? answered(ctx, toolCall, result) : notRun(binding, error);
			// Rolebook decided this call. An earlier middleware may have changed the result since.
			if (decision.kind === "refused" && binding?.edit && decision.flight?.runs)
				return replace(failure(new ToolGuardError("OUTCOME_UNKNOWN").message));
			if (decision.kind === "refused")
				return result !== decision.result || hasMetadata ? replace(decision.result) : undefined;
			if (!ok)
				return replace(
					failure((error instanceof ToolGuardError ? error : refusal(toolName, error)).message),
				);
			const { runs: count, output, editStatus } = decision.flight;
			// The receipt is for your code, not for the model.
			if (binding?.edit)
				return replace(
					(count === 1 && statusOf({ status: editStatus })) ||
						failure(new ToolGuardError("OUTCOME_UNKNOWN").message),
				);
			if (binding?.output === "unrestricted") return undefined;
			// `chat()` passes a missing result on as null.
			if (count === 1 && result === (output ?? null))
				return hasMetadata ? replace(result) : undefined;
			return replace(await review(ctx, toolCall, result));
		},
		onFinish: endRun,
		onAbort: endRun,
		onError: endRun,
	};

	/** The call failed before the guard. The error can quote values, so the model gets fixed text. */
	function notRun(binding: ToolBinding | undefined, error: unknown) {
		if (!binding) return replace(failure(new ToolGuardError("REFUSED").message));
		if ((error as { code?: unknown } | null | undefined)?.code === "max_tokens")
			return replace(failure(TRUNCATED_CALL));
		engine.report(error);
		return replace(failure(new ToolGuardError("INVALID_INPUT").message));
	}

	/** Another middleware answered the call, for example from a cache. No check has run. */
	async function answered(ctx: ChatRun, toolCall: HistoryCall, result: unknown) {
		const { name } = toolCall.function;
		const binding = bindings[name];
		if (!binding?.edit && binding?.output !== "unrestricted")
			return replace(await review(ctx, toolCall, result));
		try {
			const input = await inputOf(toolCall, guarded[name]?.inputSchema);
			await engine.check(callOf(toolCall), input);
		} catch (error) {
			return replace(failure(refusal(name, error).message));
		}
		if (!binding.edit) return undefined;
		// Nothing was committed here, so no status in the result can be true.
		engine.report(
			new Error(
				`Edit tool "${name}" was skipped before Rolebook could run it. Exclude edit tools from caching or skip middleware.`,
			),
		);
		return replace(failure(new ToolGuardError("REFUSED").message));
	}

	async function reviewMessage(
		ctx: ChatRun,
		call: HistoryCall | undefined,
		message: ModelMessage,
	): Promise<ModelMessage> {
		if (bindingOf(call)?.output === "unrestricted") return message;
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

const isRecord = (value: unknown): value is AnyRecord =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const byProvider = (metadata: unknown) =>
	(metadata as AnyRecord | null | undefined)?.providerExecuted === true;

/**
 * A provider keeps the result of a tool it ran in the metadata of the call, and messages from a
 * client repeat it in the metadata of the message. No check covers either.
 */
function withoutProviderResults(message: ModelMessage): ModelMessage {
	const strippedIds = new Set<unknown>();
	const toolCalls = message.toolCalls?.map((call) => {
		if (!byProvider(call?.metadata)) return call;
		strippedIds.add(call.id);
		const { metadata: _metadata, ...rest } = call;
		return rest;
	});
	const shown = toolCalls ? { ...message, toolCalls } : message;
	const metadata: unknown = message.metadata;
	const tanstack = isRecord(metadata) ? metadata.tanstack : undefined;
	const wire = isRecord(tanstack) ? tanstack.toolCallMetadata : undefined;
	if (!isRecord(metadata) || !isRecord(tanstack) || !isRecord(wire)) return shown;
	const entries = Object.entries(wire);
	const kept = entries.filter(([id, value]) => !strippedIds.has(id) && !byProvider(value));
	if (kept.length === entries.length) return shown;
	const { metadata: _metadata, ...rest } = shown;
	const left = withEntry(
		metadata,
		"tanstack",
		withEntry(tanstack, "toolCallMetadata", Object.fromEntries(kept)),
	);
	return Object.keys(left).length === 0 ? rest : { ...rest, metadata: left };
}

/** A copy with one value replaced, or left out when the new value is empty. */
function withEntry(record: AnyRecord, key: string, value: AnyRecord): AnyRecord {
	const { [key]: _old, ...rest } = record;
	return Object.keys(value).length === 0 ? rest : { ...rest, [key]: value };
}
