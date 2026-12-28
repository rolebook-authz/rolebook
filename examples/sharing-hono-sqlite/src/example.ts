/**
 * Wires the example together over one database file. Close order matters: Rolebook's connections
 * first (the agent stack's, then the kit's), then Better Auth's connection. The same order unwinds
 * a failed start, and a failure to close one never skips the others.
 */
import { callerOf } from "./agent-runs/caller.js";
import { type AgentStack, createAgentStack, ExampleClosedError } from "./agent-runs/stack.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth.js";
import { attemptAll, closeAll, combineFailures } from "./cleanup.js";
import type { ExampleKeys } from "./config.js";
import { openAuthDatabase } from "./database.js";
import { createDirectory } from "./directory.js";
import type { DocumentAction } from "./document.js";
import { createSharingKit, type SharingKit } from "./sharing.js";

export async function openExample(options: {
	/** Absolute canonical path of the SQLite file; created when absent. */
	readonly databaseFile: string;
	/** The one origin the app is served from, for example `http://127.0.0.1:8787`. */
	readonly origin: string;
	readonly keys: ExampleKeys;
	/** Instead of `OPEN_DOCUMENT_ACTION`. The test of the README's first change passes it. */
	readonly openDocumentAction?: DocumentAction;
}) {
	const database = openAuthDatabase(options.databaseFile);
	const closeDatabase = () => database.close(false);
	let kit: SharingKit;
	try {
		kit = await createSharingKit(database, options.keys);
	} catch (error) {
		throw combineFailures(error, ...(await attemptAll([closeDatabase])));
	}
	let agents: Promise<AgentStack> | undefined;
	let closing = false;
	const closeSteps = [
		async () => {
			// A stack that failed to start closed its own connections, and told its caller why.
			const stack = await agents?.catch(() => undefined);
			await stack?.close();
		},
		() => kit.close(),
		closeDatabase,
	];
	try {
		const auth = createAuth({ database, kit, keys: options.keys, origin: options.origin });
		const directory = createDirectory(auth, database);
		// Built on first use: it loads the active policy, whose table the migration creates. Never once
		// the example is closing, because nothing would close its connections.
		const agentStack = (): Promise<AgentStack> => {
			if (closing) return Promise.reject(new ExampleClosedError());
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
		const app = createApp({
			auth,
			kit,
			database,
			directory,
			agentStack,
			origin: options.origin,
			openDocumentAction: options.openDocumentAction,
		});
		let closePromise: Promise<void> | undefined;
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
			/** Closes once. Every caller gets the same completion or the same failure. */
			close(): Promise<void> {
				closing = true;
				closePromise ??= closeAll(closeSteps);
				return closePromise;
			},
		};
	} catch (error) {
		throw combineFailures(error, ...(await attemptAll(closeSteps)));
	}
}

export type Example = Awaited<ReturnType<typeof openExample>>;
