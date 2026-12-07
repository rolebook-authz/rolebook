/**
 * C0-4 (shared actor-expiry decoder): the ONE SQLite actor-expiry decoder shared by the hierarchy command
 * authority scan and the enrolled-writer mutation scan. It accepts only finite safe integers of
 * epoch milliseconds, as `number` or `bigint`, and refuses everything else as `undefined`.
 */
import { describe, expect, test } from "bun:test";
import { sqliteExpiryMilliseconds } from "../src/hierarchy-store.js";

describe("sqliteExpiryMilliseconds", () => {
	test("null is no expiry; safe integers as number and bigint decode identically", () => {
		expect(sqliteExpiryMilliseconds(null)).toBeNull();
		const at = Date.UTC(2026, 10, 14, 12, 0, 0, 123);
		const iso = new Date(at).toISOString();
		expect(sqliteExpiryMilliseconds(at)).toBe(iso);
		expect(sqliteExpiryMilliseconds(BigInt(at))).toBe(iso);
		expect(sqliteExpiryMilliseconds(0)).toBe(new Date(0).toISOString());
		expect(sqliteExpiryMilliseconds(0n)).toBe(new Date(0).toISOString());
		// The ECMAScript time-value bound is accepted on both representations.
		expect(sqliteExpiryMilliseconds(8.64e15)).toBe(new Date(8.64e15).toISOString());
		expect(sqliteExpiryMilliseconds(8_640_000_000_000_000n)).toBe(new Date(8.64e15).toISOString());
	});

	test("unsafe, non-integral, non-finite, out-of-range and non-numeric values are refused", () => {
		for (const value of [
			Number.MAX_SAFE_INTEGER + 1,
			BigInt(Number.MAX_SAFE_INTEGER) + 1n,
			BigInt(Number.MIN_SAFE_INTEGER) - 1n,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			8.64e15 + 1,
			8_640_000_000_000_001n,
			"1700000000000",
			undefined,
			true,
			{},
		])
			expect({ value: String(value), decoded: sqliteExpiryMilliseconds(value) }).toEqual({
				value: String(value),
				decoded: undefined,
			});
	});
});
