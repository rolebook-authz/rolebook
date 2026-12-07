import { expect, test } from "bun:test";
import { parseRfc3339 } from "../src/index.js";

test("accepts Z, numeric offsets, and up to three fraction digits", () => {
	for (const value of [
		"2025-01-01T00:00:00Z",
		"2025-01-01T00:00:00+01:00",
		"2025-01-01T00:00:00.1Z",
		"2025-01-01T00:00:00.12Z",
		"2025-01-01T00:00:00.123Z",
		"2025-01-01T00:00:00-05:30",
	]) {
		const parsed = parseRfc3339(value);
		expect(parsed).toBeInstanceOf(Date);
		expect(parsed?.getTime()).toBe(Date.parse(value));
	}
});

test("accepts every real calendar day and the extreme valid components", () => {
	for (const value of [
		"2024-02-29T00:00:00Z",
		"2000-02-29T00:00:00Z",
		"2025-01-31T23:59:59.999Z",
		"2025-04-30T00:00:00Z",
		"2025-12-31T23:59:59Z",
		"2025-01-01T00:00:00+23:59",
		"2025-01-01T00:00:00-23:59",
		"2025-01-01T00:00:00-00:00",
		"0000-01-01T00:00:00Z",
		"9999-12-31T23:59:59.999Z",
	]) {
		const parsed = parseRfc3339(value);
		expect(parsed).toBeInstanceOf(Date);
		expect(parsed?.getTime()).toBe(Date.parse(value));
	}
	expect(parseRfc3339("2025-01-01T12:00:00+05:30")?.toISOString()).toBe("2025-01-01T06:30:00.000Z");
});

test("rejects strings that are not RFC 3339", () => {
	expect(parseRfc3339("2025-01-01 00:00:00Z")).toBeUndefined();
	expect(parseRfc3339("2025-01-01T00:00:00.1234Z")).toBeUndefined();
	expect(parseRfc3339("2025-01-01T00:00:00z")).toBeUndefined();
	expect(parseRfc3339("2025-01-01")).toBeUndefined();
	expect(parseRfc3339("Invalid Date")).toBeUndefined();
});

test("rejects impossible dates instead of rolling them over", () => {
	for (const value of [
		"2025-02-30T00:00:00Z",
		"2025-02-29T00:00:00Z",
		"2100-02-29T00:00:00Z",
		"2025-04-31T00:00:00Z",
		"2025-06-31T00:00:00Z",
		"2025-09-31T00:00:00Z",
		"2025-11-31T00:00:00Z",
		"2025-01-32T00:00:00Z",
		"2025-00-01T00:00:00Z",
		"2025-13-01T00:00:00Z",
		"2025-01-00T00:00:00Z",
		"2025-01-01T24:00:00Z",
		"2025-01-01T23:60:00Z",
		// No leap seconds: Python, Go and Rust reject ":60" too.
		"2025-01-01T23:59:60Z",
		"2016-12-31T23:59:60Z",
		"2025-01-01T00:00:00+24:00",
		"2025-01-01T00:00:00-24:00",
		"2025-01-01T00:00:00+05:60",
		"2025-01-01T00:00:00+99:99",
	]) {
		expect(parseRfc3339(value)).toBeUndefined();
	}
});
