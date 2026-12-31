/**
 * Bounded, deep, frozen copies of JSON-like values. Every own property is read exactly once from
 * its descriptor, so a getter never runs and a value cannot change between two reads. Accessors,
 * symbol keys, non-enumerable properties, sparse arrays, cycles, non-plain objects and non-finite
 * numbers are refused.
 */

export interface SnapshotLimits {
	readonly depth: number;
	readonly nodes: number;
	readonly keys: number;
	readonly array: number;
	readonly string: number;
}

/** Request facts: generous next to core's own runtime limits, which an allowed check has passed. */
export const FACT_LIMITS: SnapshotLimits = Object.freeze({
	depth: 16,
	nodes: 4096,
	keys: 256,
	array: 512,
	string: 65_536,
});

/** A decision record: its envelope and each fact bag, so a bag at the fact depth limit still fits. */
export const RECORD_LIMITS: SnapshotLimits = Object.freeze({
	depth: FACT_LIMITS.depth + 3,
	nodes: FACT_LIMITS.nodes * 4 + 1024,
	keys: FACT_LIMITS.keys,
	array: FACT_LIMITS.array,
	string: FACT_LIMITS.string,
});

export class SnapshotError extends Error {
	readonly reason?: "too_long";

	constructor(message: string, reason?: "too_long") {
		super(message);
		this.name = "SnapshotError";
		if (reason) this.reason = reason;
	}
}

function refuse(message: string): never {
	throw new SnapshotError(message);
}

/** Own data properties of a plain object, read once, into a null-prototype record. */
export function dataRecord(value: unknown, maximumKeys: number): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		refuse("expected a plain object");
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) refuse("expected a plain object");
	const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	const keys = Reflect.ownKeys(descriptors);
	if (keys.length > maximumKeys) refuse("too many keys");
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") refuse("symbol keys are not supported");
		const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
		if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
			refuse(`property "${key}" must be an enumerable data property`);
		result[key] = descriptor.value;
	}
	return result;
}

/**
 * The entries of a dense array, read once from their descriptors, by core's rules: `length` is an
 * own data property holding a non-negative safe integer, checked against the bound before any
 * entry is enumerated, and the array holds exactly its indices and `length`, every index an
 * enumerable data property. Extra or symbol keys, holes, accessors and non-enumerable entries are
 * refused.
 */
export function dataArray(value: unknown, maximumLength: number): unknown[] {
	if (!Array.isArray(value)) refuse("expected an array");
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length: unknown =
		lengthDescriptor && Object.hasOwn(lengthDescriptor, "value")
			? lengthDescriptor.value
			: undefined;
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
		refuse("array length is invalid");
	if (length > maximumLength) throw new SnapshotError("array is too long", "too_long");
	const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	const current = Object.hasOwn(descriptors, "length") ? descriptors.length : undefined;
	if (!current || !Object.hasOwn(current, "value") || current.value !== length)
		refuse("array length changed while it was read");
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const key = String(index);
		const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
		if (descriptor === undefined) refuse(`array has a hole at ${index}`);
		if (!Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
			refuse(`array entry ${index} must be an enumerable data property`);
		result.push(descriptor.value);
	}
	if (Reflect.ownKeys(descriptors).length !== length + 1) refuse("array has extra properties");
	return result;
}

/** A copy's running node count; pass one to several copies to charge them against one budget. */
export interface SnapshotState {
	nodes: number;
	readonly seen: Set<object>;
}

type State = SnapshotState;

function node(value: unknown, limits: SnapshotLimits, state: State, depth: number): unknown {
	if (depth > limits.depth) refuse("value nesting is too deep");
	state.nodes += 1;
	if (state.nodes > limits.nodes) refuse("value is too large");
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value.length > limits.string) refuse("string is too long");
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) refuse("numbers must be finite");
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value !== "object") refuse(`${typeof value} values are not supported`);
	if (state.seen.has(value)) refuse("cyclic values are not supported");
	state.seen.add(value);
	try {
		if (Array.isArray(value))
			return Object.freeze(
				dataArray(value, limits.array).map((entry) => node(entry, limits, state, depth + 1)),
			);
		const source = dataRecord(value, limits.keys);
		const result: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(source))
			result[key] = node(source[key], limits, state, depth + 1);
		return Object.freeze(result);
	} finally {
		state.seen.delete(value);
	}
}

/** A deep frozen copy of `value`, or a `SnapshotError`. */
export function snapshot<T = unknown>(
	value: unknown,
	limits: SnapshotLimits = FACT_LIMITS,
	state: SnapshotState = { nodes: 0, seen: new Set() },
): T {
	return node(value, limits, state, 0) as T;
}
