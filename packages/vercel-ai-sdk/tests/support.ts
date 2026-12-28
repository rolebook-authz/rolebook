import { createToolSession, type ToolSessionInput } from "@rolebook/ai";
import { sessionInput } from "../../ai/tests/documents.js";

export * from "../../ai/tests/documents.js";
export const sessionOf = (over?: Partial<ToolSessionInput>) =>
	createToolSession(sessionInput(over));
