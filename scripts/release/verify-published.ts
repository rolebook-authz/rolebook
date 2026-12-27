/**
 * Installs the recorded npm releases into clean consumers and runs their first decision.
 * See docs/MAINTAINING.md#published-package-check.
 */
import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runChild } from "./published/container/process";
import { NPM } from "./published/registry";
import { verifyPublished } from "./published/run";

const OVERALL_TIMEOUT = 20 * 60_000;

const report = await verifyPublished(process.argv.slice(2), {
	root: join(import.meta.dir, "../.."),
	platform: process.platform,
	bun: Bun.version,
	uid: process.getuid?.() ?? 0,
	gid: process.getgid?.() ?? 0,
	env: process.env,
	temporary: tmpdir(),
	freeBytes: (path) => {
		const { bavail, bsize } = statfsSync(path);
		return bavail * bsize;
	},
	execute: runChild,
	fetch,
	delay,
	npm: NPM,
	timeoutMs: OVERALL_TIMEOUT,
	onInterrupt: (stop) => {
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
		return () => {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		};
	},
});
if (report.failures.some(({ reason }) => reason === "INVALID_USAGE"))
	console.error("Usage: bun run verify:published -- --only npm");
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.exitCode;
