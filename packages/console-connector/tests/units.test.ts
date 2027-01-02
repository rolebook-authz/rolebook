import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSigningKeyPair } from "@rolebook/console-protocol";
import { createEventHub } from "../src/events.js";
import {
	connectorStateMigrations,
	createConsoleConnector,
	createMemoryConnectorStateStore,
	createSqlConnectorStateStore,
	parseConnectorEnvironment,
	parseSigningKeys,
	validConsoleUrl,
} from "../src/index.js";
import { CONSOLE, schema } from "./fixture.js";
import { H1, storeContract } from "./store-contract.js";

describe("options", async () => {
	const key = await generateSigningKeyPair();
	const port = {
		claim: async () => [],
		acknowledge: async () => true,
		retry: async () => true,
		quarantine: async () => undefined,
	};
	const valid = {
		url: "wss://console.example/v1/connector",
		environmentId: "env_test",
		serviceKey: "key",
		signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state: createMemoryConnectorStateStore({ environmentId: "env_test" }),
	};
	test("accepts a complete configuration", () => {
		expect(createConsoleConnector(valid).maxConcurrentMutations).toBe(0);
		expect(
			createConsoleConnector({
				...valid,
				audit: { outbox: port, toEvent: () => undefined },
			}),
		).toBeDefined();
	});
	test("binds the state store's admission method on its first read", () => {
		let reads = 0;
		const state = {
			...valid.state,
			get admitCommand() {
				if (++reads > 1) throw new Error("admitCommand read twice");
				return valid.state.admitCommand;
			},
		};
		expect(createConsoleConnector({ ...valid, state })).toBeDefined();
		expect(reads).toBe(1);
	});
	for (const [name, value] of [
		["options", null],
		["url", "https://console.example"],
		["url", "ws://console.example"],
		["url", "wss://user:pass@console.example"],
		["url", "not a url"],
		["url", 1],
		["environmentId", ""],
		["serviceKey", "has space"],
		["signingKeys", []],
		["signingKeys", [{ kid: "sk_x", publicKey: key.publicKey }]],
		["signingKeys", [valid.signingKeys[0], valid.signingKeys[0]]],
		["signingKeys", [null]],
		["sharing", {}],
		["consolePrincipal", { type: "service" }],
		["isTenantEnabled", true],
		["schema", {}],
		["state", {}],
		["inspection", "yes"],
		["audit", { toEvent: () => undefined }],
		["audit", { outbox: { claim: async () => [] }, toEvent: () => undefined }],
		["audit", { outbox: port, toEvent: () => undefined, batchSize: 99 }],
		["instanceId", "has space"],
		["WebSocket", "nope"],
	] as const)
		test(`refuses an invalid ${name}`, () => {
			const options = name === "options" ? value : { ...valid, [name]: value };
			expect(() => createConsoleConnector(options as never)).toThrow();
		});
	test("start rejects when the first connection fails, and reconnecting continues until stop", async () => {
		const connector = createConsoleConnector({
			...valid,
			url: "ws://127.0.0.1:9/v1/connector",
			random: () => 0,
		});
		const disconnected: number[] = [];
		connector.events.on("disconnected", (event) => disconnected.push(event.code));
		await expect(connector.start()).rejects.toThrow("Connection failed");
		await new Promise((resolve) => setTimeout(resolve, 50));
		await connector.stop();
		expect(disconnected.length).toBeGreaterThan(0);
	});
	test("loopback ws URLs only", () => {
		expect(validConsoleUrl("ws://127.0.0.1:4000/v1")).toBe(true);
		expect(validConsoleUrl("ws://localhost/v1")).toBe(true);
		expect(validConsoleUrl("ws://[::1]/v1")).toBe(true);
		expect(validConsoleUrl("wss://console.example/v1#x")).toBe(false);
	});
});

describe("environment", async () => {
	const one = await generateSigningKeyPair();
	const two = await generateSigningKeyPair();
	const all = {
		ROLEBOOK_CONSOLE_URL: "wss://console.example/v1/connector",
		ROLEBOOK_ENVIRONMENT_ID: "env_prod",
		ROLEBOOK_SERVICE_KEY: "rbsk_value",
		ROLEBOOK_SIGNING_KEYS: one.publicKey,
	};
	test("checks presence and parses each setting from the same read", () => {
		const reads: string[] = [];
		const env = new Proxy(all, {
			get(target, name: keyof typeof all) {
				reads.push(name);
				return target[name];
			},
		});
		expect(parseConnectorEnvironment(env)).toEqual({
			enabled: true,
			url: all.ROLEBOOK_CONSOLE_URL,
			environmentId: all.ROLEBOOK_ENVIRONMENT_ID,
			serviceKey: all.ROLEBOOK_SERVICE_KEY,
			signingKeys: [{ kid: one.kid, publicKey: one.publicKey }],
		});
		expect(reads.sort()).toEqual(Object.keys(all).sort());
	});
	test.each(Object.keys(all))("refuses a non-string %s by name", (name) => {
		expect(() => parseConnectorEnvironment({ ...all, [name]: 123 as never })).toThrow(
			new TypeError(`Invalid ${name}`),
		);
	});
	test("signing key lists", () => {
		expect(parseSigningKeys(`${one.publicKey}, ${two.kid}:${two.publicKey}`)).toEqual([
			{ kid: one.kid, publicKey: one.publicKey },
			{ kid: two.kid, publicKey: two.publicKey },
		]);
		for (const bad of [
			"",
			",",
			"%%%",
			`${one.publicKey},${one.publicKey}`,
			Array(9).fill(one.publicKey).join(","),
		])
			expect(() => parseSigningKeys(bad)).toThrow("ROLEBOOK_SIGNING_KEYS");
	});
	test("none, all, or refusal", () => {
		expect(parseConnectorEnvironment({})).toEqual({ enabled: false });
		expect(parseConnectorEnvironment(all)).toMatchObject({
			enabled: true,
			environmentId: "env_prod",
		});
		expect(() => parseConnectorEnvironment({ ...all, ROLEBOOK_SERVICE_KEY: undefined })).toThrow(
			"missing ROLEBOOK_SERVICE_KEY",
		);
		expect(() =>
			parseConnectorEnvironment({ ...all, ROLEBOOK_SERVICE_KEY: "x".repeat(4097) }),
		).toThrow("ROLEBOOK_SERVICE_KEY");
	});
});

