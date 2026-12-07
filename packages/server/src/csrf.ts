/** True when the request is same-origin or carries no browser signal. */
export function csrfAllowed(request: Request, allowed: ReadonlySet<string>): boolean {
	const origin = request.headers.get("origin");
	if (origin !== null) return origin === new URL(request.url).origin || allowed.has(origin);
	const site = request.headers.get("sec-fetch-site");
	if (site !== null) return site === "same-origin";
	return true;
}
