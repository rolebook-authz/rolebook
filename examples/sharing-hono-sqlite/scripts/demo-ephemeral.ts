/**
 * `bun run demo:ephemeral`: the demo for CI and `verify`, with a fresh random secret that is never
 * stored, and a hard time limit. Local runs use `bun run demo` with your own secret.
 */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SECRET_ENV } from "../src/config.js";

const DEMO_TIME_LIMIT_MS = 120_000;

const result = Bun.spawnSync(
	[process.execPath, fileURLToPath(new URL("demo.ts", import.meta.url))],
	{
		env: { ...process.env, [SECRET_ENV]: randomBytes(48).toString("base64url") },
		stdout: "inherit",
		stderr: "inherit",
		timeout: DEMO_TIME_LIMIT_MS,
	},
);
if (result.exitCode !== 0) {
	console.error(
		result.exitCode === null
			? `demo did not finish within ${DEMO_TIME_LIMIT_MS / 1000}s`
			: `demo exited with ${result.exitCode}`,
	);
	process.exit(1);
}
