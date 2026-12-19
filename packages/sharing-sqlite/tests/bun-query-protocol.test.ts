import { describe, expect, test } from "bun:test";
import {
	captureSqlError,
	decodeWorkerReady,
	decodeWorkerRequest,
	decodeWorkerResponse,
	EMPTY_RESULT,
	encodeFailure,
	encodeProvisionFailure,
	encodeReady,
	encodeSqlValue,
	encodeSuccess,
	encodeWorkerRequest,
	isQueryDatabaseFilename,
	isQueryToken,
	MAX_QUERY_IPC_BYTES,
	SqliteWorkerStatementError,
	withinIpcCap,
} from "../src/bun-query-protocol.js";
import { isRetryableBusyError } from "../src/index.js";
import { QueryUnavailableError } from "../src/query-errors.js";

const token = "0123456789abcdef0123456789abcdef";

describe("SQLite query worker protocol", () => {
	test("accepts only canonical absolute local file paths", () => {
		for (const accepted of ["/var/data/app.db", "/a", "/data/with space/file.sqlite"]) {
			expect(isQueryDatabaseFilename(accepted)).toBe(true);
		}
		for (const rejected of [
			"",
			":memory:",
			"app.db",
			"./app.db",
			"../app.db",
			"file:/var/app.db",
			"FILE:///var/app.db",
			"file::memory:?cache=shared",
			"//server/share/app.db",
			"\\\\server\\share\\app.db",
			"/var/../app.db",
			"/var/./app.db",
			"/var//app.db",
			"/var/data/",
			"/var/data/app.db ",
			"/var/data/app.db\u00a0",
			"/var/app\u0000.db",
			"/var/app\n.db",
			"/var/app\u007f.db",
			`/${"a".repeat(4096)}`,
			42,
			undefined,
			null,
		]) {
			expect(isQueryDatabaseFilename(rejected)).toBe(false);
		}
	});

	test("tokens are 128 bits of lowercase hex", () => {
		expect(isQueryToken(token)).toBe(true);
		for (const value of [token.toUpperCase(), token.slice(1), `${token}0`, "", 1, undefined]) {
			expect(isQueryToken(value)).toBe(false);
		}
	});

	test("round-trips every bound value type exactly", () => {
		const values = [
			null,
			"text",
			"\ud800 lone surrogate",
			"",
			1,
			-2.5,
			Number.MAX_SAFE_INTEGER,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			-0,
			12345678901234567890n,
			-1n,
			new Uint8Array([0, 1, 255]),
			new Uint8Array(new ArrayBuffer(8), 2, 3),
			new Uint8Array(),
		];
		const request = decodeWorkerRequest(
			encodeWorkerRequest({ id: 7, op: "query", sql: "SELECT ?", values }),
		);
		expect(request).toEqual({ id: 7, op: "query", sql: "SELECT ?", values: values as never });
		if (request?.op !== "query") throw new Error("expected a query");
		expect(Object.is(request.values[10], -0)).toBe(true);
		expect(request.values[13]).toBeInstanceOf(Uint8Array);
		expect(Buffer.isBuffer(request.values[13])).toBe(false);
	});

	test("refuses unsupported values before encoding", () => {
		for (const value of [true, undefined, {}, [], Symbol("s"), () => 1, new Date(0)]) {
			expect(() => encodeSqlValue(value)).toThrow(TypeError);
		}
		expect(() =>
			encodeWorkerRequest({ id: 1, op: "tx-query", token, sql: "SELECT ?", values: [true] }),
		).toThrow(TypeError);
		// A hole is not silently bound as NULL.
		const sparse: unknown[] = [];
		sparse[1] = 1;
		expect(() =>
			encodeWorkerRequest({ id: 1, op: "query", sql: "SELECT ?, ?", values: sparse }),
		).toThrow(TypeError);
	});

	test("caps a request at 2 MiB of UTF-8 before it is sent", () => {
		const overhead = encodeWorkerRequest({ id: 1, op: "query", sql: "", values: [""] }).length;
		const fits = "x".repeat(MAX_QUERY_IPC_BYTES - overhead);
		expect(encodeWorkerRequest({ id: 1, op: "query", sql: "", values: [fits] })).toHaveLength(
			MAX_QUERY_IPC_BYTES,
		);
		expect(() =>
			encodeWorkerRequest({ id: 1, op: "query", sql: "", values: [`${fits}x`] }),
		).toThrow(QueryUnavailableError);
		// Two-byte characters count twice.
		const wide = "é".repeat(MAX_QUERY_IPC_BYTES / 2);
		expect(() => encodeWorkerRequest({ id: 1, op: "query", sql: wide, values: [] })).toThrow(
			QueryUnavailableError,
		);
		expect(withinIpcCap("a".repeat(MAX_QUERY_IPC_BYTES + 1))).toBe(false);
		expect(withinIpcCap("é".repeat(MAX_QUERY_IPC_BYTES / 2 + 1))).toBe(false);
	});

	test("reads requests strictly", () => {
		const valid = [
			{ id: 0, op: "query", sql: "SELECT 1", values: [] },
			{ id: 1, op: "begin", token, mode: "immediate" },
			{ id: 2, op: "begin", token, mode: "deferred" },
			{ id: 3, op: "begin", token, mode: "lease" },
			{ id: 4, op: "tx-query", token, sql: "SELECT ?", values: [["i", "5"]] },
			{ id: 5, op: "commit", token },
			{ id: 6, op: "rollback", token },
		];
		for (const request of valid) {
			expect(decodeWorkerRequest(JSON.stringify(request))).toEqual(
				(request.op === "tx-query" ? { ...request, values: [5n] } : request) as never,
			);
		}
		const invalid: unknown[] = [
			undefined,
			42,
			"not json",
			"[]",
			"null",
			JSON.stringify({ id: -1, op: "commit", token }),
			JSON.stringify({ id: 1.5, op: "commit", token }),
			JSON.stringify({ op: "commit", token }),
			JSON.stringify({ id: 1, op: "drop", token }),
			JSON.stringify({ id: 1, op: "commit", token: "bad" }),
			JSON.stringify({ id: 1, op: "commit", token, extra: 1 }),
			JSON.stringify({ id: 1, op: "begin", token, mode: "exclusive" }),
			JSON.stringify({ id: 1, op: "begin", token: "x", mode: "lease" }),
			JSON.stringify({ id: 1, op: "query", sql: 1, values: [] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT 1", values: {} }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT 1", values: [], token }),
			JSON.stringify({ id: 1, op: "tx-query", sql: "SELECT 1", values: [] }),
			JSON.stringify({ id: 1, op: "tx-query", token: "x", sql: "SELECT 1", values: [] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [true] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [{}] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["f", "1"]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["i", "01"]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["i", 1]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["u", "abc"]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["u", "ab!="]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["x", "1"]] }),
			JSON.stringify({ id: 1, op: "query", sql: "SELECT ?", values: [["f", "NaN", 1]] }),
			`{"id":1,"op":"query","sql":"SELECT ?","values":[1e999]}`,
			JSON.stringify({ id: 1, op: "query", sql: "x".repeat(MAX_QUERY_IPC_BYTES), values: [] }),
		];
		for (const raw of invalid) expect(decodeWorkerRequest(raw)).toBeUndefined();
	});

	test("encodes and reads responses strictly", () => {
		const success = encodeSuccess(3, {
			rowCount: 2,
			columns: ["__proto__", "b"],
			rows: [JSON.stringify([1, ["u", "AQ=="]]), JSON.stringify([null, "x"])],
		});
		const decoded = decodeWorkerResponse(success);
		expect(decoded).toEqual({
			id: 3,
			ok: true,
			rowCount: 2,
			rows: [
				Object.fromEntries([
					["__proto__", 1],
					["b", new Uint8Array([1])],
				]),
				Object.fromEntries([
					["__proto__", null],
					["b", "x"],
				]),
			],
		});
		if (!decoded?.ok) throw new Error("expected success");
		// A column named __proto__ is an own property, never the prototype.
		expect(Object.getPrototypeOf(decoded.rows[0])).toBe(Object.prototype);
		expect(Object.hasOwn(decoded.rows[0] ?? {}, "__proto__")).toBe(true);
		expect(encodeSuccess(1, { ...EMPTY_RESULT, rows: ["x".repeat(MAX_QUERY_IPC_BYTES)] })).toBe(
			undefined,
		);

		const sql = captureSqlError(
			Object.assign(new Error("database is locked"), {
				name: "SQLiteError",
				code: "SQLITE_BUSY",
				errno: 5,
			}),
		);
		const failure = decodeWorkerResponse(encodeFailure(4, sql, true));
		expect(failure).toEqual({ id: 4, ok: false, error: sql, inTransaction: true });
		const cleanup = {
			type: "cleanup",
			original: sql,
			rollback: captureSqlError(new Error("failed")),
		} as const;
		expect(decodeWorkerResponse(encodeFailure(4, cleanup, false))).toEqual({
			id: 4,
			ok: false,
			error: cleanup,
			inTransaction: false,
		});
		for (const error of [
			{ ...cleanup, original: null },
			{ ...cleanup, rollback: { type: "state" } },
			{ ...cleanup, rollback: { ...sql, stack: "private" } },
			{ ...cleanup, original: cleanup },
			{ ...cleanup, extra: true },
		]) {
			expect(
				decodeWorkerResponse(JSON.stringify({ id: 4, ok: false, error, inTransaction: true })),
			).toBeUndefined();
		}
		for (const type of ["too_large", "token", "state", "protocol"] as const) {
			expect(decodeWorkerResponse(encodeFailure(5, { type }, false))).toEqual({
				id: 5,
				ok: false,
				error: { type },
				inTransaction: false,
			});
		}
		const invalid: unknown[] = [
			undefined,
			"{",
			encodeFailure(null, { type: "protocol" }, false),
			JSON.stringify({ id: 1, ok: true, rowCount: 0, columns: [], rows: [], extra: 1 }),
			JSON.stringify({ id: 1, ok: true, rowCount: -1, columns: [], rows: [] }),
			JSON.stringify({ id: 1, ok: true, rowCount: 0, columns: {}, rows: [] }),
			JSON.stringify({ id: 1, ok: true, rowCount: 0, columns: [1], rows: [] }),
			JSON.stringify({ id: 1, ok: true, rowCount: 0, columns: ["a", "a"], rows: [] }),
			JSON.stringify({ id: 1, ok: true, rowCount: 1, columns: ["a"], rows: [[1, 2]] }),
			JSON.stringify({ id: 1, ok: true, rowCount: 1, columns: ["a"], rows: [[true]] }),
			JSON.stringify({ id: 1, ok: "yes", error: { type: "state" }, inTransaction: false }),
			JSON.stringify({ id: 1, ok: false, error: { type: "state" } }),
			JSON.stringify({ id: 1, ok: false, error: { type: "state" }, inTransaction: 0 }),
			JSON.stringify({ id: 1, ok: false, error: { type: "other" }, inTransaction: false }),
			JSON.stringify({ id: 1, ok: false, error: { type: "state", x: 1 }, inTransaction: false }),
			JSON.stringify({ id: 1, ok: false, error: null, inTransaction: false }),
			JSON.stringify({ id: 1, ok: false, error: [], inTransaction: false }),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "EvalError", message: "x" },
				inTransaction: false,
			}),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "Error", message: 1 },
				inTransaction: false,
			}),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "Error", message: "x".repeat(1025) },
				inTransaction: false,
			}),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "Error", message: "x", code: "EBUSY" },
				inTransaction: false,
			}),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "Error", message: "x", errno: 1.5 },
				inTransaction: false,
			}),
			JSON.stringify({
				id: 1,
				ok: false,
				error: { type: "sql", name: "Error", message: "x", stack: "s" },
				inTransaction: false,
			}),
			`{"id":1,"ok":true,"rowCount":0,"columns":[],"rows":[]${" ".repeat(MAX_QUERY_IPC_BYTES)}}`,
		];
		for (const raw of invalid) expect(decodeWorkerResponse(raw)).toBeUndefined();
	});

	test("captures driver errors without stacks or arbitrary properties", () => {
		expect(
			captureSqlError(
				Object.assign(new Error("x".repeat(2000)), {
					name: "SQLiteError",
					code: "SQLITE_CONSTRAINT_FOREIGNKEY",
					errno: 787,
					secret: "row value",
				}),
			),
		).toEqual({
			type: "sql",
			name: "SQLiteError",
			message: "x".repeat(1024),
			code: "SQLITE_CONSTRAINT_FOREIGNKEY",
			errno: 787,
		});
		expect(captureSqlError(new RangeError("range"))).toEqual({
			type: "sql",
			name: "RangeError",
			message: "range",
		});
		expect(
			captureSqlError(Object.assign(new Error("m"), { name: "Custom", code: "nope" })),
		).toEqual({
			type: "sql",
			name: "Error",
			message: "m",
		});
		expect(captureSqlError("thrown string")).toEqual({
			type: "sql",
			name: "Error",
			message: "SQLite statement failed",
		});
		expect(captureSqlError(null)).toEqual({
			type: "sql",
			name: "Error",
			message: "SQLite statement failed",
		});
	});

	test("rebuilds driver errors the busy retry still recognizes", () => {
		const busy = new SqliteWorkerStatementError({
			type: "sql",
			name: "SQLiteError",
			message: "database is locked",
			code: "SQLITE_BUSY",
			errno: 5,
		});
		expect(busy).toBeInstanceOf(Error);
		expect(busy).toMatchObject({ name: "SQLiteError", code: "SQLITE_BUSY", errno: 5 });
		expect(isRetryableBusyError(busy)).toBe(true);
		const plain = new SqliteWorkerStatementError({ type: "sql", name: "Error", message: "m" });
		expect(plain.code).toBeUndefined();
		expect(isRetryableBusyError(plain)).toBe(false);
	});

	test("reads ready and provisioning messages strictly", () => {
		expect(decodeWorkerReady(encodeReady())).toEqual({ type: "ready" });
		expect(decodeWorkerReady(encodeProvisionFailure(undefined))).toEqual({
			type: "provision_failed",
			error: undefined,
		});
		const busy = captureSqlError(Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }));
		expect(decodeWorkerReady(encodeProvisionFailure(busy))).toEqual({
			type: "provision_failed",
			error: busy,
		});
		for (const raw of [
			undefined,
			"{}",
			JSON.stringify({ type: "ready", extra: 1 }),
			JSON.stringify({ type: "provision_failed", error: { type: "state" } }),
			JSON.stringify({ type: "provision_failed", error: busy, extra: 1 }),
			JSON.stringify({ type: "other" }),
		]) {
			expect(decodeWorkerReady(raw)).toBeUndefined();
		}
	});
});
