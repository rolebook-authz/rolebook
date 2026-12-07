/**
 * A small cookie-keeping HTTP client that behaves like a same-origin browser tab: it sends the
 * app's `Origin` and keeps the session cookie Better Auth sets. The demo uses it over real loopback
 * HTTP; the smoke test passes the Hono app's `fetch` instead.
 */
import { ORGANIZATION_HEADER } from "./directory.js";

export type Fetch = (request: Request) => Response | Promise<Response>;

export interface AgentRequest {
	readonly method?: string;
	readonly body?: unknown;
	readonly organizationId?: string;
	readonly headers?: Readonly<Record<string, string>>;
	/** Override the `Origin` header; `null` sends none. */
	readonly origin?: string | null;
}

export interface AgentResponse<T = unknown> {
	readonly status: number;
	readonly body: T;
}

export class Agent {
	readonly #cookies = new Map<string, string>();

	constructor(
		readonly origin: string,
		readonly fetch: Fetch = (request) => globalThis.fetch(request, { redirect: "manual" }),
	) {}

	async request<T = unknown>(path: string, init: AgentRequest = {}): Promise<AgentResponse<T>> {
		const headers = new Headers(init.headers);
		if (init.body !== undefined && !headers.has("content-type"))
			headers.set("content-type", "application/json");
		const origin = init.origin === undefined ? this.origin : init.origin;
		if (origin !== null) headers.set("origin", origin);
		if (init.organizationId !== undefined) headers.set(ORGANIZATION_HEADER, init.organizationId);
		if (this.#cookies.size > 0)
			headers.set(
				"cookie",
				[...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; "),
			);
		const response = await this.fetch(
			new Request(new URL(path, this.origin), {
				method: init.method ?? (init.body === undefined ? "GET" : "POST"),
				headers,
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
			}),
		);
		for (const line of response.headers.getSetCookie()) {
			const [pair = ""] = line.split(";");
			const index = pair.indexOf("=");
			if (index < 0) continue;
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (value === "" || /max-age=0/i.test(line)) this.#cookies.delete(name);
			else this.#cookies.set(name, value);
		}
		const text = await response.text();
		let body: unknown = text;
		if (text.length > 0 && response.headers.get("content-type")?.includes("json"))
			body = JSON.parse(text);
		return { status: response.status, body: body as T };
	}

	async signIn(email: string, password: string): Promise<void> {
		const response = await this.request("/api/auth/sign-in/email", { body: { email, password } });
		if (response.status !== 200)
			throw new Error(`sign-in for ${email} failed with ${response.status}`);
	}

	/** One Sharing operation for the selected organization, as `@rolebook/client` would send it. */
	sharing<T = unknown>(
		operation: string,
		organizationId: string,
		body: unknown,
		init: Omit<AgentRequest, "body" | "organizationId"> = {},
	): Promise<AgentResponse<T>> {
		return this.request<T>(`/api/sharing/v1/${operation}`, {
			...init,
			method: "POST",
			body,
			organizationId,
		});
	}

	readDocument<T = unknown>(organizationId: string, documentId: string) {
		return this.request<T>(`/api/documents/${documentId}`, { organizationId });
	}
}
