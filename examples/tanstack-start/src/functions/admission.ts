import { createMiddleware } from "@tanstack/react-start";
import { getRequestHeaders, setResponseHeader } from "@tanstack/react-start/server";
import { admitExpected } from "../server/admission.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";
import type { ExpectedScope } from "../shared/scope.ts";

const field = (input: unknown, name: string): unknown =>
	typeof input === "object" && input !== null
		? (input as Record<string, unknown>)[name]
		: undefined;
/** Anything unusable becomes "", which no document, person or organization has as its ID. */
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The input is a caller's claim: only its shape is checked here. */
function documentInput(input: unknown): { readonly id: string; readonly expected: ExpectedScope } {
	const expected = field(input, "expected");
	return {
		id: text(field(input, "id")),
		expected: { actor: text(field(expected, "actor")), tenant: text(field(expected, "tenant")) },
	};
}

/**
 * Function middleware: decides who is calling from the session, for every server function that
 * reads documents. A function is an HTTP endpoint of its own, so no route guard protects it.
 *
 * The session can change between a page's `beforeLoad` and its loader, even while one page renders.
 * The input therefore names the scope that the answer will be stored under, and any other session is
 * refused before anything is read.
 *
 * `admission` is always set here. A caller can put any key in `sendContext`, and this value is
 * merged over it.
 */
export const admission = createMiddleware({ type: "function" })
	.validator(documentInput)
	.server(async ({ next, data }) => {
		serverOnly("server-only:function-middleware");
		setResponseHeader("cache-control", "no-store");
		const admitted = await admitExpected(getRuntime(), getRequestHeaders(), data.expected);
		return next({ context: { admission: admitted } });
	});
