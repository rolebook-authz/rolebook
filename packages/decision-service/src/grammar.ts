import type { Ref } from "./types.js";

// Core's public grammar, restated because Core does not export its validators. Core still
// validates every value again; these only decide what the public protocol admits before
// authority is loaded. `tests/grammar.test.ts` pins agreement with Core's own behaviour.
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const MAX_OPAQUE_ID = 128;
const MAX_FIELD = 512;
const MAX_FIELD_SEGMENTS = 16;

export const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ITEM_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]{1,128}$/;

export function safeName(value: unknown): value is string {
	return typeof value === "string" && SAFE_NAME.test(value) && !UNSAFE_NAMES.has(value);
}

export function opaqueId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_OPAQUE_ID;
}

/** Nonempty printable ASCII of 1..128 characters. */
export function printableAscii(value: unknown): value is string {
	return typeof value === "string" && PRINTABLE_ASCII.test(value);
}

export function fieldPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_FIELD) return false;
	const segments = value.split(".");
	return segments.length <= MAX_FIELD_SEGMENTS && segments.every((segment) => safeName(segment));
}

/** A decoded P1 object: null prototype, own data members only. */
export type P1Object = Record<string, unknown>;

export function isObject(value: unknown): value is P1Object {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when `value` has exactly the `required` keys plus any subset of `optional`. */
export function closedKeys(
	value: P1Object,
	required: readonly string[],
	optional: readonly string[] = [],
): boolean {
	const keys = Object.keys(value);
	for (const key of required) if (!Object.hasOwn(value, key)) return false;
	return keys.every((key) => required.includes(key) || optional.includes(key));
}

/** A decoded `{type,id}` with exactly those members, in Core's ref grammar. */
export function refValue(value: unknown): value is Ref {
	return (
		isObject(value) &&
		closedKeys(value, ["type", "id"]) &&
		safeName(value["type"]) &&
		opaqueId(value["id"])
	);
}

export function sameRef(left: Ref, right: Ref): boolean {
	return left.type === right.type && left.id === right.id;
}

export function frozenRef(ref: Ref): Ref {
	return Object.freeze({ type: ref.type, id: ref.id });
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const lengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")?.get as (
	this: unknown,
) => number;
const tagGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get as (
	this: unknown,
) => string | undefined;
const setMethod = Uint8Array.prototype.set;

/**
 * A private copy of a genuine `Uint8Array` (or subclass), read through internal-slot getters
 * captured at load, or undefined. Never reads an own `length`, never shares the caller's buffer.
 * `maxBytes` is checked before any copy is allocated.
 */
export function copyBytes(value: unknown, maxBytes: number): Uint8Array | "too_large" | undefined {
	// The tag getter never throws and answers "Uint8Array" only for a genuine Uint8Array (or
	// subclass) internal slot, so the length getter and `set` below cannot see a look-alike.
	if (tagGetter.call(value) !== "Uint8Array") return undefined;
	try {
		const length = lengthGetter.call(value);
		if (length > maxBytes) return "too_large";
		const copy = new Uint8Array(length);
		setMethod.call(copy, value as Uint8Array);
		return copy;
	} catch {
		// Even a genuine Uint8Array can have a detached buffer.
		return undefined;
	}
}

/**
 * Own enumerable data properties of a plain or null-prototype object, without invoking
 * accessors. Undefined for anything else, including proxies whose traps throw.
 */
export function ownDataRecord(value: unknown): Record<string, unknown> | undefined {
	try {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		const prototype = Object.getPrototypeOf(value) as unknown;
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		for (const key of Reflect.ownKeys(descriptors)) {
			if (typeof key !== "string") return undefined;
			const descriptor = descriptors[key] as PropertyDescriptor;
			// `Object.hasOwn`, not `in`: an inherited `Object.prototype.value` must not make an
			// accessor descriptor look like a data descriptor.
			if (!Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) return undefined;
			result[key] = descriptor.value;
		}
		return result;
	} catch {
		return undefined;
	}
}

/**
 * A closed, dense plain array's elements read as own data properties, or undefined. Its own keys
 * must be exactly `length` and the indices below it: holes, accessors, symbol keys and any other
 * named property (enumerable or not) are refused, as configuration objects are closed.
 */
export function ownDataArray(value: unknown): unknown[] | undefined {
	try {
		if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
			string,
			PropertyDescriptor
		>;
		const length = (descriptors["length"] as PropertyDescriptor).value as number;
		if (Reflect.ownKeys(descriptors).length !== length + 1) return undefined;
		const result: unknown[] = [];
		for (let index = 0; index < length; index++) {
			const key = String(index);
			if (!Object.hasOwn(descriptors, key)) return undefined;
			const descriptor = descriptors[key] as PropertyDescriptor;
			if (!Object.hasOwn(descriptor, "value")) return undefined;
			result.push(descriptor.value);
		}
		return result;
	} catch {
		return undefined;
	}
}

const HEX = "0123456789abcdef";
export function lowerHex(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += (HEX[byte >> 4] as string) + (HEX[byte & 15] as string);
	return text;
}
