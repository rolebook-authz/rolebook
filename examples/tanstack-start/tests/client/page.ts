import { setSystemTime } from "bun:test";
/**
 * Opens the built app in a DOM: takes the server's HTML, runs its inline scripts, then loads the
 * browser build from `dist/client`, which hydrates the page. Requests go to the real server.
 */
import { readdirSync } from "node:fs";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient } from "@tanstack/react-query";
import { installPinnedNode, readMatrix } from "../../../../.github/scripts/runtime-check.ts";
import { Browser, startApp } from "../server/harness.ts";

interface Match {
	readonly id: string;
	readonly status: string;
	readonly loaderData?: unknown;
	readonly error?: unknown;
	readonly meta?: unknown;
	readonly context: Record<string, unknown>;
}
/** The parts of the page's router that the tests look into, some of them private to it. */
interface PageRouter {
	readonly options: { readonly context: { readonly queryClient: QueryClient } };
	readonly state: { readonly matches: readonly Match[] };
	readonly _committed: readonly Match[];
	readonly _cache: ReadonlyMap<string, Match>;
}
const pageRouter = () => (globalThis as unknown as { __TSR_ROUTER__: PageRouter }).__TSR_ROUTER__;

/** A request stopped on its way out or back, until the test lets it continue. */
export interface Held {
	/** Resolves when a matching request has been stopped. */
	readonly stopped: Promise<undefined>;
	readonly release: () => void;
	/** Resolves with the answer's status once the page has been given it. */
	readonly answered: Promise<number>;
}

type Rule = {
	readonly match: (url: URL) => boolean;
	readonly at: "request" | "response";
	readonly stop: () => void;
	readonly released: Promise<undefined>;
	readonly done: (status: number) => void;
};

export async function openPage(path: string) {
	const app = await startApp({ node: installPinnedNode(readMatrix().current) });
	const browser = new Browser(app.origin);
	const html = await (await browser.fetch(path)).text();

	const native = {
		AbortController,
		AbortSignal,
		crypto,
		Headers,
		ReadableStream,
		Request,
		Response,
	};
	GlobalRegistrator.register({
		url: new URL(path, app.origin).href,
		// The stylesheet and the module script count as loaded. The script is imported below.
		settings: { handleDisabledFileLoadingAsSuccess: true },
	});
	Object.assign(globalThis, native);

	let rule: Rule | undefined;
	const lost: Rule["match"][] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(
				new URL(input instanceof Request ? input.url : input, app.origin),
				init,
			);
			const url = new URL(request.url);
			const failure = lost.findIndex((match) => match(url));
			if (failure >= 0) {
				lost.splice(failure, 1);
				throw new TypeError("Failed to fetch");
			}
			const held = rule?.match(url) ? rule : undefined;
			if (held) rule = undefined;
			const send = async () =>
				browser.fetch(url.href, {
					method: request.method,
					headers: [...request.headers, ["sec-fetch-site", "same-origin"]],
					...(request.method === "GET" ? {} : { body: await request.arrayBuffer() }),
				});
			if (held?.at === "request") {
				held.stop();
				await held.released;
			}
			const response = await send();
			if (held?.at === "response") {
				held.stop();
				await held.released;
			}
			if (held) setTimeout(() => held.done(response.status));
			// No abort here on purpose: the page has to cope with an answer that arrives anyway.
			return response;
		},
		{ preconnect: () => {} },
	);
	// The kit records each unfinished change under a Web Lock, which this DOM does not have.
	let queue: Promise<unknown> = Promise.resolve();
	Object.defineProperty(navigator, "locks", {
		value: {
			request(_name: string, ...rest: unknown[]) {
				const work = rest.at(-1) as () => unknown;
				const result = queue.then(() => work());
				queue = result.catch(() => {});
				return result;
			},
		},
	});

	document.write(html);
	for (const script of document.querySelectorAll("script:not([src])")) {
		Object.defineProperty(document, "currentScript", { value: script, configurable: true });
		// oxlint-disable-next-line eslint/no-eval -- these are the page's own inline scripts
		(0, eval)(script.textContent ?? "");
	}
	const assets = new URL("../../dist/client/assets/", import.meta.url);
	const entry = readdirSync(assets).find((name) => /^index-.*\.js$/.test(name));
	await import(new URL(entry ?? "", assets).href);

	const text = () => document.querySelector("main")?.textContent ?? "";
	const until = async (what: string, check: () => unknown) => {
		const deadline = performance.now() + 20_000;
		while (!check()) {
			if (performance.now() > deadline)
				throw new Error(`Waited for ${what}. The page says: ${text()}`);
			await Bun.sleep(5);
		}
	};
	const button = (name: string) =>
		[...document.querySelectorAll("button")].find((element) => element.textContent === name);
	// Until React has hydrated the page, a click on it does nothing.
	await until("hydration", () =>
		Object.keys(document.querySelector("main button") ?? {}).some((key) =>
			key.startsWith("__react"),
		),
	);
	return {
		app,
		text,
		until,
		async click(name: string) {
			await until(`the button "${name}"`, () => {
				const found = button(name);
				return found && found.getAttribute("aria-disabled") !== "true";
			});
			button(name)?.click();
		},
		async signInAs(person: string) {
			await until("the sign-in page", () => text().includes("Sign in as"));
			document.querySelector<HTMLInputElement>(`input[value="${person}"]`)?.click();
			const password = document.querySelector<HTMLInputElement>('input[type="password"]');
			if (password) password.value = app.password;
			button("Sign in")?.click();
		},
		/** Stops the next request whose URL matches. */
		hold(at: Rule["at"], match: Rule["match"]): Held {
			const stopped = Promise.withResolvers<undefined>();
			const released = Promise.withResolvers<undefined>();
			const answered = Promise.withResolvers<number>();
			rule = {
				at,
				match,
				stop: () => stopped.resolve(undefined),
				released: released.promise,
				done: answered.resolve,
			};
			return {
				stopped: stopped.promise,
				release: () => released.resolve(undefined),
				answered: answered.promise,
			};
		},
		/** For each of `matches`, loses the next request it fits, before the server gets it. */
		lose(...matches: Rule["match"][]) {
			lost.push(...matches);
		},
		/** The page's title, and the message above the page if there is one. */
		title: () => document.title,
		alert: () => document.querySelector('.frame > [role="alert"]')?.textContent ?? "",
		/** Everything the page's router holds: what it shows, what it committed and what it cached. */
		routed(): string {
			const { state, _committed, _cache } = pageRouter();
			return JSON.stringify(
				[...state.matches, ..._committed, ..._cache.values()].map(
					({ id, status, loaderData, error, meta, context }) => {
						const { queryClient: _, session: __, ...own } = context;
						return { id, status, loaderData, error, meta, own };
					},
				),
			);
		},
		/** Everything the page's query cache holds, as text. */
		cached(): string {
			const { queryClient } = pageRouter().options.context;
			return JSON.stringify(
				queryClient
					.getQueryCache()
					.getAll()
					.map(({ queryKey, state }) => [queryKey, state.data]),
			);
		},
		/** Comes back to the tab a minute later, when its data is stale, and waits for the new read. */
		async returnToTab(read: Held) {
			setSystemTime(Date.now() + 60_000);
			document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
			await read.stopped;
			setSystemTime();
		},
		async close() {
			await GlobalRegistrator.unregister();
			await app.stop();
		},
	};
}
