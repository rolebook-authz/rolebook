/**
 * A same-origin "browser" for client tests: a cookie jar and a `customFetchImpl` that hands each
 * request to `auth.handler` in-process, recording every URL and request. Nothing touches the
 * network or `globalThis.fetch`.
 */
export interface RecordedRequest {
	readonly url: string;
	readonly method: string;
	readonly headers: Headers;
	readonly body: string;
}

export function createBrowser(handler: (request: Request) => Promise<Response>, origin: string) {
	const cookies = new Map<string, string>();
	const requests: RecordedRequest[] = [];
	let intercept: ((request: RecordedRequest) => Response | undefined) | undefined;
	let before: ((request: RecordedRequest) => Promise<void> | void) | undefined;
	const fetchImpl = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const base = input instanceof Request ? input : new Request(String(input), init);
		const headers = new Headers(init?.headers ?? base.headers);
		headers.set("origin", origin);
		if (cookies.size > 0)
			headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
		const method = init?.method ?? base.method;
		const body =
			init?.body === undefined || init.body === null
				? method === "GET" || method === "HEAD"
					? ""
					: await base.clone().text()
				: String(init.body);
		const recorded: RecordedRequest = { url: base.url, method, headers, body };
		requests.push(recorded);
		await before?.(recorded);
		const replaced = intercept?.(recorded);
		if (replaced !== undefined) return replaced;
		const response = await handler(
			new Request(base.url, {
				method,
				headers,
				...(method === "GET" || method === "HEAD" ? {} : { body }),
				...(init?.signal ? { signal: init.signal } : {}),
			}),
		);
		for (const line of response.headers.getSetCookie()) {
			const [pair] = line.split(";");
			const index = pair?.indexOf("=") ?? -1;
			if (pair === undefined || index < 0) continue;
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (/max-age=0/i.test(line) || value === "") cookies.delete(name);
			else cookies.set(name, value);
		}
		return response;
	};
	return {
		cookies,
		requests,
		fetch: fetchImpl,
		intercept(next: ((request: RecordedRequest) => Response | undefined) | undefined) {
			intercept = next;
		},
		/** Await `hook` before each request reaches the server (hold a request until released). */
		before(hook: ((request: RecordedRequest) => Promise<void> | void) | undefined) {
			before = hook;
		},
		count(fragment: string): number {
			return requests.filter((request) => request.url.includes(fragment)).length;
		},
	};
}

/** Replace `globalThis.fetch` with a spy that throws, for the duration of `run`. */
export async function withoutGlobalFetch<T>(
	run: () => Promise<T>,
): Promise<{ result: T; calls: number }> {
	const original = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		throw new Error("globalThis.fetch must not be used");
	}) as unknown as typeof fetch;
	try {
		return { result: await run(), calls };
	} finally {
		globalThis.fetch = original;
	}
}
