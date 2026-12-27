/**
 * Start-up and shutdown with one injected failure at a time. SQLite is real; the kit, Better Auth,
 * the directory, the app and the HTTP server are stubs, so each step fails exactly when a test says
 * so. `events` holds every close attempt, in order.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as betterAuthModule from "@rolebook/better-auth";
import * as storageModule from "@rolebook/sharing-sqlite";
import * as queryModule from "@rolebook/sharing-sqlite/bun-query";
import * as stackModule from "../src/agent-runs/stack.js";
import * as appModule from "../src/app.js";
import * as authModule from "../src/auth.js";
import { deriveKeys, loopbackOrigin } from "../src/config.js";
import { CONNECTION_POLICY, openAuthDatabase } from "../src/database.js";
import * as directoryModule from "../src/directory.js";
import { type Example, openExample } from "../src/example.js";
import { migrate } from "../src/migrate.js";
import { serveExample } from "../src/server.js";
import * as sharingModule from "../src/sharing.js";

const keys = deriveKeys(randomBytes(48).toString("base64"));
const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-hono-lifecycle-")));

const DATABASE_CLOSE = "database.close(false)";
let events: string[];
let restores: (() => void)[];
let closeKit: () => Promise<void>;
let stopServer: () => Promise<void>;

/** Replaces one function until the end of the test. */
function replace<T extends object, K extends keyof T>(target: T, key: K, value: unknown): void {
	const spy = spyOn(target as Record<string, () => unknown>, key as string);
	spy.mockImplementation(value as () => unknown);
	restores.push(() => spy.mockRestore());
}

function throws(error: Error): () => never {
	return () => {
		throw error;
	};
}

/** The rejection reason; fails the test when the promise fulfills. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
	const [result] = await Promise.allSettled([promise]);
	if (result?.status !== "rejected") throw new Error("Expected a rejection");
	return result.reason;
}

function expectCombined(error: unknown, failures: readonly Error[]): void {
	expect(error).toBeInstanceOf(AggregateError);
	const combined = error as AggregateError;
	expect(combined.cause).toBe(failures[0]);
	expect(combined.message).toBe(`${failures[0]?.message} (cleanup also failed)`);
	expect(combined.errors).toHaveLength(failures.length);
	for (const [index, failure] of failures.entries()) expect(combined.errors[index]).toBe(failure);
}

/** Closes the database for real, records the attempt, then optionally fails. */
function recordDatabaseClose(failure?: Error): void {
	const close = Database.prototype.close;
	replace(Database.prototype, "close", function (this: Database, throwOnError?: boolean) {
		// Records the argument as passed, so a bare `close()` does not count as `close(false)`.
		events.push(`database.close(${String(throwOnError)})`);
		close.call(this, throwOnError);
		if (failure) throw failure;
	});
}

const databaseFile = () => join(directory, `${randomUUID()}.db`);
const open = () =>
	openExample({ databaseFile: databaseFile(), origin: loopbackOrigin(8787), keys });
const serve = () => serveExample({ databaseFile: databaseFile(), keys, port: 0 });

beforeEach(() => {
	events = [];
	restores = [];
	closeKit = async () => {};
	stopServer = async () => {};
	replace(sharingModule, "createSharingKit", async () => ({
		close() {
			events.push("kit.close");
			return closeKit();
		},
	}));
	replace(authModule, "createAuth", () => ({}));
	replace(directoryModule, "createDirectory", () => ({}));
	replace(appModule, "createApp", () => ({ fetch: () => new Response("ok") }));
	replace(Bun, "serve", () => ({
		port: 8787,
		stop(force: boolean) {
			events.push(`server.stop(${force})`);
			return stopServer();
		},
	}));
});

