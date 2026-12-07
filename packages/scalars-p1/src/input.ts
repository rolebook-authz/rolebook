// The %TypedArray%.prototype intrinsics, captured at load. Their getters read internal slots, so a
// proxy, a look-alike object or an overridden Symbol.toStringTag cannot pass as a Uint8Array.
const typedArrayPrototype = Reflect.getPrototypeOf(Uint8Array.prototype) as object;
const tagGetter = (
	Reflect.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag) as PropertyDescriptor
).get as (this: unknown) => string | undefined;
const lengthGetter = (
	Reflect.getOwnPropertyDescriptor(typedArrayPrototype, "length") as PropertyDescriptor
).get as (this: unknown) => number;
const typedArraySet = (
	Reflect.getOwnPropertyDescriptor(typedArrayPrototype, "set") as PropertyDescriptor
).value as (this: Uint8Array, source: Uint8Array) => void;
const apply = Reflect.apply;

/** The element count of a genuine Uint8Array (subclasses included), otherwise undefined. */
export function inputLength(bytes: unknown): number | undefined {
	if (apply(tagGetter, bytes, []) !== "Uint8Array") return undefined;
	return apply(lengthGetter, bytes, []);
}

/**
 * A fresh copy of `bytes`, which inputLength accepted with `length` elements. Undefined when the
 * copy cannot be made, for example because the source buffer has been detached or the allocation
 * throws a catchable error. A fatal out-of-memory condition is not catchable and is not handled.
 */
export function copyInput(bytes: unknown, length: number): Uint8Array | undefined {
	try {
		const copy = new Uint8Array(length);
		apply(typedArraySet, copy, [bytes]);
		return copy;
	} catch {
		return undefined;
	}
}
