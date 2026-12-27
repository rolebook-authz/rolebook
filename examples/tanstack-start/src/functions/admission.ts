import { createMiddleware } from "@tanstack/react-start";
import { getRequestHeaders, setResponseHeader } from "@tanstack/react-start/server";
import { admit } from "../server/admission.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";

/**
 * Function middleware: decides who is calling from the session, for every server function that
 * reads or writes documents. A function is an HTTP endpoint of its own, so no route guard protects
 * it.
 *
 * `admission` is always set here. A caller can put any key in `sendContext`, and this value is
 * merged over it.
 */
export const admission = createMiddleware({ type: "function" }).server(async ({ next }) => {
	serverOnly("server-only:function-middleware");
	setResponseHeader("cache-control", "no-store");
	return next({ context: { admission: await admit(getRuntime(), getRequestHeaders()) } });
});
