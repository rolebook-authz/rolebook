/**
 * A process that owns a worker-backed SQLite executor, for the parent-lifetime tests.
 *
 * `hold`: open an immediate transaction in a worker, write a row, print HOLDING and wait forever;
 * the test kills this process and checks that the worker's connection died with it.
 * `idle`: run one statement, print DONE and return without closing the executor; the process must
 * still exit on its own, because idle workers do not keep it alive.
 * `module`: write through the executor and print the count and the resolved entry, as JSON.
 *
 * The third argument names the module to load the executor from: the source entry by default, the
 * package's export (built dist/ or an installed tarball) in the packaging tests.
 */
import type { createBunSqliteQueryExecutor as Create } from "../../src/bun-query.js";

const [mode, filename, specifier = "../../src/bun-query.js"] = process.argv.slice(2);
if (!filename) throw new Error("usage: bun-query-process <hold|idle|module> <database> [module]");
const { createBunSqliteQueryExecutor } = (await import(specifier)) as {
	readonly createBunSqliteQueryExecutor: typeof Create;
};
const executor = createBunSqliteQueryExecutor({ filename, maxConnections: 2 });

if (mode === "hold") {
	setInterval(() => undefined, 1_000);
	await executor.transaction({ behavior: "immediate" }, async (transaction) => {
		await transaction.query("INSERT INTO item VALUES ('uncommitted')");
		console.log("HOLDING");
		await new Promise(() => undefined);
	});
} else if (mode === "idle") {
	const result = await executor.query("SELECT 1 AS one");
	console.log(result.rows[0]?.one === 1 ? "DONE" : "WRONG");
} else if (mode === "module") {
	const result = await executor.transaction({ behavior: "immediate" }, async (transaction) => {
		await transaction.query("INSERT INTO item VALUES ('packed')");
		return transaction.query("SELECT count(*) AS count FROM item");
	});
	await executor.close();
	console.log(
		JSON.stringify({
			count: result.rows[0]?.count,
			entry: import.meta.resolve(specifier),
		}),
	);
} else {
	throw new Error(`unknown mode ${mode}`);
}
