/**
 * Runs its arguments with the Node release this repository pins, whatever `node` is on the PATH.
 * The first run downloads that release and checks its published SHA-256.
 *
 *     bun scripts/on-node.ts scripts/serve.ts
 */
import { fileURLToPath } from "node:url";
import { installPinnedNode, readMatrix } from "../../../.github/scripts/runtime-check.ts";

const child = Bun.spawn([installPinnedNode(readMatrix().current), ...process.argv.slice(2)], {
	cwd: fileURLToPath(new URL("..", import.meta.url)),
	stdio: ["inherit", "inherit", "inherit"],
});
// Ctrl+C reaches the child by itself. Waiting for it lets the server finish its requests and close
// the database before the prompt returns.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.exitCode = await child.exited;
