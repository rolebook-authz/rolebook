/**
 * Deletes the example database, and nothing else: only `app.db` and its SQLite side files, only
 * inside the example's `data/` directory, only when the caller confirms. Stop any running server
 * first.
 */
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ConfigurationError } from "./config.js";
import { DATA_ROOT, DATABASE_FILENAME, isInsideDirectory } from "./paths.js";

const SIDE_FILES = ["", "-wal", "-shm", "-journal"] as const;

export function resetData(options: {
	readonly dataDirectory: string;
	readonly confirm: boolean;
}): readonly string[] {
	if (options.confirm !== true)
		throw new ConfigurationError("Refusing to reset without confirmation (pass --yes)");
	let directory: string;
	try {
		directory = realpathSync(options.dataDirectory);
	} catch {
		throw new ConfigurationError(`${options.dataDirectory} does not exist`);
	}
	if (!lstatSync(directory).isDirectory())
		throw new ConfigurationError(`${options.dataDirectory} is not a directory`);
	let dataRoot: string;
	try {
		dataRoot = realpathSync(DATA_ROOT);
	} catch {
		throw new ConfigurationError(`Refusing to reset outside ${DATA_ROOT}`);
	}
	if (!isInsideDirectory(dataRoot, directory))
		throw new ConfigurationError(`Refusing to reset outside ${DATA_ROOT}`);
	const removed: string[] = [];
	for (const suffix of SIDE_FILES) {
		const file = join(directory, `${DATABASE_FILENAME}${suffix}`);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(file);
		} catch {
			continue;
		}
		// A symlink or anything but a plain file is left alone: it could point outside.
		if (!stat.isFile()) throw new ConfigurationError(`${file} is not a regular file`);
		unlinkSync(file);
		removed.push(file);
	}
	return removed;
}