describe("state stores", () => {
	const sqlite = (path: string) => {
		const database = new Database(path);
		database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000");
		const executor = {
			async query(sql: string, values: readonly (string | number | null)[] = []) {
				return { rows: database.query(sql).all(...values) as Record<string, unknown>[] };
			},
		};
		const store = (environmentId: string) =>
			createSqlConnectorStateStore({
				executor,
				dialect: "sqlite",
				environmentId,
				tablePrefix: "c",
			});
		return { database, executor, store };
	};

	test("the memory store meets the store contract", async () => {
		await storeContract(
			createMemoryConnectorStateStore({ environmentId: "env_a" }),
			createMemoryConnectorStateStore({ environmentId: "env_b" }),
		);
	});

	test("SQLite sweeps read only the index of unresolved admissions", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "connector-plan-")), "state.sqlite");
		const db = sqlite(path);
		for (const sql of connectorStateMigrations({ dialect: "sqlite", tablePrefix: "c" }))
			await db.executor.query(sql);
		const statements: { sql: string; values: readonly (string | number | null)[] }[] = [];
		const recording = createSqlConnectorStateStore({
			executor: {
				async query(sql, values = []) {
					statements.push({ sql, values });
					return db.executor.query(sql, values);
				},
			},
			dialect: "sqlite",
			environmentId: "env_a",
			tablePrefix: "c",
		});
		await recording.sweep(1_000, 60_000);
		expect(statements).toHaveLength(2);
		for (const { sql, values } of statements) {
			const plan = db.database.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as {
				detail: string;
			}[];
			expect(plan.map((row) => row.detail).join(" ")).toContain("c_admission_open");
		}
		db.database.close();
	});

	test("the SQLite store meets it through two connections to one database", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "connector-store-")), "state.sqlite");
		const first = sqlite(path);
		for (const sql of connectorStateMigrations({ dialect: "sqlite", tablePrefix: "c" }))
			await first.executor.query(sql);
		const second = sqlite(path);
		await storeContract(first.store("env_a"), first.store("env_b"), second.store("env_a"));
		// A malformed stored row is refused, never trusted.
		await first.executor.query(
			`INSERT INTO c_admission VALUES ('env_c', 'x', 't', 1.5, '${H1}', 'p', 'r', 1, NULL, 'committed', 'r')`,
		);
		await first.executor.query(
			`INSERT INTO c_admission VALUES ('env_c', 'y', 't', 1, X'07', 'p', 'r', 1, NULL, 'pending', NULL)`,
		);
		const broken = first.store("env_c");
		await expect(broken.highestCommittedSeq()).rejects.toThrow("sequence");
		await expect(broken.readReceipt("y")).rejects.toThrow("receipt");
		first.database.close();
		second.database.close();
	});

	test("invalid SQL configuration is refused", () => {
		const executor = { query: async () => ({ rows: [] }) };
		expect(() => connectorStateMigrations({ dialect: "mysql" as never })).toThrow("dialect");
		expect(() =>
			connectorStateMigrations({ dialect: "sqlite", tablePrefix: "Bad-Prefix" }),
		).toThrow("prefix");
		expect(connectorStateMigrations({ dialect: "postgres" })[0]).toContain("BIGINT");
		expect(() =>
			createSqlConnectorStateStore({ executor, dialect: "mysql" as never, environmentId: "e" }),
		).toThrow("dialect");
		expect(() =>
			createSqlConnectorStateStore({ executor, dialect: "sqlite", environmentId: "" }),
		).toThrow("environment");
	});
});

describe("events", () => {
	test("an async rejection is observed without delaying sibling listeners", async () => {
		const hub = createEventHub();
		const seen: boolean[] = [];
		hub.on("connected", async () => {
			await Promise.resolve();
			throw new Error("async listener failure");
		});
		hub.on("connected", (event) => seen.push(event.primary));
		hub.emit({ type: "connected", primary: true });
		expect(seen).toEqual([true]);
		// Let the test runner report any unhandled rejection before the test ends.
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	test("listeners can unsubscribe and cannot break delivery", () => {
		const hub = createEventHub();
		const seen: string[] = [];
		hub.on("connected", () => {
			throw new Error("listener failure");
		});
		const off = hub.on("connected", (event) => seen.push(String(event.primary)));
		hub.emit({ type: "connected", primary: true });
		off();
		hub.emit({ type: "connected", primary: false });
		hub.emit({ type: "halted", code: 4401 });
		expect(seen).toEqual(["true"]);
		expect(() => hub.on("connected", "x" as never)).toThrow("listener");
	});
});
