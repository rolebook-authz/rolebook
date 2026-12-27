import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { closeRuntime } from "./server/runtime.server.ts";

/** The built server: Start's own entry, plus the shutdown hook the Node host calls. */
export default {
	...createServerEntry({ fetch: (request, options) => handler.fetch(request, options) }),
	close: closeRuntime,
};
