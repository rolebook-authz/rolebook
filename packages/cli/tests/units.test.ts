import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { integerFlag, parseArgs } from "../src/args.js";
import * as api from "../src/index.js";
import { CliError } from "../src/io.js";
import { validate } from "../src/mcp/schema.js";
import { parseExpiry, parseRef } from "../src/refs.js";
import { VERSION } from "../src/version.js";

function usageMessage(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(CliError);
		expect((error as CliError).code).toBe("USAGE");
		return (error as Error).message;
	}
	throw new Error("expected a usage error");
}

describe("arguments", () => {
	const spec = { name: "string", yes: "boolean" } as const;

	test("parses values, booleans, = values and positionals", () => {
		expect(parseArgs(["a", "--name", "x", "--yes", "b"], spec)).toEqual({
			flags: { name: "x", yes: true },
			positionals: ["a", "b"],
		});
		expect(parseArgs(["--name=x=y"], spec).flags).toEqual({ name: "x=y" });
		expect(parseArgs(["--", "--name", "-"], spec).positionals).toEqual(["--name", "-"]);
		expect(parseArgs(["-"], spec).positionals).toEqual(["-"]);
	});

	test("refuses unknown, repeated, valueless and short flags", () => {
		expect(usageMessage(() => parseArgs(["--nope"], spec))).toBe("Unknown option --nope");
		expect(usageMessage(() => parseArgs(["-n"], spec))).toBe("Unknown option -n");
		expect(usageMessage(() => parseArgs(["--yes", "--yes"], spec))).toContain("more than once");
		expect(usageMessage(() => parseArgs(["--yes=1"], spec))).toContain("takes no value");
		expect(usageMessage(() => parseArgs(["--name"], spec))).toContain("needs a value");
		expect(usageMessage(() => parseArgs(["--name="], spec))).toContain("needs a value");
		expect(usageMessage(() => parseArgs(["--name", "--yes"], spec))).toContain("needs a value");
		expect(usageMessage(() => parseArgs(["--constructor", "x"], spec))).toContain("Unknown option");
	});

	test("integer flags", () => {
		const args = parseArgs(["--name", "7"], spec);
		expect(integerFlag(args, "name", 1, 1, 10)).toBe(7);
		expect(integerFlag(parseArgs([], spec), "name", 3, 1, 10)).toBe(3);
		expect(
			usageMessage(() => integerFlag(parseArgs(["--name", "-1"], spec), "name", 1, 1, 10)),
		).toContain("whole number");
		expect(
			usageMessage(() => integerFlag(parseArgs(["--name", "11"], spec), "name", 1, 1, 10)),
		).toContain("from 1 to 10");
	});
});

describe("references and dates", () => {
	test("type:id splits on the first colon", () => {
		expect(parseRef("project:a:b", "resource")).toEqual({ type: "project", id: "a:b" });
		for (const bad of ["project", ":id", "project:"])
			expect(usageMessage(() => parseRef(bad, "resource"))).toContain("must be type:id");
		expect(usageMessage(() => parseRef(`p:${"x".repeat(129)}`, "resource"))).toContain(
			"at most 128",
		);
	});

	test("expiry is a real date or an RFC 3339 time", () => {
		expect(parseExpiry("2027-03-31", "until").toISOString()).toBe("2027-03-31T00:00:00.000Z");
		expect(parseExpiry("2027-03-31T17:00:00+02:00", "until").toISOString()).toBe(
			"2027-03-31T15:00:00.000Z",
		);
		expect(parseExpiry("2028-02-29T12:00:00.5Z", "until").toISOString()).toBe(
			"2028-02-29T12:00:00.500Z",
		);
		// Calendar values are checked, never rolled over: 30 February is not 2 March.
		for (const bad of [
			"2027-02-30",
			"2027-02-30T12:00:00Z",
			"2027-02-29T00:00:00Z",
			"2027-03-31T24:00:00Z",
			"2027-03-31T23:60:00Z",
			"2027-03-31T17:00+02:00",
			"2027-13-01T00:00:00Z",
			"2027-03-31t17:00:00z",
			"31/03/2027",
		]) {
			expect(usageMessage(() => parseExpiry(bad, "until"))).toContain("must be a real date");
		}
	});
});

describe("schema validation", () => {
	const schema = {
		type: "object",
		properties: {
			name: { type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" },
			count: { type: "integer", minimum: 1, maximum: 3 },
			flag: { type: "boolean" },
			nested: { type: "object", properties: {}, additionalProperties: false },
		},
		required: ["name"],
		additionalProperties: false,
	} as const;

	test("reports every problem", () => {
		expect(validate(schema, { name: "abc", count: 2, flag: true, nested: {} })).toEqual([]);
		expect(validate(schema, null)).toEqual(["arguments must be an object"]);
		expect(validate(schema, [])).toEqual(["arguments must be an object"]);
		expect(validate(schema, new Date())).toEqual(["arguments must be an object"]);
		expect(validate(schema, Object.create(null))).toEqual(["arguments.name is required"]);
		expect(validate(schema, { name: 1 })).toEqual(["arguments.name must be a string"]);
		expect(validate(schema, { name: "a" })).toEqual([
			"arguments.name must be at least 2 characters",
		]);
		expect(validate(schema, { name: "abcde" })).toEqual([
			"arguments.name must be at most 4 characters",
		]);
		expect(validate(schema, { name: "AB" })).toEqual(["arguments.name has the wrong format"]);
		expect(validate(schema, { name: "ab", count: 1.5 })).toEqual([
			"arguments.count must be an integer",
		]);
		expect(validate(schema, { name: "ab", count: 4 })).toEqual([
			"arguments.count must be from 1 to 3",
		]);
		expect(validate(schema, { name: "ab", flag: "yes" })).toEqual([
			"arguments.flag must be true or false",
		]);
		expect(validate(schema, { name: "ab", nested: { x: 1 }, extra: 1 })).toEqual([
			"arguments.extra is not accepted",
			"arguments.nested.x is not accepted",
		]);
		expect(validate(schema, JSON.parse('{"name":"ab","__proto__":{"x":1}}'))).toEqual([
			"arguments.__proto__ is not accepted",
		]);
	});
});

describe("package", () => {
	test("the version matches package.json", () => {
		const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		expect(VERSION).toBe(manifest.version);
		expect(manifest.bin).toEqual({ rolebook: "./dist/bin.js" });
	});

	test("the public entry exports the runner, the exit statuses and the version", () => {
		expect(Object.keys(api).sort()).toEqual(["EXIT", "VERSION", "runCli"]);
		expect(api.EXIT).toEqual({ ok: 0, negative: 1, error: 2 });
		expect(api.VERSION).toBe(VERSION);
	});
});
