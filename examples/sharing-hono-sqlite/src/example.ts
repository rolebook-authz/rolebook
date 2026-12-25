/**
 * Wires the example together over one database file. Close order matters: Rolebook's connections
 * first, then Better Auth's connection.
 */
import { callerOf } from "./agent-runs/caller.js";
import { type AgentStack, createAgentStack } from "./agent-runs/stack.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth.js";
import type { ExampleKeys } from "./config.js";
import { openAuthDatabase } from "./database.js";
import { createDirectory } from "./directory.js";
import { createSharingKit } from "./sharing.js";

export async function openExample(options: {
	/** Absolute canonical path of the SQLite file; created when absent. */
	readonly databaseFile: string;
	/** The one origin the app is served from, for example `http://127.0.0.1:8787`. */
	readonly origin: string;
	readonly keys: ExampleKeys;
}) {
	const database = openAuthDatabase(options.databaseFile);
	let kit: Awaited<ReturnType<typeof createSharingKit>>;
	try {
		kit = await createSharingKit(database, options.keys);
	} catch (error) {
		database.close();
		throw error;
	}
	const auth = createAuth({ database, kit, keys: options.keys, origin: options.origin });
	const directory = createDirectory(auth, database);
	// Built on first use: it loads the active policy, whose table the migration creates.
	let agents: Promise<AgentStack> | undefined;
	const agentStack = () => {
		agents ??= createAgentStack({
			databaseFile: options.databaseFile,
			origin: options.origin,
			keys: options.keys,
			getContext: (request) => callerOf(request, directory, database),
		}).catch((error: unknown) => {
			agents = undefined;
			throw error;
		});
		return agents;
	};
	const app = createApp({ auth, kit, database, directory, agentStack, origin: options.origin });
	let closed = false;
	return {
		app,
		auth,
		kit,
		database,
		databaseFile: options.databaseFile,
		directory,
		agentStack,
		origin: options.origin,
		keys: options.keys,
		async close() {
			if (closed) return;
			closed = true;
			try {
				await (await agents)?.close();
			} finally {
				try {
					await kit.close();
				} finally {
					database.close(false);
				}
			}
		},
	};
}

export type Example = Awaited<ReturnType<typeof openExample>>;
