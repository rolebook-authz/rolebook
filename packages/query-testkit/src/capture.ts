/**
 * The adapter data contract, in one place. Everything an adapter returns or throws is observed
 * exactly once, synchronously, in the first continuation after the runner awaits the adapter call
 * directly, by reading own property descriptors into a private frozen snapshot. The runner then
 * works only on snapshots and never reads the adapter's object again.
 *
 * Only own data properties are data. An accessor, a missing own member, a member present only on
 * the prototype chain, or a descriptor that cannot be read (a proxy trap that throws) is not.
 * Getters are never invoked, and `Symbol.toStringTag` is never read. Proxies are not detected as
 * such: whatever a single descriptor read yields is the value. A failing descriptor, key or
 * prototype operation is converted where it is performed: a foreign thrown value is never
 * inspected.
 *
 * This module imports only the runtime's own type checks, so both the oracle and the candidate side
 * can use it without sharing anything else.
 */

import { types } from "node:util";

/** A member that is not an own property at all: missing, or present only on the prototype chain. */
export const MISSING: unique symbol = Symbol("query-testkit.missing");
/** An own member that is not data: an accessor, or a descriptor that cannot be read. */
export const NONE: unique symbol = Symbol("query-testkit.none");

/** A value that violates the contract. Callers report it as PAGE_SHAPE or as a harness error. */
export class CaptureError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CaptureError";
	}
}

export function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/**
 * The intrinsic `DOMException.prototype.name` getter, taken once at load, or undefined where the
 * runtime has no `DOMException`. Calling it on a value is a brand check: it succeeds only on a
 * value with DOMException's internal slots and runs no adapter code (the value's own getters, its
 * prototype and its `Symbol.toStringTag` are not consulted).
 */
const domExceptionName: ((this: object) => unknown) | undefined = (() => {
	const DOMExceptionClass: unknown = (globalThis as { DOMException?: unknown }).DOMException;
	if (typeof DOMExceptionClass !== "function") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(
		(DOMExceptionClass as { prototype: object }).prototype,
		"name",
	);
	return typeof descriptor?.get === "function" ? descriptor.get : undefined;
})();

function isDOMException(value: object): boolean {
	if (domExceptionName === undefined) return false;
	try {
		Reflect.apply(domExceptionName, value, []);
		return true;
	} catch {
		return false;
	}
}

/**
 * A native error that is not a `DOMException`. Some runtimes count a `DOMException` as a native
 * error and others do not; it is a record on all of them.
 */
function isNativeErrorOtherThanDOMException(value: object): boolean {
	return types.isNativeError(value) && !isDOMException(value);
}

/**
 * Internal-slot checks for the built-in types that are not records. Each reads only the value's
 * internal slots: no getter, trap or `Symbol.toStringTag` of the value runs.
 */
const NOT_RECORDS: readonly ((value: object) => boolean)[] = [
	(value) => ArrayBuffer.isView(value),
	types.isBoxedPrimitive,
	types.isArrayBuffer,
	types.isMap,
	types.isSet,
	types.isDate,
	types.isRegExp,
	types.isPromise,
	isNativeErrorOtherThanDOMException,
];

/**
 * A record position (the case, the authority envelope, a page, the pageWithTotal envelope),
 * classified intrinsically: a non-null object that is not an array, a typed array or data view, a
 * boxed primitive, an ArrayBuffer, Map, Set, Date, RegExp, Promise or Error (a DOMException is a
 * record). Functions are not records. Null-prototype objects and class instances are. No adapter
 * code runs: `Symbol.toStringTag` is never read, so a tag of any value neither qualifies nor
 * disqualifies a value. A value whose array test fails (a revoked proxy) is not a record.
 */
export function isRecord(value: unknown): value is object {
	if (!isObject(value)) return false;
	try {
		if (isArray(value)) return false;
	} catch {
		return false;
	}
	return !NOT_RECORDS.some((check) => check(value));
}

