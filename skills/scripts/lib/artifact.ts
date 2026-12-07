import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { BuildFailure } from "./manifest.js";

/** Sha256 of every regular file. Symlinks and other non-regular entries are rejected. */
export function hashArtifact(dir: string): Record<string, string> {
	const root = lstatSync(dir);
	if (root.isSymbolicLink()) {
		throw new BuildFailure(dir, "symlinked artifact root is not allowed");
	}
	if (!root.isDirectory()) {
		throw new BuildFailure(dir, "artifact root must be a real directory");
	}
	// A normal object drops a root "__proto__" filename. Null-prototype keeps every name.
	const record: Record<string, string> = Object.create(null);
	for (const file of walk(dir)) {
		const path = artifactKey(dir, file);
		if (Object.hasOwn(record, path)) {
			throw new BuildFailure(file, `duplicate artifact path ${path}`);
		}
		record[path] = createHash("sha256").update(readFileSync(file)).digest("hex");
	}
	return record;
}

/** Platform separators become `/`. A backslash inside a filename stays a different path. */
function artifactKey(root: string, file: string): string {
	return relative(root, file).split(sep).join("/");
}

function walk(dir: string): string[] {
	const files: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = resolve(dir, name);
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			throw new BuildFailure(path, "symlinks are not allowed in the artifact");
		}
		if (stat.isDirectory()) {
			files.push(...walk(path));
			continue;
		}
		if (!stat.isFile()) {
			throw new BuildFailure(path, "artifact entries must be regular files");
		}
		files.push(path);
	}
	return files.sort();
}
