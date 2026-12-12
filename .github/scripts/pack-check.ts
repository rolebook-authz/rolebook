/**
 * Checks what each publishable package would put on npm. Run it after building every package:
 * a tarball may hold only the manifest, licence files, READMEs, built output in dist/, (for the
 * root) the security policy and the three public docs the README and SECURITY.md link to, and
 * (for packages/http) openapi.json, (for packages/scalars-p1) the public P1 fixture corpus and
 * (for packages/query-testkit) the packaged broken examples under fixtures/broken, which it must
 * hold in full: the nine examples and application.ts.
 * Source, tests, config, and the internal specs and research
 * notes under docs/ must never ship.
 */

import { missingPublicationFiles, publicationFileAllowed } from "./publication-files.ts";

type Manifest = {
	name?: string;
	license?: string;
	private?: boolean;
	workspaces?: string[];
	exports?: unknown;
};

/** Relative archive paths named by an export map. Conditions that are not files are ignored. */
function exportTargets(value: unknown, prefix: string, into: string[]) {
	if (typeof value === "string") {
		if (value.startsWith("./")) into.push(prefix + value.slice(2));
		return;
	}
	if (!value || typeof value !== "object") return;
	for (const nested of Object.values(value as Record<string, unknown>)) {
		exportTargets(nested, prefix, into);
	}
}

const root = (await Bun.file("package.json").json()) as Manifest;
const directories = ["."];
for (const pattern of root.workspaces ?? []) {
	for await (const match of new Bun.Glob(`${pattern}/package.json`).scan(".")) {
		directories.push(match.replace(/\/package\.json$/, ""));
	}
}

const failures: string[] = [];
for (const directory of directories.sort()) {
	const manifest = (await Bun.file(`${directory}/package.json`).json()) as Manifest;
	if (manifest.private) continue;
	const label = manifest.name ?? directory;
	if (manifest.license !== "Apache-2.0") failures.push(`${label}: license is ${manifest.license}`);

	const pack = Bun.spawnSync(["bun", "pm", "pack", "--dry-run"], { cwd: directory });
	if (pack.exitCode !== 0) {
		failures.push(`${label}: bun pm pack failed\n${pack.stderr.toString()}`);
		continue;
	}
	const files = [...pack.stdout.toString().matchAll(/^packed \S+ (.+)$/gm)].map((line) => line[1]);
	for (const required of missingPublicationFiles(directory, files))
		failures.push(`${label}: ${required} is missing from the tarball`);
	if (!files.some((file) => file.startsWith("dist/"))) {
		failures.push(`${label}: dist/ is missing from the tarball (build first)`);
	}
	for (const file of files.filter((path) => !publicationFileAllowed(directory, path))) {
		failures.push(`${label}: ${file} must not be published`);
	}
	const targets: string[] = [];
	exportTargets(manifest.exports, "", targets);
	for (const target of targets) {
		if (!files.includes(target))
			failures.push(`${label}: export target ${target} is not in the tarball`);
	}
}

if (failures.length > 0) {
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log(`pack-check: ${directories.length} packages contain only approved publication files.`);
