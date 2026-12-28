import { lstatSync, readFileSync } from "node:fs";

const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** Reads a file that a container wrote. A link, a special file or an oversized one is not read. */
export function readStageFile(path: string): string | undefined {
	const file = lstatSync(path, { throwIfNoEntry: false });
	return file?.isFile() && file.size <= MAX_FILE_BYTES ? readFileSync(path, "utf8") : undefined;
}
