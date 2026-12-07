import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { P1Limits, P1Result, P1Value } from "../src/index.js";

/** The shared exact-byte corpus. Other implementations read this same file. */
export const FIXTURE_PATH = join(import.meta.dir, "..", "fixtures", "p1-v1.json");

export type ByteSpec =
	| { readonly ascii: string; readonly repeat?: number }
	| { readonly hex: string; readonly repeat?: number }
	| { readonly parts: readonly ByteSpec[] };

export type ExpectedValue =
	| { readonly null: true }
	| { readonly boolean: boolean }
	| { readonly number: string }
	| { readonly string: ByteSpec }
	| { readonly array: readonly ExpectedValue[] }
	| { readonly object: readonly { readonly key: ByteSpec; readonly value: ExpectedValue }[] };

export type Expectation =
	| { readonly value: ExpectedValue }
	| { readonly error: string }
	| { readonly accepted: true };

export interface FixtureCase {
	readonly id: string;
	readonly input: ByteSpec;
	readonly bytes?: number;
	readonly limits?: string;
	readonly limitsOverride?: Readonly<Record<string, number>>;
	readonly limitsRaw?: unknown;
	readonly expect: Expectation;
}

export interface FixtureFile {
	readonly profile: string;
	readonly fixtureFormat: number;
	readonly notes: readonly string[];
	readonly defaultLimits: string;
	readonly limitProfiles: Readonly<Record<string, P1Limits>>;
	readonly cases: readonly FixtureCase[];
}

export type Parse = (bytes: Uint8Array, limits: P1Limits) => P1Result;

export function loadFixtures(): FixtureFile {
	return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as FixtureFile;
}

function repeated(chunk: readonly number[], repeat: number | undefined): number[] {
	const count = repeat ?? 1;
	if (!Number.isSafeInteger(count) || count < 1) throw new Error(`bad repeat ${String(repeat)}`);
	const out: number[] = [];
	for (let index = 0; index < count; index++) out.push(...chunk);
	return out;
}

function specList(spec: ByteSpec): number[] {
	if ("parts" in spec) {
		if (!Array.isArray(spec.parts) || spec.parts.length === 0) throw new Error("empty parts");
		return spec.parts.flatMap((part) => specList(part));
	}
	if ("ascii" in spec) {
		const chunk: number[] = [];
		for (let index = 0; index < spec.ascii.length; index++) {
			const code = spec.ascii.charCodeAt(index);
			if (code < 0x20 || code > 0x7e) throw new Error(`non-printable ascii in ${spec.ascii}`);
			chunk.push(code);
		}
		return repeated(chunk, spec.repeat);
	}
	if (!/^(?:[0-9a-f]{2})*$/.test(spec.hex)) throw new Error(`bad hex ${spec.hex}`);
	const chunk: number[] = [];
	for (let index = 0; index < spec.hex.length; index += 2)
		chunk.push(Number.parseInt(spec.hex.slice(index, index + 2), 16));
	return repeated(chunk, spec.repeat);
}

/** The exact bytes a byte spec denotes. Throws on a malformed spec. */
export function specBytes(spec: ByteSpec): Uint8Array {
	return Uint8Array.from(specList(spec));
}

/** The limits argument for a case: a raw value, or a named profile with field overrides. */
export function caseLimits(file: FixtureFile, fixture: FixtureCase): unknown {
	if ("limitsRaw" in fixture) return fixture.limitsRaw;
	const profile = file.limitProfiles[fixture.limits ?? file.defaultLimits];
	if (profile === undefined) throw new Error(`${fixture.id}: unknown limit profile`);
	const limits: Record<string, number> = { ...profile };
	for (const [key, value] of Object.entries(fixture.limitsOverride ?? {})) {
		if (!(key in limits)) throw new Error(`${fixture.id}: unknown override ${key}`);
		limits[key] = value;
	}
	return limits;
}

