import { currentSession } from "../../../../lib/demo-session.ts";
import { readDocument } from "../../../../lib/documents.ts";

/** Decide on every request. Nothing about an answer may be built ahead of time or stored. */
export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store" };

export async function GET(_request: Request, { params }: RouteContext<"/api/documents/[id]">) {
	const { id } = await params;
	// The ID only picks a record inside the session's tenant. Nothing else is read from the request.
	const document = readDocument(currentSession(), id);
	return document === undefined
		? Response.json({ error: { code: "NOT_FOUND" } }, { status: 404, headers })
		: Response.json({ document }, { headers });
}
