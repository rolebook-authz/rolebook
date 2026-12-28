/** The server, seed and reset scripts share one local SQLite file below the example's data/ directory. */
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ConfigurationError, type Env, ROOT_ENV } from "./config.server.ts";

export const DATA_DIRECTORY_ENV = "ROLEBOOK_EXAMPLE_DATA_DIR";
const DATABASE_FILENAME = "app.db";

function databaseFiles(file: string): string[] {
	return [file, `${file}-wal`, `${file}-shm`, `${file}-journal`];
}

function inside(root: string, candidate: string): boolean {
	const path = relative(root, candidate);
	return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/**
 * Resolves and creates the data directory, refusing existing links before descending into them. The
 * root is never guessed from the working directory: a build cannot tell where the example is, so
 * the host names it.
 */
export function resolveDatabaseFile(env: Env, exampleRoot: string | undefined): string {
	if (exampleRoot === undefined || !isAbsolute(exampleRoot))
		throw new ConfigurationError(`${ROOT_ENV} must be the example's absolute path`);
	const root = realpathSync(exampleRoot);
	const dataRoot = join(root, "data");
	const target = resolve(dataRoot, env[DATA_DIRECTORY_ENV] ?? ".");
	const refused = new ConfigurationError(`${DATA_DIRECTORY_ENV} must be inside ${dataRoot}`);
	if (!inside(dataRoot, target)) throw refused;
	let directory = root;
	for (const part of relative(root, target).split(sep)) {
		directory = join(directory, part);
		const entry = lstatSync(directory, { throwIfNoEntry: false });
		if (entry && !entry.isDirectory()) throw refused;
		if (!entry) mkdirSync(directory, { recursive: true });
	}
	const file = join(directory, DATABASE_FILENAME);
	for (const path of databaseFiles(file)) {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (entry && (!entry.isFile() || entry.nlink !== 1))
			throw new ConfigurationError(`Refusing a link or non-regular file at ${path}`);
	}
	return file;
}

/** Deletes the database file and SQLite's side files, and nothing else. Stop the server first. */
export function deleteDatabase(file: string): readonly string[] {
	const removed: string[] = [];
	for (const path of databaseFiles(file)) {
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
		unlinkSync(path);
		removed.push(path);
	}
	return removed;
}
