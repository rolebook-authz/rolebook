/** Stands in for the LLM: it asks for one tool call, then repeats what the tool answered. */
import { MockLanguageModelV4 } from "ai/test";
import type { Rename } from "./server.ts";

type Result = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const usage: Result["usage"] = {
	inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 0, text: 0, reasoning: 0 },
};

/** A real provider makes up the call ID. Here it is fixed, so each run gives the same result. */
export function scriptedModel(toolCallId: string, input: Rename): MockLanguageModelV4 {
	return new MockLanguageModelV4({
		doGenerate: async ({ prompt }): Promise<Result> => {
			const last = prompt.at(-1);
			const answer = last?.role === "tool" ? last.content.at(-1) : undefined;
			if (answer?.type !== "tool-result")
				return {
					content: [
						{
							type: "tool-call",
							toolName: "renameDocument",
							toolCallId,
							input: JSON.stringify(input),
						},
					],
					finishReason: { unified: "tool-calls", raw: undefined },
					usage,
					warnings: [],
				};
			const { output } = answer;
			const text =
				output.type === "execution-denied"
					? (output.reason ?? "Denied")
					: output.type === "json"
						? `Saved ${JSON.stringify(output.value)}`
						: String(output.value);
			return {
				content: [{ type: "text", text }],
				finishReason: { unified: "stop", raw: undefined },
				usage,
				warnings: [],
			};
		},
	});
}
