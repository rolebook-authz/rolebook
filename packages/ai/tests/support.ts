import { createToolSession, type ToolSessionInput } from "../src/index.js";
import { sessionInput } from "./documents.js";

export * from "./documents.js";
export const sessionOf = (over?: Partial<ToolSessionInput>) =>
	createToolSession(sessionInput(over));
