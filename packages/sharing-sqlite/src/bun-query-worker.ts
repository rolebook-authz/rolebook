import { parentPort, workerData } from "node:worker_threads";
import { type QueryWorkerDatabaseConstructor, runQueryWorker } from "./bun-query-worker-core.js";

/*
 * The fixed module every SQLite query worker runs; the executor starts nothing else. All logic is
 * in bun-query-worker-core.ts. The driver specifier is a variable so the package type-checks
 * without bun-types, as bun.ts does; this module is only ever loaded by Bun as a worker.
 */
const driver = "bun:sqlite";
const { Database } = (await import(driver)) as {
	readonly Database: QueryWorkerDatabaseConstructor;
};
runQueryWorker(parentPort, workerData, Database);
