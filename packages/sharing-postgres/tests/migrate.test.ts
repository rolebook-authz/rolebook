import { describe, expect, test } from "bun:test";
import {
	type ApplyPostgresMigrationsOptions,
	applyPostgresMigrations,
	PostgresMigrationError,
	type PostgresMigrationStep,
	type SqlResult,
	type SqlRow,
} from "../src/index.js";

/* The per-step runner, against a scripted executor: what it sends, retries, and refuses. */

const steps: readonly PostgresMigrationStep[] = [
	{ name: "a", sql: "SELECT 'a'" },
	{ name: "b", sql: "SELECT 'b'" },
	{ name: "c", sql: "SELECT 'c'" },
];

function sqlError(code: string, message = `failed with ${code}`): Error {
	return Object.assign(new Error(message), { code });
}

/** An executor that records every call and fails as `script` says (by call index). */
function scripted(script: Record<number, unknown> = {}) {
	const sent: { readonly sql: string; readonly values: unknown }[] = [];
	return {
		sent,
		executor: {
			async query<TRow extends SqlRow = SqlRow>(
				sql: string,
				...rest: unknown[]
			): Promise<SqlResult<TRow>> {
				const index = sent.length;
				sent.push({ sql, values: rest.length === 0 ? "none" : rest[0] });
				if (index in script) throw script[index];
				return { rows: [], rowCount: 0 };
			},
		},
	};
}

function recordingWait() {
	const waits: number[] = [];
	return { waits, wait: async (milliseconds: number) => void waits.push(milliseconds) };
}

