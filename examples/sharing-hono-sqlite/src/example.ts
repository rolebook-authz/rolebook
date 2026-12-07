/**
 * Wires the example together over one database file. Close order matters: the kit's Rolebook
 * connections first, then Better Auth's connection.
 */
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
	const app = createApp({ auth, kit, database, directory, origin: options.origin });
	let closed = false;
	return {
		app,
		auth,
		kit,
		database,
		directory,
		origin: options.origin,
		keys: options.keys,
		async close() {
			if (closed) return;
			closed = true;
			await kit.close();
			database.close(false);
		},
	};
}

export type Example = Awaited<ReturnType<typeof openExample>>;
