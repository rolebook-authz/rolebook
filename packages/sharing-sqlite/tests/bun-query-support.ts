import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import {
	createQueryWorkerSession,
	type QueryWorkerDatabaseConstructor,
	type QueryWorkerSession,
} from "../src/bun-query-worker-core.js";
import { temporaryDirectory } from "./support.js";

/*
 * Helpers for the worker executor suites.
 *
 * bun:test's `expect(promise).resolves/rejects` waits for a pending promise in a nested event loop
 * in which a worker thread's messages can stay undelivered until some timer fires. Every promise
 * that depends on a worker is therefore settled with a plain `await` first and asserted after.
 */

export const BunDatabase = Database as unknown as QueryWorkerDatabaseConstructor;

/** The settled error of `promise`; fails the test if it resolves. */
export async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error(`rejected with a non-Error ${String(error)}`);
	}
	throw new Error("expected a rejection");
}

export function nextTurn(milliseconds = 0): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** A promise a test resolves by hand, to hold a lease or a transaction open. */
export interface Gate {
	readonly promise: Promise<void>;
	open(): void;
}

export function gate(): Gate {
	let open: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open: () => open() };
}

/**
 * Work a test started and holds open behind gates. Each promise is observed when it is added, so
 * its failure is never unhandled; `drain()` opens every gate, closes the executor when one is
 * given (which fails anything still waiting on a worker), and waits for every promise to settle.
 * Call it in a `finally`, so a failing assertion still releases and drains everything.
 */
export class HeldWork {
	private readonly gates: Gate[] = [];
	private readonly work: Promise<unknown>[] = [];
	readonly failures: unknown[] = [];

	gate(): Gate {
		const created = gate();
		this.gates.push(created);
		return created;
	}

	add<T>(promise: Promise<T>): Promise<T> {
		this.work.push(promise);
		promise.catch((error: unknown) => {
			this.failures.push(error);
		});
		return promise;
	}

	async drain(executor?: { close(): Promise<void> }): Promise<void> {
		for (const held of this.gates) held.open();
		await executor?.close().catch(() => undefined);
		await Promise.allSettled(this.work);
	}
}

/** Poll until `condition` holds; generous so a slow runner cannot fail it. */
export async function eventually(condition: () => boolean, timeoutMs = 30_000): Promise<void> {
	const started = performance.now();
	while (!condition()) {
		if (performance.now() - started > timeoutMs) throw new Error("condition never held");
		await nextTurn(5);
	}
}

export interface WalFile {
	readonly filename: string;
	readonly directory: string;
	/** A separate bun:sqlite connection to the same file, opened on demand. */
	connect(): Database;
	dispose(): void;
}

/** A WAL database file with `statements` applied, and no connection left open. */
export function walFile(statements: readonly string[] = [], name = "query.db"): WalFile {
	const directory = temporaryDirectory();
	const filename = join(directory.path, name);
	const setup = new Database(filename);
	setup.run("PRAGMA journal_mode = WAL");
	for (const statement of statements) setup.run(statement);
	setup.close();
	const connections: Database[] = [];
	return {
		filename,
		directory: directory.path,
		connect() {
			const connection = new Database(filename);
			connections.push(connection);
			return connection;
		},
		dispose() {
			for (const connection of connections) connection.close();
			directory.dispose();
		},
	};
}

/**
 * The WAL-recovery fixture did not establish a precondition its caller requires (`unmet`, as the
 * caller states it): this error says so, instead of letting the test fail as if the product's retry
 * or error mapping were wrong. It reports only that supplied unmet precondition; it does not claim
 * any per-reader observation of `SQLITE_BUSY_RECOVERY`.
 */
export function walRecoveryNotInduced(unmet: string): Error {
	return new Error(
		`WAL-recovery fixture precondition not met: ${unmet}. hold-wal-recovery.py did not establish the intended recovery window (the -shm index header was probably not zeroed); this is not a product retry or error-mapping failure`,
	);
}

export interface WalRecoveryHold {
	/** Release the locks and return once they are released. Safe to call from synchronous code. */
	releaseSync(): void;
	/** The holder process's exit. */
	readonly exited: Promise<number>;
}

/**
 * Make `filename` look, to every reader in this process, like a WAL file another process is
 * recovering: tests/fixtures/hold-wal-recovery.py holds the WAL-index locks a recovering
 * connection holds until `releaseSync()`, or with `releaseAfterFirstReaderMs` until that long after
 * a connection of this process first tried to read. Requires python3. Open it before any
 * connection of this process has opened the file.
 */
