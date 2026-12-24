import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installPinnedNode, readMatrix } from "./runtime-check";

// The SQLite executor's Node tests (node:sqlite and better-sqlite3, the factory and path forms)
// and the libSQL executor's on the pinned Node floor. Runs in the sharing-sqlite workspace's verify, after its build: the
// tests import dist/.
const files = [
	"tests/executor-ownership.node.mjs",
	"tests/executor-factory-drivers.node.mjs",
	"tests/executor-path-form.node.mjs",
	"tests/libsql-busy.node.mjs",
	"tests/audit-reader.node.mjs",
];
const { floor } = readMatrix();
const node = installPinnedNode(floor);
const cwd = join(dirname(fileURLToPath(import.meta.url)), "../../packages/sharing-sqlite");
const result = spawnSync(node, ["--test", ...files], { cwd, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) {
	throw Error(`sharing-sqlite Node tests failed on Node ${floor.version} (exit ${result.status})`);
}
console.log(`sharing-sqlite Node tests passed on Node ${floor.version}`);
