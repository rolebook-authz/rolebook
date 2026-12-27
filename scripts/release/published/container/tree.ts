import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CheckError } from "./task.ts";

type LockPackage = { version?: string; optional?: boolean };

/** The package name in a lock path such as `node_modules/a/node_modules/@scope/b`. */
export function packageName(path: string): string {
	return path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
}

function packageDirectories(root: string, base: string): string[] {
	const found: string[] = [];
	const visit = (directory: string, entries: Dirent[]) => {
		for (const entry of entries) {
			const path = `${directory}/${entry.name}`;
			if (!entry.isDirectory() && !entry.isFile()) throw new CheckError("INSTALL_TREE_INVALID");
			if (!entry.isDirectory()) continue;
			const children = readdirSync(join(root, path), { withFileTypes: true });
			const parent = directory.split("/");
			const inModules = parent.at(-1) === "node_modules";
			const inScope = parent.at(-2) === "node_modules" && parent.at(-1)?.startsWith("@");
			if ((inModules && !entry.name.startsWith("@")) || inScope) found.push(path);
			visit(path, children);
		}
	};
	visit(base, readdirSync(join(root, base), { withFileTypes: true }));
	return found;
}

/** Requires the installed packages to be the locked ones, as plain files inside the consumer. */
export function verifyTree(root: string, packages: Readonly<Record<string, LockPackage>>): number {
	const installed = packageDirectories(root, "node_modules");
	const expected = Object.entries(packages).filter(([path]) => path !== "");
	const known = new Set(expected.map(([path]) => path));
	const nested = installed.filter((path) => !known.has(path));
	// Packages ship folders named node_modules only by mistake or to replace a dependency.
	if (nested.length > 0) throw new CheckError("INSTALL_TREE_INVALID");
	const present = new Set(installed);
	for (const [path, locked] of expected) {
		const name = packageName(path);
		if (!present.has(path)) {
			// npm leaves out optional packages for other platforms.
			if (locked.optional) continue;
			throw new CheckError("INSTALL_TREE_INVALID", name);
		}
		const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
		if (manifest.name !== name || manifest.version !== locked.version)
			throw new CheckError("INSTALL_TREE_INVALID", name);
	}
	return installed.length;
}