export async function holdWalRecovery(
	filename: string,
	options: { readonly releaseAfterFirstReaderMs?: number } = {},
): Promise<WalRecoveryHold> {
	const release = `${filename}.release`;
	const automatic =
		options.releaseAfterFirstReaderMs === undefined
			? []
			: [String(options.releaseAfterFirstReaderMs)];
	const holder = Bun.spawn(
		[
			"python3",
			join(import.meta.dir, "fixtures", "hold-wal-recovery.py"),
			filename,
			release,
			...automatic,
		],
		{ stdout: "pipe", stderr: "inherit" },
	);
	const reader = holder.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	if (!new TextDecoder().decode(value).includes("LOCKED")) {
		holder.kill();
		throw new Error("hold-wal-recovery.py did not take the locks");
	}
	let released = false;
	return {
		exited: holder.exited,
		releaseSync() {
			if (released) return;
			released = true;
			writeFileSync(release, "");
			const started = performance.now();
			const pause = new Int32Array(new SharedArrayBuffer(4));
			while (!existsSync(`${release}.done`)) {
				if (performance.now() - started > 30_000)
					throw new Error("the WAL locks were not released");
				Atomics.wait(pause, 0, 0, 1);
			}
		},
	};
}

export type HostEvent = "spawn" | "terminate" | "exit";

/** The production host, recording when workers start, are asked to stop, and exit. */
export function recordingHost(): { readonly host: QueryWorkerHost; readonly events: HostEvent[] } {
	const events: HostEvent[] = [];
	return {
		events,
		host: (filename, handlers) => {
			events.push("spawn");
			const handle = bunQueryWorkerHost(filename, {
				...handlers,
				exit: () => {
					events.push("exit");
					handlers.exit();
				},
			});
			return {
				...handle,
				terminate: () => {
					events.push("terminate");
					handle.terminate();
				},
			};
		},
	};
}

const PORT_WORKER_MODULE = new URL("./fixtures/bun-query-port-worker.ts", import.meta.url);

/**
 * A host on real worker threads, each running the package's worker core on its own bun:sqlite
 * connection, for the shared protected-write suites. Those suites assert with
 * `expect(promise).rejects`, whose nested wait never delivers a thread's `message` events but does
 * run timers; this host therefore carries the protocol over a MessagePort, takes its answers as
 * events, and also reads them with `receiveMessageOnPort` from a 1 ms timer. Everything else is as
 * `bunQueryWorkerHost`.
 *
 * When `loseNextCommit()` returns true as a COMMIT is posted, the worker really runs that COMMIT,
 * its answer is dropped and the worker is reported crashed, so the parent learns nothing about the
 * outcome: the suites' lost-acknowledgement cases.
 */
export function portWorkerHost(loseNextCommit: () => boolean = () => false): QueryWorkerHost {
	return (filename, events) => {
		const { port1, port2 } = new MessageChannel();
		const posted = new Int32Array(new SharedArrayBuffer(4));
		const worker = new Worker(PORT_WORKER_MODULE, {
			workerData: { filename, port: port2, posted: posted.buffer },
			transferList: [port2],
		});
		let lostId: unknown;
		// Messages the parent still expects: the ready message, then one answer per request.
		let awaited = 1;
		let received = 0;
		let exited = false;
		const deliver = (data: unknown) => {
			received += 1;
			awaited = Math.max(0, awaited - 1);
			if (lostId !== undefined && typeof data === "string" && messageId(data) === lostId) {
				lostId = undefined;
				events.error();
				return;
			}
			events.message(data);
		};
		const drain = () => {
			for (let next = receiveMessageOnPort(port1); next; next = receiveMessageOnPort(port1))
				deliver(next.message);
		};
		// Answers arrive as ordinary events whenever the event loop runs them. Inside the matchers'
		// nested wait they are read from the port instead: on each turn while an answer is awaited,
		// after blocking this thread for at most 5 ms until the worker posts, and from a 1 ms timer
		// as a fallback. All of them read the one ordered queue of the port.
		port1.on("message", deliver);
		port1.unref();
		let turning = false;
		const turn = () => {
			turning = false;
			drain();
			if (awaited === 0 || exited) return;
			Atomics.wait(posted, 0, received, 5);
			drain();
			if (awaited > 0 && !exited) {
				turning = true;
				setImmediate(turn);
			}
		};
		const awaitAnswer = () => {
			if (!turning) {
				turning = true;
				setImmediate(turn);
			}
		};
		awaitAnswer();
		const poll = setInterval(drain, 1);
		worker.on("error", events.error);
		worker.on("messageerror", events.error);
		worker.on("exit", () => {
			exited = true;
			clearInterval(poll);
			port1.close();
			events.exit();
		});
		return {
			post(message) {
				if (message.includes('"op":"commit"') && loseNextCommit()) lostId = messageId(message);
				awaited += 1;
				port1.postMessage(message);
				awaitAnswer();
			},
			terminate: () => {
				worker.terminate().then(
					() => undefined,
					() => undefined,
				);
			},
			ref: () => {
				worker.ref();
				poll.ref();
			},
			unref: () => {
				worker.unref();
				poll.unref();
			},
		};
	};
}

