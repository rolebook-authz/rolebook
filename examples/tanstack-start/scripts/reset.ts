/** `bun run reset -- --yes`: deletes the example's database file. Stop the server first. */
import { deleteDatabase, resolveDatabaseFile } from "../src/server/paths.server.ts";

const file = resolveDatabaseFile(process.env);
if (process.argv.includes("--yes")) {
	const removed = deleteDatabase(file);
	console.log(removed.length === 0 ? "Nothing to delete" : `Deleted ${removed.join(", ")}`);
} else {
	console.error(`This deletes ${file}. Run it again with --yes.`);
	process.exitCode = 1;
}
