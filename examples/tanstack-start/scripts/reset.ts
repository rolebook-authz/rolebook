/** `bun run reset -- --yes`: deletes the example's database file. Stop the server first. */

import { deleteDatabase, resolveDatabaseFile } from "../src/server/paths.server.ts";
import { EXAMPLE_ROOT } from "./example-root.ts";

const file = resolveDatabaseFile(process.env, EXAMPLE_ROOT);
if (process.argv.includes("--yes")) {
	const removed = deleteDatabase(file);
	console.log(removed.length === 0 ? "Nothing to delete" : `Deleted ${removed.join(", ")}`);
} else {
	console.error(`This deletes ${file}. Run it again with --yes.`);
	process.exitCode = 1;
}