function messageId(message: string): unknown {
	const parsed: unknown = JSON.parse(message);
	return parsed !== null && typeof parsed === "object" && "id" in parsed ? parsed.id : undefined;
}

export interface FakeWorker {
	readonly session: QueryWorkerSession;
	/** Messages posted to this worker, in order. */
	readonly posted: string[];
	/** While true, posted messages wait in `held` instead of being handled. */
	hold: boolean;
	readonly held: string[];
	terminated: boolean;
	exited: boolean;
	/** Handle the oldest held message and deliver its response. */
	release(): void;
	/** Confirm the exit, as the thread's `exit` event does. */
	exit(): void;
	/** Report a crash, as the thread's `error` event does. */
	crash(): void;
	/** Deliver an arbitrary message from the "worker". */
	send(message: unknown): void;
}

export interface FakeHostOptions {
	readonly Database?: QueryWorkerDatabaseConstructor;
	/** Confirm exit as soon as termination is requested. Defaults to true. */
	readonly exitOnTerminate?: boolean;
	/** Rewrite a response before it is delivered (the request did run). */
	readonly transform?: (response: string, request: string) => unknown;
	/** Answer a request without running it; `undefined` lets the session handle it. */
	readonly intercept?: (request: string) => unknown;
	/** Replace the ready message; `undefined` withholds it. */
	readonly ready?: (message: string) => unknown;
	/** Called for every posted message before it is handled. */
	readonly onPost?: (message: string, worker: FakeWorker) => void;
	/** Throw from the host instead of starting a worker. */
	readonly failSpawn?: () => boolean;
	/** Throw from `post`. */
	readonly failPost?: (message: string) => boolean;
}

/**
 * A host that runs the real worker session in this thread, delivering messages on later turns as
 * a thread would. It lets tests hold a response, tamper with one, or withhold an exit.
 */
export function fakeHost(options: FakeHostOptions = {}): {
	readonly host: QueryWorkerHost;
	readonly workers: FakeWorker[];
} {
	const workers: FakeWorker[] = [];
	const host: QueryWorkerHost = (filename, events) => {
		if (options.failSpawn?.()) throw new Error("spawn failed");
		// A thread's connection closes with the thread; this one closes when exit is confirmed.
		const Driver = options.Database ?? BunDatabase;
		let opened: { close(): void } | undefined;
		const Capturing = function (
			path: string,
			flags: { readonly readwrite: true; readonly create: false },
		) {
			const database = new Driver(path, flags);
			opened = database;
			return database;
		} as unknown as QueryWorkerDatabaseConstructor;
		const session = createQueryWorkerSession(Capturing, filename);
		const deliver = (message: unknown) => {
			if (!worker.terminated) events.message(message);
		};
		const handle = (message: string) => {
			const answer = options.intercept?.(message);
			if (answer !== undefined) {
				deliver(answer);
				return;
			}
			const response = session.handle(message);
			deliver(options.transform ? options.transform(response, message) : response);
		};
		const worker: FakeWorker = {
			session,
			posted: [],
			hold: false,
			held: [],
			terminated: false,
			exited: false,
			release() {
				const message = worker.held.shift();
				if (message !== undefined) handle(message);
			},
			exit() {
				if (worker.exited) return;
				worker.exited = true;
				worker.terminated = true;
				try {
					opened?.close();
				} catch {
					// Already closed by a test.
				}
				events.exit();
			},
			crash() {
				events.error();
			},
			send(message) {
				events.message(message);
			},
		};
		workers.push(worker);
		setTimeout(() => {
			const ready = options.ready ? options.ready(session.readyMessage) : session.readyMessage;
			if (ready !== undefined) deliver(ready);
		}, 0);
		return {
			post(message) {
				if (options.failPost?.(message)) throw new Error("post failed");
				worker.posted.push(message);
				options.onPost?.(message, worker);
				if (worker.hold) worker.held.push(message);
				else setTimeout(() => handle(message), 0);
			},
			terminate() {
				worker.terminated = true;
				if (options.exitOnTerminate ?? true) setTimeout(() => worker.exit(), 0);
			},
			ref() {},
			unref() {},
		};
	};
	return { host, workers };
}
