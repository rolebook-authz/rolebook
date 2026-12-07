import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * Register a happy-dom window for the component tests, keeping Bun's own Web Crypto (the kit's
 * digests and keys) and Fetch classes in place: the tests talk to the real Sharing HTTP handler,
 * and a server-side `Request` must keep headers (such as the demo's session cookie) that a
 * browser `Request` forbids.
 */
if (!GlobalRegistrator.isRegistered) {
	const native = {
		crypto: globalThis.crypto,
		fetch: globalThis.fetch,
		Request: globalThis.Request,
		Response: globalThis.Response,
		Headers: globalThis.Headers,
		AbortController: globalThis.AbortController,
		AbortSignal: globalThis.AbortSignal,
	};
	GlobalRegistrator.register({ url: "http://app.test/" });
	for (const [name, value] of Object.entries(native)) {
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	}
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