describe("applyPostgresMigrations", () => {
	test("sends each step once, in order, as one parameterless call with its lock timeout", async () => {
		const { sent, executor } = scripted();
		await applyPostgresMigrations(executor, steps);
		expect(sent).toEqual(
			steps.map((step) => ({
				sql: `SET LOCAL lock_timeout = '5000ms';\n${step.sql}`,
				values: "none",
			})),
		);
	});

	test("uses the configured lock timeout", async () => {
		const { sent, executor } = scripted();
		await applyPostgresMigrations(executor, steps.slice(0, 1), { lockTimeoutMs: 250 });
		expect(sent[0]?.sql).toStartWith("SET LOCAL lock_timeout = '250ms';\n");
	});

	test("retries a step after a lock timeout, deadlock, or serialization failure, then goes on", async () => {
		const { sent, executor } = scripted({
			1: sqlError("55P03"),
			2: { cause: sqlError("40P01") },
			3: sqlError("40001"),
		});
		const { waits, wait } = recordingWait();
		await applyPostgresMigrations(executor, steps, { wait });
		expect(sent.map((call) => call.sql.split("\n")[1])).toEqual([
			"SELECT 'a'",
			"SELECT 'b'",
			"SELECT 'b'",
			"SELECT 'b'",
			"SELECT 'b'",
			"SELECT 'c'",
		]);
		expect(waits).toEqual([1_000, 2_000, 4_000]);
	});

	test("doubles the default backoff up to 30 seconds", async () => {
		const { executor } = scripted(
			Object.fromEntries(Array.from({ length: 6 }, (_, index) => [index, sqlError("55P03")])),
		);
		const { waits, wait } = recordingWait();
		await applyPostgresMigrations(executor, steps.slice(0, 1), { attempts: 7, wait });
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
	});

	test("pauses with a timer by default", async () => {
		const { sent, executor } = scripted({ 0: sqlError("55P03") });
		await applyPostgresMigrations(executor, steps.slice(0, 1), { backoffMs: () => 1 });
		expect(sent).toHaveLength(2);
	});

	test("does not pause when the backoff is zero", async () => {
		const { executor } = scripted({ 0: sqlError("55P03") });
		const { waits, wait } = recordingWait();
		await applyPostgresMigrations(executor, steps.slice(0, 1), { backoffMs: () => 0, wait });
		expect(waits).toEqual([]);
	});

	test("names the failing step and keeps the driver error, without running later steps", async () => {
		const cause = sqlError("42P07", "relation already exists");
		const { sent, executor } = scripted({ 1: cause });
		const failure = await applyPostgresMigrations(executor, steps).catch((error) => error);
		expect(failure).toBeInstanceOf(PostgresMigrationError);
		expect(failure).toMatchObject({
			name: "PostgresMigrationError",
			code: "POSTGRES_MIGRATION_FAILED",
			step: "b",
			attempts: 1,
			sqlState: "42P07",
			cause,
			message:
				"rolebook migration step b failed after 1 attempt (SQLSTATE 42P07): relation already exists",
		});
		expect(sent).toHaveLength(2);
	});

	test("gives up after the last attempt", async () => {
		const { sent, executor } = scripted({ 0: sqlError("55P03"), 1: sqlError("55P03") });
		const { wait } = recordingWait();
		const failure = await applyPostgresMigrations(executor, steps, { attempts: 2, wait }).catch(
			(error) => error,
		);
		expect(failure).toMatchObject({ step: "a", attempts: 2, sqlState: "55P03" });
		expect(failure.message).toStartWith("rolebook migration step a failed after 2 attempts");
		expect(sent).toHaveLength(2);
	});

	test("does not retry an error without a SQLSTATE, however it is shaped", async () => {
		const cyclic: { cause?: unknown } = {};
		cyclic.cause = cyclic;
		const deep = Array.from({ length: 12 }).reduce<unknown>(
			(cause) => ({ cause }),
			sqlError("55P03"),
		);
		for (const thrown of [
			new Error("no code"),
			"a string",
			cyclic,
			deep,
			{ code: "not-a-state" },
			{ code: 55 },
		]) {
			const { sent, executor } = scripted({ 0: thrown });
			const failure = await applyPostgresMigrations(executor, steps).catch((error) => error);
			expect(failure).toMatchObject({ step: "a", attempts: 1, sqlState: undefined });
			expect(sent).toHaveLength(1);
		}
		const failure = await applyPostgresMigrations(
			scripted({ 0: "a string" }).executor,
			steps,
		).catch((error) => error);
		expect(failure.message).toBe("rolebook migration step a failed after 1 attempt: a string");
	});

	test("refuses invalid options and steps before sending anything", async () => {
		const invalid: readonly [ApplyPostgresMigrationsOptions, string][] = [
			[{ lockTimeoutMs: 0 }, "lockTimeoutMs"],
			[{ lockTimeoutMs: 1.5 }, "lockTimeoutMs"],
			[{ lockTimeoutMs: 600_001 }, "lockTimeoutMs"],
			[{ attempts: 0 }, "attempts"],
			[{ attempts: 21 }, "attempts"],
			[{ backoffMs: 5 as never }, "backoffMs"],
			[{ wait: "soon" as never }, "wait"],
		];
		for (const [options, mentioned] of invalid) {
			const { sent, executor } = scripted();
			await expect(applyPostgresMigrations(executor, steps, options)).rejects.toThrow(mentioned);
			expect(sent).toHaveLength(0);
		}
		for (const bad of [
			"steps" as never,
			[{ name: "a" }] as never,
			[null] as never,
			[{ name: 1, sql: "SELECT 1" }] as never,
		]) {
			const { sent, executor } = scripted();
			await expect(applyPostgresMigrations(executor, bad)).rejects.toBeInstanceOf(TypeError);
			expect(sent).toHaveLength(0);
		}
	});

	test("refuses a backoff outside 0 to 60000 milliseconds", async () => {
		for (const delay of [-1, Number.NaN, 60_001]) {
			const { executor } = scripted({ 0: sqlError("55P03") });
			await expect(
				applyPostgresMigrations(executor, steps, { backoffMs: () => delay }),
			).rejects.toThrow("backoffMs must return between 0 and 60000");
		}
	});
});
