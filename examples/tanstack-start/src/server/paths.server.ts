/**
 * Where the example keeps its data: one SQLite file inside its own `data/` directory, or a
 * directory below it. A path that leads anywhere else is refused, so no script can read, create or
 * delete a file elsewhere on the machine. The server and the scripts run from the example's root.
 */
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { ConfigurationError, type Env } from "./config.server.ts";

export const DATA_DIRECTORY_ENV = "ROLEBOOK_EXAMPLE_DATA_DIR";
const DATABASE_FILENAME = "app.db";

function inside(root: string, candidate: string): boolean {
	const path = relative(root, candidate);
	return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** Resolves and creates the data directory, checking the spelling first and the real path after. */
export function resolveDatabaseFile(env: Env, exampleRoot = process.cwd()): string {
	const dataRoot = join(realpathSync(exampleRoot), "data");
	const target = resolve(dataRoot, env[DATA_DIRECTORY_ENV] ?? ".");
	const refused = new ConfigurationError(`${DATA_DIRECTORY_ENV} must be inside ${dataRoot}`);
	if (!inside(dataRoot, target)) throw refused;
	mkdirSync(target, { recursive: true });
	const directory = realpathSync(target);
	if (!inside(realpathSync(dataRoot), directory)) throw refused;
	const file = join(directory, DATABASE_FILENAME);
	if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
		throw new ConfigurationError(`${file} is a symlink; refusing to open it`);
	return file;
}

/** Deletes the database file and SQLite's side files, and nothing else. Stop the server first. */
export function deleteDatabase(file: string): readonly string[] {
	const removed: string[] = [];
	for (const path of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
		unlinkSync(path);
		removed.push(path);
	}
	return removed;
}