/** The 16 lowercase hexadecimal digits of a number's binary64 bit pattern. */
export function bitsHex(value: number): string {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	return view.getBigUint64(0).toString(16).padStart(16, "0");
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The first difference between a decoded value and its expectation, or undefined. */
export function valueMismatch(
	actual: unknown,
	expected: ExpectedValue,
	path: string,
): string | undefined {
	if ("null" in expected) return actual === null ? undefined : `${path}: expected null`;
	if ("boolean" in expected)
		return actual === expected.boolean ? undefined : `${path}: expected ${expected.boolean}`;
	if ("number" in expected) {
		if (typeof actual !== "number") return `${path}: expected a number`;
		const bits = bitsHex(actual);
		return bits === expected.number
			? undefined
			: `${path}: bits ${bits}, expected ${expected.number}`;
	}
	if ("string" in expected) {
		if (typeof actual !== "string") return `${path}: expected a string`;
		if (!actual.isWellFormed()) return `${path}: string is not well formed`;
		const bytes = new TextEncoder().encode(actual);
		const want = specBytes(expected.string);
		return sameBytes(bytes, want)
			? undefined
			: `${path}: string ${hex(bytes)}, expected ${hex(want)}`;
	}
	if ("array" in expected) {
		if (!Array.isArray(actual) || Object.getPrototypeOf(actual) !== Array.prototype)
			return `${path}: expected a plain array`;
		if (actual.length !== expected.array.length)
			return `${path}: length ${actual.length}, expected ${expected.array.length}`;
		for (let index = 0; index < actual.length; index++) {
			const item = expected.array[index] as ExpectedValue;
			const mismatch = valueMismatch(actual[index], item, `${path}[${index}]`);
			if (mismatch !== undefined) return mismatch;
		}
		return undefined;
	}
	if (actual === null || typeof actual !== "object" || Array.isArray(actual))
		return `${path}: expected an object`;
	if (Object.getPrototypeOf(actual) !== null) return `${path}: object prototype is not null`;
	const keys = Reflect.ownKeys(actual);
	if (keys.length !== expected.object.length)
		return `${path}: ${keys.length} members, expected ${expected.object.length}`;
	for (const member of expected.object) {
		const key = new TextDecoder("utf-8", { fatal: true }).decode(specBytes(member.key));
		const descriptor = Reflect.getOwnPropertyDescriptor(actual, key);
		if (descriptor === undefined) return `${path}: missing member ${JSON.stringify(key)}`;
		if (
			!("value" in descriptor) ||
			descriptor.enumerable !== true ||
			descriptor.writable !== true ||
			descriptor.configurable !== true
		)
			return `${path}: member ${JSON.stringify(key)} is not an ordinary data property`;
		const mismatch = valueMismatch(
			descriptor.value,
			member.value,
			`${path}.${JSON.stringify(key)}`,
		);
		if (mismatch !== undefined) return mismatch;
	}
	return undefined;
}

/** Runs one case through `parse`; returns a description of any disagreement, or undefined. */
export function evaluateCase(
	parse: Parse,
	file: FixtureFile,
	fixture: FixtureCase,
): string | undefined {
	const bytes = specBytes(fixture.input);
	if (fixture.bytes !== undefined && bytes.length !== fixture.bytes)
		return `input has ${bytes.length} bytes, the fixture says ${fixture.bytes}`;
	const result = parse(bytes, caseLimits(file, fixture) as P1Limits);
	const expect = fixture.expect;
	if ("error" in expect) {
		if (result.ok) return `expected ${expect.error}, got a value`;
		if (Object.keys(result.error).join() !== "code") return "error object is not { code }";
		return result.error.code === expect.error
			? undefined
			: `expected ${expect.error}, got ${result.error.code}`;
	}
	if (!result.ok) return `expected a value, got ${result.error.code}`;
	if ("accepted" in expect) return undefined;
	return valueMismatch(result.value as P1Value, expect.value, "$");
}

/** The ASCII text of a case's input when it is a bare RFC 8259 number token, else undefined. */
export function numberToken(fixture: FixtureCase): string | undefined {
	const bytes = specBytes(fixture.input);
	// Number cases are at most a few hundred bytes; skip large inputs before spreading them.
	if (bytes.length > 1024) return undefined;
	const text = String.fromCharCode(...bytes);
	return /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text) ? text : undefined;
}
