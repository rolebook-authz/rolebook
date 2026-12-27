/**
 * Serves the example on loopback only. The port is bound first (port 0 picks a free one), then the
 * app is built for exactly that origin; until then every request answers 503.
 */
import { attemptAll, closeAll, combineFailures } from "./cleanup.js";
import { LOOPBACK_HOST, loopbackOrigin, type ExampleKeys } from "./config.js";
import { openExample, type Example } from "./example.js";

export interface RunningExample {
	readonly example: Example;
	readonly origin: string;
	/** Stops the server, then closes the example, once. Every caller gets the same outcome. */
	stop(): Promise<void>;
}

export async function serveExample(options: {
	readonly databaseFile: string;
	readonly keys: ExampleKeys;
	readonly port: number;
}): Promise<RunningExample> {
	let handler: ((request: Request) => Response | Promise<Response>) | undefined;
	const server = Bun.serve({
		hostname: LOOPBACK_HOST,
		port: options.port,
		fetch: (request) =>
			handler === undefined ? new Response("Starting", { status: 503 }) : handler(request),
	});
	const stopServer = () => server.stop(true);
	try {
		const origin = loopbackOrigin(server.port ?? 0);
		const example = await openExample({
			databaseFile: options.databaseFile,
			origin,
			keys: options.keys,
		});
		handler = (request) => example.app.fetch(request);
		let stopPromise: Promise<void> | undefined;
		return {
			example,
			origin,
			stop() {
				stopPromise ??= closeAll([stopServer, () => example.close()]);
				return stopPromise;
			},
		};
	} catch (error) {
		throw combineFailures(error, ...(await attemptAll([stopServer])));
	}
}
