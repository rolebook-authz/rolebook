import { afterEach, describe, expect, test } from "bun:test";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type WalFile, walFile } from "./bun-query-support.js";
import { temporaryDirectory } from "./support.js";

/*
 * The worker module must resolve from the built package and from an installed tarball, not only
 * from src/. Both run in a child process, so neither the built files nor the tarball's copy are
 * loaded into this coverage run. Build the package first (`bun run build`; `verify` does).
 */

const packageRoot = join(import.meta.dir, "..");
const dist = join(packageRoot, "dist");
const fixture = join(import.meta.dir, "fixtures", "bun-query-process.ts");
const LONG = 120_000;

const files: WalFile[] = [];
const directories: { dispose(): void }[] = [];
afterEach(() => {
	for (const file of files.splice(0)) file.dispose();
	for (const directory of directories.splice(0)) directory.dispose();
});

function requireBuild(): void {
	if (!existsSync(join(dist, "bun-query.js")) || !existsSync(join(dist, "bun-query-worker.js"))) {
		throw new Error("dist/ is missing the worker executor; run `bun run build` first");
	}
}

function run(command: string[], cwd: string): string {
	const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) {
		throw new Error(`${command.join(" ")} failed\n${result.stdout}\n${result.stderr}`);
	}
	return result.stdout.toString();
}

/** Run the fixture's `module` mode against `specifier` from `cwd`; returns its JSON line. */
function writeThrough(script: string, specifier: string, cwd: string) {
	const target = walFile(["CREATE TABLE item (v TEXT)"]);
	files.push(target);
	const output = run([process.execPath, script, "module", target.filename, specifier], cwd);
	return JSON.parse(output.trim().split("\n").at(-1) ?? "") as { count: number; entry: string };
}

describe("packaged worker executor", () => {
	test(
		"the built package starts its worker from dist/",
		() => {
			requireBuild();
			const entry = join(dist, "bun-query.js");
			const result = writeThrough(fixture, pathToFileURL(entry).href, packageRoot);
			expect(result).toEqual({ count: 1, entry: pathToFileURL(entry).href });
			// The generic build stays free of a static bun:sqlite import; only the worker loads it.
			for (const file of readdirSync(dist).filter((name) => name.endsWith(".js"))) {
				expect(readFileSync(join(dist, file), "utf8")).not.toMatch(
					/(?:from|import)\s*\(?\s*["']bun:sqlite["']/,
				);
			}
		},
		LONG,
	);

	test(
		"an installed tarball starts its worker from the installed package",
		() => {
			requireBuild();
			const work = temporaryDirectory();
			directories.push(work);
			const packed = join(work.path, "packed");
			mkdirSync(packed);
			run([process.execPath, "pm", "pack", "--destination", packed], packageRoot);
			const tarball = readdirSync(packed).find((name) => name.endsWith(".tgz"));
			if (!tarball) throw new Error("bun pm pack produced no tarball");
			const listing = run(["tar", "-tzf", join(packed, tarball)], work.path).split("\n");
			for (const required of [
				"package/dist/bun-query.js",
				"package/dist/bun-query.d.ts",
				"package/dist/bun-query-worker.js",
				"package/dist/bun-query-worker-core.js",
			]) {
				expect(listing).toContain(required);
			}
			expect(listing.some((path) => path.startsWith("package/src/"))).toBe(false);
			// A clean consumer with the package laid out as an install lays it out.
			const consumer = join(work.path, "consumer");
			const installed = join(consumer, "node_modules", "@rolebook", "sharing-sqlite");
			mkdirSync(installed, { recursive: true });
			run(
				["tar", "-xzf", join(packed, tarball), "-C", installed, "--strip-components=1"],
				work.path,
			);
			// The required peers, as an install provides them: the executor's shared error classes
			// come from @rolebook/sharing, which in turn needs @rolebook/core.
			for (const peer of [join("@rolebook", "sharing"), join("@rolebook", "core")])
				symlinkSync(
					realpathSync(join(packageRoot, "node_modules", peer)),
					join(consumer, "node_modules", peer),
					"dir",
				);
			Bun.write(
				join(consumer, "package.json"),
				'{"name":"consumer","private":true,"type":"module"}\n',
			);
			const script = join(consumer, "consumer.ts");
			copyFileSync(fixture, script);
			const result = writeThrough(script, "@rolebook/sharing-sqlite/bun-query", consumer);
			expect(result.count).toBe(1);
			expect(result.entry).toBe(pathToFileURL(join(installed, "dist", "bun-query.js")).href);
		},
		LONG,
	);
});
