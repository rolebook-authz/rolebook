import { types } from "node:util";

/**
 * Strict structural fingerprints for `listAccess()` revalidation: two values get the same
 * fingerprint only if they are the same value, and a value this encoding cannot represent
 * faithfully gets none (`undefined`), which never matches anything.
 *
 * Encoding, each node tagged by its type:
 *
 * - `u` undefined, `n` null, `t` true, `f` false;
 * - numbers: `N` NaN, `P` Infinity, `M` -Infinity, `Z` -0, otherwise `d` and the shortest
 *   round-trip decimal of the value (`String(value)`, unique per finite non-zero-sign value);
 * - `b` and the decimal of a bigint;
 * - `s` and the string itself, compared by exact UTF-16 code units, lone surrogates included;
 * - `D` and the time of a valid `Date`, `x` for an invalid one;
 * - `a`, the length, then each element length-prefixed, with `h` for a hole;
 * - `o` (prototype `Object.prototype`) or `O` (prototype `null`), the member count, then each
 *   member as its length-prefixed key and length-prefixed value, keys sorted by code unit, so
 *   member order does not matter and array order does.
 *
 * The length prefixes make the encoding unambiguous: without them, the boundary between two
 * elements, between a key and its value, or between two members could move without changing the
 * text (`["a", "sb"]` and `["as", "b"]` would both read `a2:sassb`).
 *
 * No fingerprint: a function, a symbol, a proxy, any object whose prototype is not
 * `Object.prototype`, `null`, `Array.prototype` or (for a real `Date`) `Date.prototype` (so a
 * `Map`, a `Set`, a boxed primitive, a typed array or any class instance), an accessor property,
 * a symbol-keyed or non-enumerable own property, a `Date` or array with extra own properties, a
 * cycle, an array longer than `MAX_FINGERPRINT_ARRAY_LENGTH`, nesting deeper than
 * `MAX_FINGERPRINT_DEPTH`, and more than `MAX_FINGERPRINT_NODES` nodes in all.
 *
 * What runs while fingerprinting: no property of the value is read except through
 * `Object.getOwnPropertyDescriptor`, and no method of the value is called (no getter, `toJSON`,
 * `valueOf` or `Symbol.toPrimitive`); a proxy is detected with `util.types.isProxy` and refused
 * before any of its traps could run. The built-ins that inspect the value (`getPrototypeOf`,
 * `getOwnPropertyDescriptor`, `Reflect.ownKeys`, `Array.isArray`, `util.types.isProxy` and
 * `isDate`, and `Date.prototype.getTime`) are captured when this module loads. General helpers
 * applied only to primitives and to the encoder's own strings, sets and arrays (`String`,
 * `Number`, `Number.isInteger`, `Set`, and array `push`, `sort`, `map` and `join`) are used as the
 * runtime provides them, not captured.
 */

/**
 * The most containers (objects, arrays, dates) nested inside one another in a fingerprinted
 * value, the outermost included. The three call sites hold at most about 20: a resolved
 * principal (principal, subject or fact, attributes or values) and a hydrated snapshot (batch,
 * snapshot, resource, attributes) each add four levels around attribute values that Rolebook Core
 * already bounds at 16 levels, and a candidate page is three levels deep. 32 leaves room above
 * that; anything deeper is not a value these reads can legitimately return.
 */
export const MAX_FINGERPRINT_DEPTH = 32;
/** Longer arrays get no fingerprint; every array these reads return is bounded far below it. */
export const MAX_FINGERPRINT_ARRAY_LENGTH = 100_000;
/**
 * The most nodes one fingerprint visits: every value reached, the root, each container, each
 * primitive and each array hole, counted once per time it is reached (a subtree referenced twice
 * counts twice). The largest legitimate input is a hydration batch: at most
 * `MAX_ACCESS_BATCH_SIZE` (200) snapshots, each with a trusted resource whose attributes Rolebook
 * Core bounds at 1,024 nodes and whose ancestry it bounds at 16 references, an ownership record,
 * and the actor's memberships projected to at most 65 principals, so under 2,500 nodes per
 * snapshot and under 500,000 per batch. A principal (at most 256 assignments of about ten nodes,
 * attributes of at most 1,024 nodes, and its facts) and a candidate page (at most 200 candidates
 * of three nodes) are far smaller. One million is twice the largest of them, and bounds the work of
 * every attempt at a page whatever an adapter returns.
 */
