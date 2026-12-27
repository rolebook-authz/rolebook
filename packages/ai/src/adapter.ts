/**
 * The boundary between Rolebook and one AI framework, for authors of trusted server adapters. An
 * adapter supplies the authenticated session, the tool names and the call IDs, so it is as trusted
 * as the server itself. Applications use `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` or
 * `@rolebook/mcp` instead.
 */
import { captureOptions } from "./capture.js";
import { createEngine, type Engine } from "./engine.js";
import { validateBindings } from "./registration.js";
import type { ToolBinding, ToolGuardOptions } from "./types.js";

export { captureOptions } from "./capture.js";
export type { Call, Engine, Target } from "./engine.js";
export { RESULT_WITHHELD } from "./errors.js";
export { validateBindings, type ToolRegistration } from "./registration.js";

/**
 * Checks the bindings and returns the operations that guard the named tools. `names` must hold every
 * tool that the framework can call. Throws `TypeError` for a tool without a binding, a binding
 * without a tool and a binding that cannot be enforced. Use `engine.bindings` after this call: it is
 * the frozen copy that the operations use. Each option is read once, and functions run as its methods.
 */
export function createToolEngine(
	names: readonly string[],
	bindings: Readonly<Record<string, ToolBinding>>,
	options: ToolGuardOptions,
): Engine {
	const captured = captureOptions(options);
	return createEngine(captured, validateBindings(names, bindings, captured));
}