afterEach(() => {
	for (const restore of restores.reverse()) restore();
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("opening the database", () => {
	for (const statement of CONNECTION_POLICY)
		test(`a failing "${statement}" closes the connection`, () => {
			const failure = new Error("setup failed");
			const exec = Database.prototype.exec;
			replace(Database.prototype, "exec", function (this: Database, sql: string) {
				if (sql === statement) throw failure;
				return exec.call(this, sql);
			});
			recordDatabaseClose();
			expect(() => openAuthDatabase(databaseFile())).toThrow(failure);
			expect(events).toEqual([DATABASE_CLOSE]);
		});

	test("a failing journal query closes the connection", () => {
		const failure = new Error("journal query failed");
		replace(Database.prototype, "query", throws(failure));
		recordDatabaseClose();
		expect(() => openAuthDatabase(databaseFile())).toThrow(failure);
		expect(events).toEqual([DATABASE_CLOSE]);
	});

	test("a refused WAL mode closes the connection", () => {
		replace(Database.prototype, "query", () => ({ get: () => ({ journal_mode: "delete" }) }));
		recordDatabaseClose();
		expect(() => openAuthDatabase(databaseFile())).toThrow("SQLite refused WAL mode");
		expect(events).toEqual([DATABASE_CLOSE]);
	});

	test("a failing close is reported after the setup failure", () => {
		const failure = new Error("journal query failed");
		const closeFailure = new Error("close failed");
		replace(Database.prototype, "query", throws(failure));
		recordDatabaseClose(closeFailure);
		let caught: unknown;
		try {
			openAuthDatabase(databaseFile());
		} catch (error) {
			caught = error;
		}
		expectCombined(caught, [failure, closeFailure]);
	});
});

describe("a failed start", () => {
	test("a failing kit closes the database", async () => {
		const failure = new Error("kit failed");
		replace(sharingModule, "createSharingKit", throws(failure));
		recordDatabaseClose();
		expect(await rejection(open())).toBe(failure);
		expect(events).toEqual([DATABASE_CLOSE]);
	});

	const failing: readonly [string, (failure: Error) => void][] = [
		["auth", (failure) => replace(authModule, "createAuth", throws(failure))],
		["directory", (failure) => replace(directoryModule, "createDirectory", throws(failure))],
		["app", (failure) => replace(appModule, "createApp", throws(failure))],
	];
	for (const [name, inject] of failing) {
		test(`a failing ${name} closes the kit, then the database`, async () => {
			const failure = new Error(`${name} failed`);
			inject(failure);
			recordDatabaseClose();
			expect(await rejection(open())).toBe(failure);
			expect(events).toEqual(["kit.close", DATABASE_CLOSE]);
		});

		test(`a failing ${name} stays the primary failure when both closes fail`, async () => {
			const failure = new Error(`${name} failed`);
			const kitFailure = new Error("kit close failed");
			const databaseFailure = new Error("database close failed");
			inject(failure);
			closeKit = () => Promise.reject(kitFailure);
			recordDatabaseClose(databaseFailure);
			expectCombined(await rejection(open()), [failure, kitFailure, databaseFailure]);
			expect(events).toEqual(["kit.close", DATABASE_CLOSE]);
		});
	}

	test("the server stops after the example unwinds, and its failure is kept", async () => {
		const failure = new Error("app failed");
		const stopFailure = new Error("stop failed");
		replace(appModule, "createApp", throws(failure));
		stopServer = () => Promise.reject(stopFailure);
		recordDatabaseClose();
		expectCombined(await rejection(serve()), [failure, stopFailure]);
		expect(events).toEqual(["kit.close", DATABASE_CLOSE, "server.stop(true)"]);
	});

	for (const databaseFails of [false, true])
		test(`app, kit${databaseFails ? ", database" : ""} and server failures form one flat list`, async () => {
			const appFailure = new Error("app failed");
			const kitFailure = new Error("kit close failed");
			const databaseFailure = new Error("database close failed");
			const stopFailure = new Error("stop failed");
			replace(appModule, "createApp", throws(appFailure));
			closeKit = () => Promise.reject(kitFailure);
			recordDatabaseClose(databaseFails ? databaseFailure : undefined);
			stopServer = () => Promise.reject(stopFailure);
			expectCombined(await rejection(serve()), [
				appFailure,
				kitFailure,
				...(databaseFails ? [databaseFailure] : []),
				stopFailure,
			]);
			expect(events).toEqual(["kit.close", DATABASE_CLOSE, "server.stop(true)"]);
		});

	test("an AggregateError from a dependency is kept whole", async () => {
		const inner = [new Error("inner a"), new Error("inner b")];
		const failure = new AggregateError(inner, "dependency failed");
		const kitFailure = new Error("kit close failed");
		replace(appModule, "createApp", throws(failure));
		closeKit = () => Promise.reject(kitFailure);
		recordDatabaseClose();
		expectCombined(await rejection(open()), [failure, kitFailure]);
		expect(failure.errors).toEqual(inner);
	});
});

describe("example.close()", () => {
	test("a failing kit still closes the database, once", async () => {
		const failure = new Error("kit close failed");
		closeKit = () => Promise.reject(failure);
		recordDatabaseClose();
		const example = await open();
		expect(await rejection(example.close())).toBe(failure);
		expect(await rejection(example.close())).toBe(failure);
		expect(events).toEqual(["kit.close", DATABASE_CLOSE]);
	});

	test("two failures are both reported, the kit's first", async () => {
		const kitFailure = new Error("kit close failed");
		const databaseFailure = new Error("database close failed");
		closeKit = () => Promise.reject(kitFailure);
		recordDatabaseClose(databaseFailure);
		const example = await open();
		expectCombined(await rejection(example.close()), [kitFailure, databaseFailure]);
	});

	test("a used agent stack closes first, and its failure never skips the others", async () => {
		const failure = new Error("agent stack close failed");
		replace(stackModule, "createAgentStack", async () => ({
			close() {
				events.push("agents.close");
				return Promise.reject(failure);
			},
		}));
		recordDatabaseClose();
		const example = await open();
		await example.agentStack();
		expect(await rejection(example.close())).toBe(failure);
		expect(events).toEqual(["agents.close", "kit.close", DATABASE_CLOSE]);
	});

	/** An agent stack whose start the test settles, and the example that is waiting for it. */
	async function startingAgents() {
		const gate = Promise.withResolvers<undefined>();
		const create = async () => {
			events.push("agents.create");
			await gate.promise;
			return {
				async close() {
					events.push("agents.close");
				},
			};
		};
		replace(stackModule, "createAgentStack", create);
		recordDatabaseClose();
		return { gate, example: await open() };
	}

	test("no agent stack starts once the example is closing or closed", async () => {
		const { example } = await startingAgents();
		const gate = Promise.withResolvers<undefined>();
		closeKit = () => gate.promise;
		const closed = example.close();
		expect(await rejection(example.agentStack())).toEqual(new Error("The example is closed"));
		gate.resolve(undefined);
		await closed;
		expect(await rejection(example.agentStack())).toEqual(new Error("The example is closed"));
		expect(events).toEqual(["kit.close", DATABASE_CLOSE]);
	});

	test("an agent stack that is still starting is closed once it has started", async () => {
		const { gate, example } = await startingAgents();
		const starting = example.agentStack();
		const closed = example.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events).toEqual(["agents.create"]);
		expect(await rejection(example.agentStack())).toEqual(new Error("The example is closed"));
		gate.resolve(undefined);
		await starting;
		await closed;
		expect(events).toEqual(["agents.create", "agents.close", "kit.close", DATABASE_CLOSE]);
	});

	test("an agent stack that fails to start fails its caller, not the close", async () => {
		const { gate, example } = await startingAgents();
		const failure = new Error("agent stack failed");
		const starting = rejection(example.agentStack());
		const closed = example.close();
		gate.reject(failure);
		expect(await starting).toBe(failure);
		await closed;
		expect(events).toEqual(["agents.create", "kit.close", DATABASE_CLOSE]);
	});

	for (const failure of [undefined, new Error("kit close failed")])
		test(`concurrent callers wait for the same ${failure ? "failure" : "completion"}`, async () => {
			const gate = Promise.withResolvers<undefined>();
			closeKit = () => gate.promise;
			recordDatabaseClose();
			const example = await open();
			const settled: string[] = [];
			const calls = ["first", "second"].map((name) =>
				example.close().finally(() => settled.push(name)),
			);
			const results = Promise.allSettled(calls);
			// A macrotask: any call that did not wait for the kit has settled by now.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settled).toEqual([]);
			expect(events).toEqual(["kit.close"]);

			if (failure) gate.reject(failure);
			else gate.resolve(undefined);
			const expected = failure
				? { status: "rejected", reason: failure }
				: { status: "fulfilled", value: undefined };
			expect(await results).toEqual([expected, expected] as PromiseSettledResult<void>[]);
			expect(events).toEqual(["kit.close", DATABASE_CLOSE]);
		});
});

describe("Rolebook's own connections", () => {
	for (const closeFailure of [undefined, new Error("executor close failed")]) {
		const closes = closeFailure ? "a failing close is reported after it" : "they are closed";
		const failure = new Error("setup failed");
		const failsWith = async (work: () => Promise<unknown>) => {
			replace(queryModule, "createBunSqliteQueryExecutor", () => ({
				async close() {
					events.push("executor.close");
					if (closeFailure) throw closeFailure;
				},
			}));
			const error = await rejection(work());
			if (closeFailure) expectCombined(error, [failure, closeFailure]);
			else expect(error).toBe(failure);
			expect(events).toEqual(["executor.close"]);
		};

		test(`when the agent stack fails to start, ${closes}`, async () => {
			replace(storageModule, "createSqliteLocalIdentityProjection", throws(failure));
			await failsWith(() =>
				stackModule.createAgentStack({
					databaseFile: databaseFile(),
					origin: loopbackOrigin(8787),
					keys,
					getContext: async () => undefined,
				}),
			);
		});

		test(`when a migration fails, ${closes}`, async () => {
			replace(betterAuthModule, "getRolebookMigrations", () => ({ async apply() {} }));
			replace(storageModule, "applyResourceSharingMigrations", throws(failure));
			const example = {
				auth: { $context: Promise.resolve({ async runMigrations() {} }) },
				database: { exec() {} },
				databaseFile: databaseFile(),
			};
			await failsWith(() => migrate(example as unknown as Example));
		});
	}
});

describe("serveExample().stop()", () => {
	test("a failing server stop still closes the example", async () => {
		const failure = new Error("stop failed");
		stopServer = () => Promise.reject(failure);
		recordDatabaseClose();
		const running = await serve();
		expect(await rejection(running.stop())).toBe(failure);
		expect(events).toEqual(["server.stop(true)", "kit.close", DATABASE_CLOSE]);
	});

	test("a failing server stop and a failing kit are both reported", async () => {
		const stopFailure = new Error("stop failed");
		const kitFailure = new Error("kit close failed");
		stopServer = () => Promise.reject(stopFailure);
		closeKit = () => Promise.reject(kitFailure);
		recordDatabaseClose();
		const running = await serve();
		expectCombined(await rejection(running.stop()), [stopFailure, kitFailure]);
		expect(events).toEqual(["server.stop(true)", "kit.close", DATABASE_CLOSE]);
	});

	test("server, kit and database failures form one flat list", async () => {
		const stopFailure = new Error("stop failed");
		const kitFailure = new Error("kit close failed");
		const databaseFailure = new Error("database close failed");
		stopServer = () => Promise.reject(stopFailure);
		closeKit = () => Promise.reject(kitFailure);
		recordDatabaseClose(databaseFailure);
		const running = await serve();
		expectCombined(await rejection(running.stop()), [stopFailure, kitFailure, databaseFailure]);
		expect(events).toEqual(["server.stop(true)", "kit.close", DATABASE_CLOSE]);
	});

	test("concurrent callers share one shutdown", async () => {
		const gate = Promise.withResolvers<undefined>();
		const failure = new Error("stop failed");
		stopServer = () => gate.promise;
		recordDatabaseClose();
		const running = await serve();
		const results = Promise.all([rejection(running.stop()), rejection(running.stop())]);
		expect(events).toEqual(["server.stop(true)"]);
		gate.reject(failure);
		const [first, second] = await results;
		expect(first).toBe(failure);
		expect(second).toBe(failure);
		expect(events).toEqual(["server.stop(true)", "kit.close", DATABASE_CLOSE]);
	});
});