export const MAX_FINGERPRINT_NODES = 1_000_000;

const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const isArray = Array.isArray;
const isProxy = types.isProxy;
const isDate = types.isDate;
const dateTime = Date.prototype.getTime;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const datePrototype = Date.prototype;
const numberIsNaN = Number.isNaN;
const objectIs = Object.is;

/** Raised inside the encoder for a value it cannot represent; never escapes this module. */
const UNREPRESENTABLE: unique symbol = Symbol("unrepresentable");

/** One fingerprint's progress: nodes visited so far, and the containers being encoded. */
interface EncodingState {
	nodes: number;
	readonly ancestors: Set<object>;
}

function visit(state: EncodingState): void {
	state.nodes += 1;
	if (state.nodes > MAX_FINGERPRINT_NODES) throw UNREPRESENTABLE;
}

function prefixed(text: string): string {
	return `${text.length}:${text}`;
}

function encodeNumber(value: number): string {
	if (numberIsNaN(value)) return "N";
	if (value === Number.POSITIVE_INFINITY) return "P";
	if (value === Number.NEGATIVE_INFINITY) return "M";
	if (objectIs(value, -0)) return "Z";
	return `d${String(value)}`;
}

/** A data property's value, or `UNREPRESENTABLE` for an accessor or non-enumerable property. */
function dataValue(object: object, key: string): unknown {
	const descriptor = getOwnPropertyDescriptor(object, key);
	if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true)
		throw UNREPRESENTABLE;
	return descriptor.value;
}

function encodeArray(value: readonly unknown[], depth: number, state: EncodingState): string {
	const length: unknown = getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || length > MAX_FINGERPRINT_ARRAY_LENGTH) throw UNREPRESENTABLE;
	// Only "length" and index keys: no other string or symbol key.
	let indices = 0;
	for (const key of ownKeys(value)) {
		if (key === "length") continue;
		if (typeof key !== "string") throw UNREPRESENTABLE;
		const index = Number(key);
		if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key)
			throw UNREPRESENTABLE;
		indices += 1;
	}
	const items: string[] = [];
	let present = 0;
	for (let index = 0; index < length; index += 1) {
		const key = String(index);
		if (getOwnPropertyDescriptor(value, key) === undefined) {
			visit(state);
			items.push(prefixed("h"));
			continue;
		}
		present += 1;
		items.push(prefixed(encode(dataValue(value, key), depth + 1, state)));
	}
	if (present !== indices) throw UNREPRESENTABLE;
	return `a${length}:${items.join("")}`;
}

function encodeObject(value: object, tag: "o" | "O", depth: number, state: EncodingState): string {
	const keys: string[] = [];
	for (const key of ownKeys(value)) {
		if (typeof key !== "string") throw UNREPRESENTABLE;
		keys.push(key);
	}
	// Default sort compares UTF-16 code units, so the order of members does not matter.
	keys.sort();
	const members = keys.map(
		(key) => `${prefixed(key)}${prefixed(encode(dataValue(value, key), depth + 1, state))}`,
	);
	return `${tag}${keys.length}:${members.join("")}`;
}

