/**
 * Where the example keeps its data. Every script works on one SQLite file inside the example's own
 * `data/` directory (or a subdirectory of it), so nothing here can read, create or delete a file
 * anywhere else on the machine.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigurationError } from "./config.js";

export const DATA_DIRECTORY_ENV = "ROLEBOOK_EXAMPLE_DATA_DIR";
export const DATABASE_FILENAME = "app.db";

/** The example's root directory, resolved through symlinks. */
export const EXAMPLE_ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
/** The only directory the scripts may write: `examples/sharing-hono-sqlite/data`. */
export const DATA_ROOT = join(EXAMPLE_ROOT, "data");

function inside(root: string, candidate: string): boolean {
	const path = relative(root, candidate);
	return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/**
 * Resolves and creates the data directory: `DATA_ROOT`, or the value of
 * `ROLEBOOK_EXAMPLE_DATA_DIR` when it names `DATA_ROOT` or a directory below it. A path that
 * leaves `DATA_ROOT`, by `..` segments, an absolute path elsewhere or a symlink, is refused.
 */
export function resolveDataDirectory(env: Readonly<Record<string, string | undefined>>): string {
	const requested = env[DATA_DIRECTORY_ENV];
	if (requested !== undefined && (requested === "" || requested.includes("\0")))
		throw new ConfigurationError(`${DATA_DIRECTORY_ENV} must be a non-empty path`);
	const target = resolve(EXAMPLE_ROOT, requested ?? DATA_ROOT);
	// Checked on the spelling first, so a refused path is never created.
	if (!inside(DATA_ROOT, target))
		throw new ConfigurationError(`${DATA_DIRECTORY_ENV} must be inside ${DATA_ROOT}`);
	mkdirSync(target, { recursive: true });
	const real = realpathSync(target);
	// And again on the real path, so a symlinked directory cannot lead outside.
	if (!inside(realpathSync(DATA_ROOT), real))
		throw new ConfigurationError(`${DATA_DIRECTORY_ENV} must be inside ${DATA_ROOT}`);
	return real;
}

/** The canonical database file in a data directory the caller has already resolved. */
export function databaseFileIn(dataDirectory: string): string {
	const file = join(realpathSync(dataDirectory), DATABASE_FILENAME);
	try {
		if (lstatSync(file).isSymbolicLink())
			throw new ConfigurationError(`${file} is a symlink; refusing to open it`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return file;
}

export { inside as isInsideDirectory };
