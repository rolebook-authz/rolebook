/**
 * Builds the app, which writes `src/routeTree.gen.ts` again, and fails if the committed file was
 * out of date. The file is committed so that a clean checkout typechecks without a build.
 */
import { readFileSync } from "node:fs";
import { $ } from "bun";
import { EXAMPLE_ROOT } from "./example-root.ts";

const file = new URL("../src/routeTree.gen.ts", import.meta.url);
const before = readFileSync(file, "utf8");
await $`bun run build:app`.cwd(EXAMPLE_ROOT);
if (readFileSync(file, "utf8") !== before) {
	console.error("src/routeTree.gen.ts was out of date. It is rewritten now: commit it.");
	process.exitCode = 1;
}
