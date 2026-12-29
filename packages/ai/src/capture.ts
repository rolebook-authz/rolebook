import type { ToolGuardOptions } from "./types.js";

type Method = (this: unknown, ...args: never[]) => unknown;

/** Calls a method on the object it was read from, so that object may be an instance of a class. */
export const on = <T>(receiver: unknown, method: T): T =>
	((...args: never[]) => (method as Method).apply(receiver, args)) as T;

/**
 * Reads each engine option once, by ordinary access, and returns a frozen copy. Every later step
 * then uses the same values, also when a getter would answer differently the next time. Functions
 * still run as methods of `options`. Objects, such as the authorizer and the stores, stay the same
 * objects. Call it first in an adapter that passes the options on more than once.
 */
export function captureOptions(options: ToolGuardOptions): ToolGuardOptions {
	const { authorizer, session, guardrails, approvals, invocations, onInternalError } = options;
	const method = <T>(value: T): T => (typeof value === "function" ? on(options, value) : value);
	return Object.freeze({
		authorizer,
		session: method(session),
		// Only a missing option is left out. Another wrong value, such as null, still fails closed.
		...(guardrails === undefined ? {} : { guardrails: method(guardrails) }),
		...(approvals === undefined ? {} : { approvals: method(approvals) }),
		...(invocations === undefined ? {} : { invocations }),
		...(onInternalError === undefined ? {} : { onInternalError: method(onInternalError) }),
	});
}
