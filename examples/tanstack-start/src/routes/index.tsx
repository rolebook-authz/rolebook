import { createFileRoute, redirect } from "@tanstack/react-router";
import { SEEDED_DOCUMENT_ID } from "../shared/document.ts";

export const Route = createFileRoute("/")({
	beforeLoad: () => {
		throw redirect({ to: "/documents/$documentId", params: { documentId: SEEDED_DOCUMENT_ID } });
	},
});