/**
 * Read one own data property, once. Returns {@link MISSING} when there is no own property and
 * {@link NONE} for an own member that is not data.
 */
export function ownData(target: object, key: PropertyKey): unknown {
	let descriptor: PropertyDescriptor | undefined;
	try {
		descriptor = Object.getOwnPropertyDescriptor(target, key);
	} catch {
		return NONE;
	}
	if (descriptor === undefined) return MISSING;
	return Object.hasOwn(descriptor, "value") ? descriptor.value : NONE;
}

function isArray(value: object): boolean {
	try {
		return Array.isArray(value);
	} catch {
		throw new CaptureError("cannot be read");
	}
}

/** A validated array length: a non-negative safe integer, or a {@link CaptureError}. */
function validLength(length: unknown): number {
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
		throw new CaptureError("has an invalid length");
	return length;
}

/** A descriptor that must be an own data property at an array index. */
function dataEntry(descriptor: PropertyDescriptor | undefined, index: number): PropertyDescriptor {
	if (descriptor === undefined) throw new CaptureError(`has a hole at index ${index}`);
	if (!Object.hasOwn(descriptor, "value"))
		throw new CaptureError(`has an accessor at index ${index}`);
	return descriptor;
}

/**
 * Capture an array of strings of at most `max` entries: the own `length` once, then one own data
 * entry per index. Returns a frozen copy.
 */
export function captureStrings(value: unknown, max: number): readonly string[] {
	if (!isObject(value) || !isArray(value)) throw new CaptureError("is not an array");
	const length = validLength(ownData(value, "length"));
	if (length > max) throw new CaptureError(`has more than ${max} entries`);
	const copy: string[] = [];
	for (let index = 0; index < length; index += 1) {
		let descriptor: PropertyDescriptor | undefined;
		try {
			descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		} catch {
			throw new CaptureError(`cannot be read at index ${index}`);
		}
		const entry: unknown = dataEntry(descriptor, index).value;
		if (typeof entry !== "string") throw new CaptureError(`[${index}] is not a string`);
		copy.push(entry);
	}
	return Object.freeze(copy);
}

/**
 * Core's documented bounds for resource snapshots (values, array entries, object keys, depth), as
 * in `@rolebook/core`'s runtime snapshot profile. A resource beyond them is invalid for Core, so
 * the copy stops there.
 */
const RESOURCE_LIMITS = { nodes: 1024, array: 128, keys: 64, depth: 16 } as const;

/** What one capture has read of one object identity. */
interface Observed {
	keys?: readonly PropertyKey[];
	prototype?: { readonly value: object | null };
	array?: boolean;
	readonly descriptors: Map<PropertyKey, PropertyDescriptor | undefined>;
}

/** A deep own-data copy of a loaded resource, and whether Core would reject the original. */
export interface ResourceSnapshot {
	readonly value: Readonly<Record<string, unknown>>;
	readonly invalid: boolean;
}

/**
 * One resource capture. Each object identity is read at most once (descriptors, keys, prototype
 * and array test are cached), a reference back to an object on the active path is a cycle, and
 * depth and nodes are counted per occurrence, as Core counts them.
 */
class ResourceCapture {
	/** What has been read of each object identity. */
	private readonly seen: Map<object, Observed>;
	/** The objects on the current recursion path; reaching one again is a cycle. */
	private readonly active: Set<object>;
	/** Nodes counted so far, the resource itself included, as Core counts them. */
	private nodes: number;
	/** Set when Core would reject the original: it is then RESOURCE_INVALID, not a harness error. */
	invalid: boolean;

	constructor() {
		this.seen = new Map();
		this.active = new Set();
		this.nodes = 0;
		this.invalid = false;
	}

	private observed(target: object): Observed {
		let entry = this.seen.get(target);
		if (entry === undefined) {
			entry = { descriptors: new Map() };
			this.seen.set(target, entry);
		}
		return entry;
	}

