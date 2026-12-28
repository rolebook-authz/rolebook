/** The server's long-lived objects, built once per process from the environment. */
import { createAuth } from "./auth.server.ts";
import {
	deriveKeys,
	type Env,
	ORIGIN_ENV,
	parseOrigin,
	ROOT_ENV,
	SECRET_ENV,
} from "./config.server.ts";
import { openConnection, openExecutor } from "./database.server.ts";
import { createDirectory } from "./directory.server.ts";
import { resolveDatabaseFile } from "./paths.server.ts";
import { serverOnly } from "./server-only.server.ts";
import { createDocumentAdapter, createDocumentSharing } from "./sharing.server.ts";

export function openRuntime(env: Env, options: { readonly seeding?: boolean } = {}) {
	const keys = deriveKeys(env[SECRET_ENV]);
	const origin = parseOrigin(ORIGIN_ENV, env[ORIGIN_ENV]);
	const file = resolveDatabaseFile(env, env[ROOT_ENV]);
	const database = openConnection(file);
	const authDatabase = openConnection(file);
	const executor = openExecutor(file);
	const directory = createDirectory(database);
	const adapter = createDocumentAdapter(executor);
	return {
		keys,
		origin,
		database,
		executor,
		directory,
		adapter,
		auth: createAuth({ database: authDatabase, directory, keys, origin, ...options }),
		sharing: createDocumentSharing({ adapter, directory, keys }),
		async close() {
			await executor.close();
			authDatabase.close();
			database.close();
		},
	};
}

export type Runtime = ReturnType<typeof openRuntime>;

let current: Runtime | undefined;

/** The running server's runtime. Opened on first use, after the host has set its root and origin. */
export function getRuntime(): Runtime {
	serverOnly("server-only:runtime");
	current ??= openRuntime(process.env);
	return current;
}

/** Closes the runtime if it was opened. The host calls this after its last response. */
export async function closeRuntime(): Promise<void> {
	const closing = current;
	current = undefined;
	await closing?.close();
}
