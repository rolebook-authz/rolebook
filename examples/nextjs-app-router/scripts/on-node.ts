/**
 * Runs its arguments with the Node release this repository pins, whatever `node` is on the PATH, and
 * with Next.js telemetry off. The first run downloads that release and checks its published SHA-256.
 *
 *     bun scripts/on-node.ts node_modules/next/dist/bin/next build
 */
import { fileURLToPath } from "node:url";
import { installPinnedNode, readMatrix } from "../../../.github/scripts/runtime-check.ts";

const child = Bun.spawn([installPinnedNode(readMatrix().current), ...process.argv.slice(2)], {
	cwd: fileURLToPath(new URL("..", import.meta.url)),
	env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
	stdio: ["inherit", "inherit", "inherit"],
});
// Ctrl+C reaches the child by itself. Waiting for it lets the server stop before the prompt returns.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.exitCode = await child.exited;