	descriptor(target: object, key: PropertyKey): PropertyDescriptor | undefined {
		const entry = this.observed(target);
		if (entry.descriptors.has(key)) return entry.descriptors.get(key);
		let descriptor: PropertyDescriptor | undefined;
		try {
			descriptor = Object.getOwnPropertyDescriptor(target, key);
		} catch {
			throw new CaptureError(`cannot be read at ${String(key)}`);
		}
		entry.descriptors.set(key, descriptor);
		return descriptor;
	}

	/** The own data value of `key`; anything else is a violation. */
	data(target: object, key: string): unknown {
		const descriptor = this.descriptor(target, key);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
			throw new CaptureError(`has no own data property ${key}`);
		return descriptor.value;
	}

	private keys(target: object): readonly PropertyKey[] {
		const entry = this.observed(target);
		if (entry.keys === undefined) {
			try {
				entry.keys = Reflect.ownKeys(target);
			} catch {
				throw new CaptureError("cannot be read");
			}
		}
		return entry.keys;
	}

	private prototype(target: object): object | null {
		const entry = this.observed(target);
		if (entry.prototype === undefined) {
			try {
				entry.prototype = { value: Object.getPrototypeOf(target) };
			} catch {
				throw new CaptureError("cannot be read");
			}
		}
		return entry.prototype.value;
	}

	private array(target: object): boolean {
		const entry = this.observed(target);
		entry.array ??= isArray(target);
		return entry.array;
	}

	deep(value: unknown, depth: number): unknown {
		this.nodes += 1;
		if (depth > RESOURCE_LIMITS.depth || this.nodes > RESOURCE_LIMITS.nodes) {
			this.invalid = true;
			return undefined;
		}
		// Core rejects a function; it is not retained in the detached snapshot.
		if (typeof value === "function") {
			this.invalid = true;
			return undefined;
		}
		if (!isObject(value)) return value;
		if (this.active.has(value)) {
			this.invalid = true;
			return undefined;
		}
		this.active.add(value);
		try {
			return this.array(value) ? this.copyArray(value, depth) : this.copyObject(value, depth);
		} finally {
			this.active.delete(value);
		}
	}

	/**
	 * An own member Core rejects (an extra array key, a symbol or non-enumerable key): its
	 * descriptor must still be data, and its value is still validated within the limits, but it is
	 * not retained in the snapshot.
	 */
	private rejected(target: object, key: PropertyKey, depth: number): void {
		const descriptor = this.descriptor(target, key);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
			throw new CaptureError(`has no own data property ${String(key)}`);
		this.invalid = true;
		this.deep(descriptor.value, depth + 1);
	}

	/**
	 * An array nested in a resource: the own key set must be exactly the indices below the length
	 * plus `length`. A missing index or an accessor anywhere is a violation; an extra own key, a
	 * non-enumerable entry or a length beyond Core's bound is invalid for Core. Extra own keys are
	 * still validated, as data, within the limits.
	 */
	private copyArray(value: object, depth: number): readonly unknown[] | undefined {
		const lengthDescriptor = this.descriptor(value, "length");
		const length = validLength(
			lengthDescriptor !== undefined && Object.hasOwn(lengthDescriptor, "value")
				? lengthDescriptor.value
				: undefined,
		);
		if (length > RESOURCE_LIMITS.array) {
			this.invalid = true;
			return undefined;
		}
		const keys = this.keys(value);
		const listed = new Set(keys);
		const copy: unknown[] = [];
		for (let index = 0; index < length; index += 1) {
			const key = String(index);
			if (!listed.has(key)) throw new CaptureError(`has a hole at index ${index}`);
			const descriptor = dataEntry(this.descriptor(value, key), index);
			if (!descriptor.enumerable) this.invalid = true;
			copy.push(this.deep(descriptor.value, depth + 1));
		}
		for (const key of keys) {
			if (key === "length" || (typeof key === "string" && isIndexBelow(key, length))) continue;
			this.rejected(value, key, depth);
		}
		return Object.freeze(copy);
	}