function encode(value: unknown, depth: number, state: EncodingState): string {
	visit(state);
	switch (typeof value) {
		case "undefined":
			return "u";
		case "boolean":
			return value ? "t" : "f";
		case "number":
			return encodeNumber(value);
		case "bigint":
			return `b${String(value)}`;
		case "string":
			return `s${value}`;
		case "symbol":
		case "function":
			throw UNREPRESENTABLE;
	}
	if (value === null) return "n";
	const object = value as object;
	// A proxy could answer each read differently; it is refused before any trap could run.
	if (isProxy(object) || depth >= MAX_FINGERPRINT_DEPTH || state.ancestors.has(object))
		throw UNREPRESENTABLE;
	state.ancestors.add(object);
	try {
		const prototype: unknown = getPrototypeOf(object);
		if (isDate(object)) {
			if (prototype !== datePrototype || ownKeys(object).length > 0) throw UNREPRESENTABLE;
			const time = dateTime.call(object as Date);
			return numberIsNaN(time) ? "x" : `D${time}`;
		}
		if (isArray(object)) {
			if (prototype !== arrayPrototype) throw UNREPRESENTABLE;
			return encodeArray(object as readonly unknown[], depth, state);
		}
		if (prototype === objectPrototype) return encodeObject(object, "o", depth, state);
		if (prototype === null) return encodeObject(object, "O", depth, state);
		throw UNREPRESENTABLE;
	} finally {
		state.ancestors.delete(object);
	}
}

/** The fingerprint of `value`, or `undefined` when it cannot be represented faithfully. */
export function fingerprint(value: unknown): string | undefined {
	try {
		return encode(value, 0, { nodes: 0, ancestors: new Set() });
	} catch {
		// UNREPRESENTABLE, or anything else such as a stack overflow: no fingerprint.
		return undefined;
	}
}

/**
 * The fingerprint of an array taken as a multiset: the same elements in any order compare equal,
 * so a hydration read whose rows come back in another order is the same answer. The container is
 * checked as strictly as `fingerprint()` checks an array, within the same node budget; holes are
 * not allowed.
 */
export function fingerprintMultiset(value: unknown): string | undefined {
	const whole = fingerprint(value);
	if (whole === undefined || !isArray(value)) return undefined;
	const length = getOwnPropertyDescriptor(value, "length")?.value as number;
	const elements: string[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined) return undefined;
		const element = fingerprint(descriptor.value);
		if (element === undefined) return undefined;
		elements.push(prefixed(element));
	}
	elements.sort();
	return `m${elements.length}:${elements.join("")}`;
}

/** Copy a value `fingerprint()` already accepted, keeping prototypes, without running its code. */
function copyRepresentable(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (isDate(value)) return Object.freeze(new Date(dateTime.call(value as Date)));
	if (isArray(value)) {
		const length = getOwnPropertyDescriptor(value, "length")?.value as number;
		const copy: unknown[] = new Array(length);
		for (let index = 0; index < length; index += 1) {
			const descriptor = getOwnPropertyDescriptor(value, String(index));
			if (descriptor) copy[index] = copyRepresentable(descriptor.value);
		}
		return Object.freeze(copy);
	}
	const copy: Record<string, unknown> =
		getPrototypeOf(value) === null ? Object.create(null) : ({} as Record<string, unknown>);
	for (const key of ownKeys(value) as string[]) {
		// defineProperty, not assignment: an own "__proto__" key stays an ordinary member.
		Object.defineProperty(copy, key, {
			value: copyRepresentable((getOwnPropertyDescriptor(value, key) as PropertyDescriptor).value),
			enumerable: true,
			writable: false,
			configurable: false,
		});
	}
	return Object.freeze(copy);
}

/**
 * Capture a value exactly once: its strict fingerprint and a deeply frozen copy with the same
 * prototypes (`null`, `Object`, `Array`, `Date`), or `undefined` when `fingerprint()` refuses it.
 * Only own data descriptors are read, so no getter, proxy trap or method of the value runs, and
 * nothing can change between the fingerprint and the copy.
 */
export function captureRepresentable<T>(
	value: T,
): { readonly value: T; readonly fingerprint: string } | undefined {
	const encoded = fingerprint(value);
	if (encoded === undefined) return undefined;
	try {
		return { value: copyRepresentable(value) as T, fingerprint: encoded };
	} catch {
		return undefined;
	}
}
