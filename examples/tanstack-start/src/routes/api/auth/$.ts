import { createFileRoute } from "@tanstack/react-router";
import { handleAuthRequest } from "../../../server/auth.server.ts";
import { getRuntime } from "../../../server/runtime.server.ts";

export const Route = createFileRoute("/api/auth/$")({
	server: {
		handlers: { ANY: ({ request }) => handleAuthRequest(getRuntime().auth, request) },
	},
});
