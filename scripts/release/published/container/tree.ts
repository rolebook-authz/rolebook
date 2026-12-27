import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Reason } from "../reasons.ts";
import { CheckError } from "./task.ts";

type LockPackage = { version?: string };
/** The part of npm's own Arborist library that decides which packages an install leaves out. */
export type TreeBuilder = new (options: Record<string, unknown>) => {
	buildIdealTree(): Promise<{
		inventory: { values(): Iterable<{ location: string; name: string; inert: boolean }> };
	}>;
};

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

/**
 * Returns the locked packages that belong in an install on this machine. `npm ci` makes the same
 * plan from the same lock. It leaves out only optional packages for another platform or runtime,
 * and what only those need. An install can leave out more, because npm hides every failure to read
 * or unpack an optional package.
 */
export async function planTree(
	project: string,
	packages: Readonly<Record<string, LockPackage>>,
	Arborist: TreeBuilder,
	options: { cache: string; npm: string; registry: string },
): Promise<string[]> {
	const { inventory } = await new Arborist({
		path: project,
		cache: options.cache,
		registry: options.registry,
		npmVersion: options.npm,
		strictPeerDeps: true,
		// The lock is complete, so nothing is left to read. These keep it so.
		offline: true,
		save: false,
		allowGit: "none",
		allowRemote: "none",
		allowFile: "none",
		allowDirectory: "none",
	}).buildIdealTree();
	const planned: string[] = [];
	for (const { location, name, inert } of inventory.values()) {
		if (location === "") continue;
		// npm drops an optional package from the lock when it cannot read its registry record.
		if (!Object.hasOwn(packages, location)) throw new CheckError("INSTALL_INCOMPLETE", name);
		if (!inert) planned.push(location);
	}
	return planned;
}

/** Returns the installed locations. Each must be a locked package, as plain files and unlinked. */
export function readTree(root: string, packages: Readonly<Record<string, LockPackage>>): string[] {
	const installed = packageDirectories(root, "node_modules");
	for (const path of installed) {
		// Packages ship folders named node_modules only by mistake or to replace a dependency.
		if (!Object.hasOwn(packages, path)) throw new CheckError("INSTALL_TREE_INVALID");
		const name = packageName(path);
		let manifest: { name?: unknown; version?: unknown } | null;
		try {
			manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
		} catch {
			throw new CheckError("INSTALL_TREE_INVALID", name);
		}
		if (manifest?.name !== name || manifest.version !== packages[path]?.version)
			throw new CheckError("INSTALL_TREE_INVALID", name);
	}
	return installed;
}

/** Requires exactly the expected locations. Equal counts are not enough. */
export function requireLocations(
	found: unknown,
	expected: readonly string[],
	absent: Reason = "INSTALL_TREE_INVALID",
): void {
	if (!Array.isArray(found)) throw new CheckError("INSTALL_TREE_INVALID");
	const locations = new Set<unknown>(found);
	const missing = expected.find((path) => !locations.has(path));
	if (missing !== undefined) throw new CheckError(absent, packageName(missing));
	// With nothing missing, a longer list has an extra, repeated or malformed entry.
	if (found.length !== new Set(expected).size) throw new CheckError("INSTALL_TREE_INVALID");
}
