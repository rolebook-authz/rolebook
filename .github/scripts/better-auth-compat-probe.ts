/**
 * `bun test --preload` probe of the Better Auth compatibility run. After the last test of the
 * process it writes every `better-auth` package root (found by manifest name) in the module cache, with that
 * root's `package.json` version, to the report directory the run passed in the environment. The run
 * fails unless every root is the requested install. Without the directory it refuses to load, so the
 * probe can never be skipped silently.
 */
import { afterAll } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { betterAuthRoot, REPORT_DIR_ENV, reportFileName, versionAt } from "./better-auth-compat.ts";

const directory = process.env[REPORT_DIR_ENV];
if (!directory) throw new Error(`better-auth compat probe: ${REPORT_DIR_ENV} is not set`);

afterAll(() => {
	const roots: Record<string, string | null> = {};
	const names = new Map<string, string | null>();
	for (const path of Object.keys(require.cache)) {
		if (!path.startsWith("/")) continue;
		const root = betterAuthRoot(path, names);
		if (root !== undefined && !(root in roots)) roots[root] = versionAt(root) ?? null;
	}
	writeFileSync(
		join(directory, reportFileName(process.pid)),
		JSON.stringify({ pid: process.pid, roots }),
	);
});
