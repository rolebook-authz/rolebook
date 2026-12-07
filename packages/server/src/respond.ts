import type { WireIssue } from "@rolebook/http";

export function jsonResponse(status: number, body: unknown, headers: Headers): Response {
	headers.set("content-type", "application/json; charset=utf-8");
	return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
	status: number,
	code: string,
	message: string,
	headers: Headers,
	issues?: readonly WireIssue[],
	reason?: string,
): Response {
	const error: { code: string; message: string; issues?: readonly WireIssue[]; reason?: string } = {
		code,
		message,
	};
	if (issues !== undefined) error.issues = issues;
	if (reason !== undefined) error.reason = reason;
	return jsonResponse(status, { error }, headers);
}
