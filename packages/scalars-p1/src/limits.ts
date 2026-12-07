import type { P1Limits } from "./types.js";

const LIMIT_KEYS = [
	"maxBytes",
	"maxDepth",
	"maxValues",
	"maxObjectMembers",
	"maxArrayEntries",
	"maxStringBytes",
] as const;

// Captured at load so later changes to the globals cannot alter validation.
const ownKeys = Reflect.ownKeys;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const getPrototypeOf = Reflect.getPrototypeOf;
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
const isSafeInteger = Number.isSafeInteger;
const objectPrototype = Object.prototype;

/**
 * Reads the six budgets from a plain object of own data properties without invoking accessors.
 * Returns undefined for anything else: a missing, extra or symbol key, an accessor, a value that is
 * not a nonnegative safe integer, a non-plain object, or a proxy whose traps throw.
 */
export function readLimits(value: unknown): P1Limits | undefined {
	try {
		if (value === null || typeof value !== "object" || isArray(value)) return undefined;
		const prototype = getPrototypeOf(value);
		if (prototype !== objectPrototype && prototype !== null) return undefined;
		if (ownKeys(value).length !== LIMIT_KEYS.length) return undefined;
		const read: Record<string, number> = {};
		for (const key of LIMIT_KEYS) {
			const descriptor = getOwnPropertyDescriptor(value, key);
			// An own `value` only: `in` would also see a `value` inherited from a polluted prototype.
			if (descriptor === undefined || !hasOwn(descriptor, "value")) return undefined;
			const budget: unknown = descriptor.value;
			if (typeof budget !== "number" || !isSafeInteger(budget) || budget < 0) return undefined;
			read[key] = budget;
		}
		return read as unknown as P1Limits;
	} catch {
		return undefined;
	}
}
