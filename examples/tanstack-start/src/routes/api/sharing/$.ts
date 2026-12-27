import { createFileRoute } from "@tanstack/react-router";
import { sharingHandlers } from "../../../server/sharing-route.server.ts";

export const Route = createFileRoute("/api/sharing/$")({
	// `ANY`, not `POST`: a method the route leaves out would fall through to page rendering.
	server: { handlers: sharingHandlers },
});
