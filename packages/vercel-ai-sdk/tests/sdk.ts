/** Drives the real generateText and streamText of AI SDK 6 and 7 with a scripted model. */
import * as sdk7 from "ai";
import * as sdk6 from "ai-v6";
import { MockLanguageModelV3, simulateReadableStream } from "ai-v6/test";
import { MockLanguageModelV4 } from "ai/test";
import { guardedToolApproval } from "../src/index.js";

const usage = {
	inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 1, text: 1, reasoning: 0 },
};
export interface ModelCall {
	readonly toolName: string;
	readonly toolCallId: string;
	readonly input: unknown;
}
/** One model step: a tool call, or the closing text. */
const step = (call: ModelCall | undefined) => ({
	content: call
		? [{ type: "tool-call", ...call, input: JSON.stringify(call.input) }]
		: [{ type: "text", text: "done" }],
	finishReason: call
		? { unified: "tool-calls", raw: undefined }
		: { unified: "stop", raw: undefined },
	usage,
	warnings: [],
});

export interface Turn {
	readonly tools: object;
	readonly messages: any[];
	/** What the model asks for first. Without it, the model only closes the turn. */
	readonly call?: ModelCall;
}
export interface TurnResult {
	/** The history after this turn. */
	readonly messages: any[];
	/** Everything the model was shown, as one string. */
	readonly prompt: string;
	readonly approvals: { approvalId: string; reason?: string }[];
	readonly parts: any[];
}
/** The SDK infers from one fixed tool set. These drivers take any. */
type Loose = (options: object) => any;
export type Sdk = (turn: Turn) => Promise<TurnResult>;

const finish = (messages: any[], added: any[], calls: any[], steps: any[]): TurnResult => {
	const parts = steps.flatMap((item) => item.content);
	return {
		messages: [...messages, ...added],
		prompt: JSON.stringify(calls.map((item) => item.prompt)),
		approvals: parts.filter((part) => part.type === "tool-approval-request" && !part.isAutomatic),
		parts,
	};
};

export const generate7: Sdk = async ({ tools, messages, call }) => {
	const model = new MockLanguageModelV4({
		doGenerate: (call ? [step(call), step(undefined)] : [step(undefined)]) as never,
	});
	const result = await (sdk7.generateText as Loose)({
		model,
		tools,
		messages,
		toolApproval: guardedToolApproval(tools),
		stopWhen: sdk7.isStepCount(3),
	});
	return finish(messages, result.responseMessages, model.doGenerateCalls, result.steps);
};

export const generate6: Sdk = async ({ tools, messages, call }) => {
	const model = new MockLanguageModelV3({
		doGenerate: (call ? [step(call), step(undefined)] : [step(undefined)]) as never,
	});
	const result = await (sdk6.generateText as Loose)({
		model,
		tools,
		messages,
		stopWhen: sdk6.stepCountIs(3),
	});
	return finish(messages, result.response.messages, model.doGenerateCalls, result.steps);
};

export const stream7: Sdk = async ({ tools, messages, call }) => {
	const chunks = (item: ModelCall | undefined) => ({
		stream: simulateReadableStream({
			chunks: [
				{ type: "stream-start", warnings: [] },
				...(item
					? [{ type: "tool-call", ...item, input: JSON.stringify(item.input) }]
					: [
							{ type: "text-start", id: "1" },
							{ type: "text-delta", id: "1", delta: "done" },
							{ type: "text-end", id: "1" },
						]),
				{ type: "finish", finishReason: step(item).finishReason, usage },
			],
		}),
	});
	const model = new MockLanguageModelV4({
		doStream: (call ? [chunks(call), chunks(undefined)] : [chunks(undefined)]) as never,
	});
	const result = (sdk7.streamText as Loose)({
		model,
		tools,
		messages,
		toolApproval: guardedToolApproval(tools),
		stopWhen: sdk7.isStepCount(3),
	});
	const steps = await result.steps;
	return finish(messages, await result.responseMessages, model.doStreamCalls, steps);
};

export const sdks: readonly (readonly [string, Sdk])[] = [
	["AI SDK 7 generateText", generate7],
	["AI SDK 7 streamText", stream7],
	["AI SDK 6 generateText", generate6],
];

export const ask = (text = "go") => [{ role: "user", content: text }];
export const answer = (turn: TurnResult, approved: boolean) => [
	...turn.messages,
	{
		role: "tool",
		content: turn.approvals.map(({ approvalId }) => ({
			type: "tool-approval-response",
			approvalId,
			approved,
		})),
	},
];
