import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { runChild } from "./container/process";
import { NPM } from "./registry";
import type { Host } from "./run";

const OVERALL_TIMEOUT = 20 * 60_000;

/** This machine, as the checks see it. */
export function currentHost(root: string): Host {
	return {
		root,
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
	};
}
