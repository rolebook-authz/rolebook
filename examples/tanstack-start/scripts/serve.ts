/**
 * The Node host: serves the built assets and passes everything else to the built Start handler, on
 * loopback only. Node runs this file directly; `bun run start` starts it on the pinned Node.
 */
import { fileURLToPath } from "node:url";
import { serve } from "srvx/node";
import { staticMiddleware } from "srvx/static";
import {
	CORS_ORIGIN_ENV,
	deriveKeys,
	LOOPBACK_HOST,
	ORIGIN_ENV,
	parseOrigin,
	parsePort,
	ROOT_ENV,
	SECRET_ENV,
} from "../src/server/config.server.ts";
import { resolveDatabaseFile } from "../src/server/paths.server.ts";
import { EXAMPLE_ROOT } from "./example-root.ts";

type StartServer = {
	fetch(request: Request): Response | Promise<Response>;
	close(): Promise<void>;
};

// A wrong setting stops the process here, before the port opens. The app reads the same settings
// again when it loads. The data directory comes last, because this creates it if it is missing.
const port = parsePort(process.env.PORT);
deriveKeys(process.env[SECRET_ENV]);
const corsOrigin = process.env[CORS_ORIGIN_ENV];
if (corsOrigin !== undefined) parseOrigin(CORS_ORIGIN_ENV, corsOrigin);
resolveDatabaseFile(process.env, EXAMPLE_ROOT);

let origin: string | undefined;
let app: StartServer | undefined;

const server = serve({
	hostname: LOOPBACK_HOST,
	port,
	silent: true,
	gracefulShutdown: false,
	maxRequestBodySize: 1_048_576,
	middleware: [
		(request, next) => {
			// The request URL is built from the Host header. Answering only the bound address keeps a
			// DNS name that was pointed at 127.0.0.1 away from every handler.
			if (origin === undefined || new URL(request.url).origin !== origin)
				return new Response("Unknown host", { status: 421 });
			return next();
		},
		staticMiddleware({ dir: fileURLToPath(new URL("../dist/client", import.meta.url)) }),
	],
	fetch: (request) => app?.fetch(request) ?? new Response("Starting", { status: 503 }),
});

async function stop(): Promise<void> {
	await server.close();
	await app?.close();
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		stop().then(
			() => process.exit(0),
			(error: unknown) => {
				console.error(error);
				process.exit(1);
			},
		);
	});

try {
	await server.ready();
	const address = server.node?.server?.address();
	if (typeof address !== "object" || address === null) throw new Error("The server has no address");
	const bound = `http://${LOOPBACK_HOST}:${address.port}`;
	// The app reads these when it loads, so it is imported only once the port is known.
	process.env[ORIGIN_ENV] = bound;
	process.env[ROOT_ENV] = EXAMPLE_ROOT;
	const entry: { default: StartServer } = await import("../dist/server/server.js" as string);
	app = entry.default;
	origin = bound;
	console.log(`Listening on ${bound} (Node ${process.versions.node})`);
} catch (error) {
	await stop();
	throw error;
}