	/**
	 * An object nested in a resource. Every own key, string or symbol, enumerable or not, is read
	 * within the limits; an accessor anywhere is a violation. Symbol and non-enumerable keys and a
	 * non-plain prototype are invalid for Core, and only enumerable string keys are copied.
	 */
	private copyObject(value: object, depth: number): object {
		const prototype = this.prototype(value);
		if (prototype !== Object.prototype && prototype !== null) this.invalid = true;
		const keys = this.keys(value);
		if (keys.length > RESOURCE_LIMITS.keys) {
			this.invalid = true;
			return Object.freeze(Object.create(null));
		}
		const copy = Object.create(null) as Record<PropertyKey, unknown>;
		for (const key of keys) {
			const descriptor = this.descriptor(value, key);
			if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
				throw new CaptureError(`has no own data property ${String(key)}`);
			if (typeof key === "symbol" || !descriptor.enumerable) {
				this.rejected(value, key, depth);
				continue;
			}
			Object.defineProperty(copy, key, {
				value: this.deep(descriptor.value, depth + 1),
				enumerable: true,
			});
		}
		return Object.freeze(copy);
	}
}

/** Whether `key` is the canonical string of an array index below `length`. */
function isIndexBelow(key: string, length: number): boolean {
	const index = Number(key);
	return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}

/** The identity a loaded resource must carry: its key and the permission's resource type. */
export interface ResourceIdentity {
	readonly id: string;
	readonly type: string;
}

/**
 * Capture a loaded resource as a deep own-data copy. The own `ref`, `ref.type` and `ref.id` data
 * descriptors are read first and checked against `identity`, even when the rest is invalid for
 * Core; then `ancestors` and `attributes` must be own data properties, whatever the size of the
 * resource. A missing or mismatched identity, a missing or inherited required member, an accessor
 * on a required member or anywhere within Core's limits, an invalid array length, a hole or a
 * throwing trap is a {@link CaptureError}; anything Core would reject (a non-plain object, a symbol
 * or non-enumerable key, an extra array key, a function, a cycle, values beyond Core's bounds)
 * marks the snapshot invalid. Every own descriptor within the limits is read,
 * including those under members that are already invalid, so a violation always wins over invalid
 * data. Only content beyond a limit is left unread.
 */
export function captureResource(value: object, identity: ResourceIdentity): ResourceSnapshot {
	const capture = new ResourceCapture();
	if (capture.descriptor(value, "ref") === undefined)
		throw new CaptureError("has no resource reference");
	const ref = capture.data(value, "ref");
	if (!isObject(ref)) throw new CaptureError("has no resource reference");
	if (capture.descriptor(ref, "id") === undefined || capture.data(ref, "id") !== identity.id)
		throw new CaptureError("is a resource with another id");
	if (capture.descriptor(ref, "type") === undefined || capture.data(ref, "type") !== identity.type)
		throw new CaptureError(`is a resource whose type is not ${JSON.stringify(identity.type)}`);
	// The required members must be own properties: a missing or inherited one is a violation, not a
	// refusal, and is never replaced by a default. An own value Core rejects is RESOURCE_INVALID.
	// Both are checked as data before any size gate, so an accessor is a violation even on a root
	// beyond Core's key bound, whose remaining descriptors are not read.
	for (const member of ["ancestors", "attributes"]) capture.data(value, member);
	const copy = capture.deep(value, 0) as Readonly<Record<string, unknown>>;
	return Object.freeze({ value: copy, invalid: capture.invalid });
}

/**
 * The failure code of a thrown value: an own data property `code` holding a string, on an object
 * or function. Anything else (accessor, inherited, unreadable, non-string) has no code. Reading it
 * never throws.
 */
export function thrownCode(error: unknown): string | undefined {
	if (!isObject(error) && typeof error !== "function") return undefined;
	const code = ownData(error as object, "code");
	return typeof code === "string" ? code : undefined;
}
