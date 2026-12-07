/**
 * The worker module of `portWorkerHost` (tests/bun-query-support.ts): the package's worker core on
 * a real worker thread and a real bun:sqlite connection, talking over the MessagePort the parent
 * passed in `workerData.port` instead of `parentPort`, so the parent can read its answers with
 * `receiveMessageOnPort`. After posting each message it bumps the shared counter
 * `workerData.posted` and wakes a parent blocked on it.
 */
import { type MessagePort, workerData } from "node:worker_threads";
import {
	type QueryWorkerDatabaseConstructor,
	runQueryWorker,
} from "../../src/bun-query-worker-core.js";

const driver = "bun:sqlite";
const { Database } = (await import(driver)) as {
	readonly Database: QueryWorkerDatabaseConstructor;
};
const data = workerData as {
	readonly filename: string;
	readonly port: MessagePort;
	readonly posted: SharedArrayBuffer;
};
const posted = new Int32Array(data.posted);
runQueryWorker(
	{
		postMessage(message) {
			data.port.postMessage(message);
			Atomics.add(posted, 0, 1);
			Atomics.notify(posted, 0);
		},
		on: (event, listener) => data.port.on(event, listener),
	},
	{ filename: data.filename },
	Database,
);
