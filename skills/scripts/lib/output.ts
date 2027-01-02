import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { BuildFailure, SKILLS_ROOT } from "./manifest.js";

function overlaps(left: string, right: string): boolean {
	// Treat aliases on case-insensitive filesystems as the same path.
	const a = left.normalize().toLowerCase();
	const b = right.normalize().toLowerCase();
	return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

/** Only the tool's own standard outputs may be cleared. Custom destinations must start empty. */
export function prepareOutput(
	kind: "bundle" | "snippets",
	path: string,
	inputs: readonly string[],
): string {
	const out = resolve(SKILLS_ROOT, path);
	const rel = relative(SKILLS_ROOT, out);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new BuildFailure(path, "output directory must stay inside skills/");
	}
	let current = SKILLS_ROOT;
	for (const part of rel.split(sep)) {
		current = resolve(current, part);
		const entry = lstatSync(current, { throwIfNoEntry: false });
		if (!entry) break;
		if (!entry.isDirectory()) {
			throw new BuildFailure(path, "output directory must stay inside skills/ without symlinks");
		}
	}
	const realOut = resolve(realpathSync(SKILLS_ROOT), rel);
	const reserved = ["src", "shared", "scripts", "tests", "public", "node_modules"];
	if (
		reserved.some((dir) => overlaps(out, resolve(SKILLS_ROOT, dir))) ||
		inputs.some((input) => overlaps(out, resolve(input)) || overlaps(realOut, realpathSync(input)))
	) {
		throw new BuildFailure(path, "output directory overlaps an input");
	}
	const owned =
		kind === "bundle" ? rel === "dist" || rel === `.release${sep}dist` : rel === ".snippets";
	if (owned) {
		rmSync(out, { recursive: true, force: true });
	} else if (lstatSync(out, { throwIfNoEntry: false }) && readdirSync(out).length) {
		throw new BuildFailure(path, "custom output directory must be empty");
	}
	mkdirSync(out, { recursive: true });
	return out;
}
