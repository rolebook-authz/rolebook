/**
 * ROLEBOOK-76 one-shot capture of untrusted request values (SECURITY_MODEL invariant 9).
 *
 * Every external value (grant request, bounds, dispatch, tuples, intent, receipt) is copied
 * exactly once from own data-property descriptors into frozen native containers, and only the
 * copy is ever validated or used. A Proxy, accessor, symbol key, non-enumerable or inherited
 * property, sparse array, non-plain object, cycle, non-finite number, or a throwing trap anywhere
 * makes the whole capture `undefined` (the caller's INVALID_REQUEST / REFUSED), never an escape.
 * Re-reading the original object after capture is a defect: a getter or trap could answer
 * differently the second time.
 */
import { types } from "node:util";

export type CapturedValue =
	| string
	| number
	| boolean
	| null
	| readonly CapturedValue[]
	| { readonly [key: string]: CapturedValue };

const MAX_DEPTH = 16;
const MAX_NODES = 8_192;
/** Absolute ceiling for any declared-domain cap passed to `captureUntrusted`. */
const MAX_DECLARED_NODES = 32_768;
const MAX_STRING = 8_192;

/** Thrown internally to abandon a capture; `captureUntrusted` catches every throw. */
const REFUSED = new Error("capture refused");

function copy(
	value: unknown,
	depth: number,
	budget: {
		nodes: number;
		readonly max: number;
		readonly maxString: number;
		readonly maxDepth?: number;
	},
	seen: Set<object>,
): CapturedValue {
	budget.nodes += 1;
	if (budget.nodes > budget.max || depth > (budget.maxDepth ?? MAX_DEPTH)) throw REFUSED;
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value.length > budget.maxString) throw REFUSED;
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw REFUSED;
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value !== "object" || types.isProxy(value) || seen.has(value)) throw REFUSED;
	seen.add(value);
	try {
		const keys = Reflect.ownKeys(value);
		if (keys.length > budget.max) throw REFUSED;
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype) throw REFUSED;
			const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
			if (typeof length !== "number" || !Number.isSafeInteger(length) || keys.length !== length + 1)
				throw REFUSED;
			const items: CapturedValue[] = [];
			for (let index = 0; index < length; index += 1) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
				if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true)
					throw REFUSED;
				items.push(copy(descriptor.value, depth + 1, budget, seen));
			}
			return Object.freeze(items);
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) throw REFUSED;
		const result: Record<string, CapturedValue> = {};
		for (const key of keys) {
			if (typeof key !== "string") throw REFUSED;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) throw REFUSED;
			Object.defineProperty(result, key, {
				value: copy(descriptor.value, depth + 1, budget, seen),
				enumerable: true,
				writable: false,
				configurable: false,
			});
		}
		return Object.freeze(result);
	} finally {
		seen.delete(value);
	}
}

/**
 * The frozen one-shot copy, or `undefined` when the value cannot be captured safely. `maxNodes`
 * defaults to the generic 8,192-node cap; a caller with a larger DECLARED domain (operation
 * tuples) passes its own finite, documented cap. Every other bound (depth, string length,
 * proxies, accessors, cycles) is unchanged.
 */
export function captureUntrusted(
	value: unknown,
	options: { readonly maxNodes?: number; readonly maxString?: number } = {},
): CapturedValue | undefined {
	const max = options.maxNodes ?? MAX_NODES;
	if (!Number.isSafeInteger(max) || max < 1 || max > MAX_DECLARED_NODES) return undefined;
	try {
		const maxString = options.maxString ?? MAX_STRING;
		if (!Number.isSafeInteger(maxString) || maxString < 1 || maxString > 22000) return undefined;
		return copy(value, 0, { nodes: 0, max, maxString }, new Set());
	} catch {
		// Includes a throwing Proxy/getter trap: hostile input is refused, never propagated.
		return undefined;
	}
}

/** Capture a recovery proposal without charging its wrapper to the write intent's depth budget. */
export function captureOutcomeProposal(value: unknown): CapturedValue | undefined {
	if (!value || typeof value !== "object" || types.isProxy(value)) return undefined;
	const proto = Object.getPrototypeOf(value);
	if (proto !== null && proto !== Object.prototype) return undefined;
	const keys = Reflect.ownKeys(value);
	if (keys.length !== 1 || keys[0] !== "intent") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, "intent");
	return descriptor?.enumerable && "value" in descriptor
		? captureUntrusted(descriptor.value)
		: undefined;
}

/** One reviewed import chunk and its bounded digest manifest. */
export function captureImportData<T>(value: T): T {
	return copy(
		value,
		0,
		{ nodes: 0, max: 4_000_000, maxString: 8192, maxDepth: 64 },
		new Set(),
	) as T;
}
