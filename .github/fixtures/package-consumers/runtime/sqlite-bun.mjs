import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";

const directory = mkdtempSync(join(tmpdir(), "rolebook-sqlite-"));
// The path form: the executor opens its own connection and nothing else holds it.
const executor = createBunSqliteExecutor(join(directory, "runtime.sqlite"));
try {
	const result = await executor.query("SELECT 1 AS ok");
	if (result.rows[0]?.ok !== 1) throw new Error(JSON.stringify(result));
	console.log(
		JSON.stringify({ ok: true, entry: import.meta.resolve("@rolebook/sharing-sqlite/bun") }),
	);
} finally {
	await executor.close();
	rmSync(directory, { recursive: true, force: true });
}
