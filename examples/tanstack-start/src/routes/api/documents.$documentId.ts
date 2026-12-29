import { createFileRoute } from "@tanstack/react-router";
import { requireTenant } from "../../middleware/require-tenant.ts";
import { readDocument } from "../../server/documents.server.ts";
import { getRuntime } from "../../server/runtime.server.ts";

/** A plain HTTP read for clients outside the app. The page uses a server function instead. */
export const Route = createFileRoute("/api/documents/$documentId")({
	server: {
		middleware: [requireTenant],
		handlers: {
			GET: async ({ context, params }) => {
				const document = await readDocument(getRuntime(), context.tenant, params.documentId);
				const headers = { "cache-control": "no-store" };
				return document === undefined
					? Response.json({ error: { code: "NOT_FOUND" } }, { status: 404, headers })
					: Response.json({ document }, { headers });
			},
		},
	},
});
