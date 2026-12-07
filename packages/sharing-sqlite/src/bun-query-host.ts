import { Worker } from "node:worker_threads";

/*
 * How the executor starts and stops its workers. The production host starts one Bun worker thread
 * per connection, always on the fixed module packaged next to this file. Tests substitute a host
 * through the internal constructor; no public API accepts one.
 */

export interface QueryWorkerHandle {
	post(message: string): void;
	/** Ask the worker to stop. Exit is confirmed only by the `exit` event. */
	terminate(): void;
	/** Keep the process alive while the worker has work. */
	ref(): void;
	unref(): void;
}

export interface QueryWorkerEvents {
	message(data: unknown): void;
	/** The worker crashed or a message could not be delivered. */
	error(): void;
	/** The worker's thread has exited; its connection is gone. */
	exit(): void;
}

export type QueryWorkerHost = (filename: string, events: QueryWorkerEvents) => QueryWorkerHandle;

/** Swallows a settlement nobody waits for. */
export function ignoreSettlement(): void {}

/** The packaged worker module: dist/bun-query-worker.js next to dist/bun-query-host.js. */
export const QUERY_WORKER_MODULE = new URL("./bun-query-worker.js", import.meta.url);

/**
 * Bun worker threads end with the process, so a dying parent takes every worker and its
 * connection with it. `terminate()` stops a worker at the next point its JavaScript can be
 * interrupted: a running SQLite statement is not interrupted, so the exit (and the slot's release)
 * follows when that statement returns.
 */
export const bunQueryWorkerHost: QueryWorkerHost = (filename, events) => {
	const worker = new Worker(QUERY_WORKER_MODULE, { workerData: { filename } });
	// The handlers ignore the event's own argument (an error object or an exit code).
	worker.on("message", events.message);
	worker.on("error", events.error);
	worker.on("messageerror", events.error);
	worker.on("exit", events.exit);
	return {
		post: (message) => worker.postMessage(message),
		terminate: () => {
			worker.terminate().then(ignoreSettlement, ignoreSettlement);
		},
		ref: () => worker.ref(),
		unref: () => worker.unref(),
	};
};
