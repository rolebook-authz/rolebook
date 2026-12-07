// The documented source-to-P1 serialization boundary of the first-party authority providers. Only
// strings, booleans, null, safe integers, arrays and plain objects are serialized. Anything else
// (fractions, unsafe integers, -0, NaN, bigint, lone surrogates, accessors, symbols, sparse arrays,
// class instances, cycles) is refused before any byte is produced, so no native value is ever
// rounded or coerced into a token that only looks like the source.

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();

function refuse(reason: string): never {
	throw new TypeError(`value is not P1-serializable: ${reason}`);
}

function text(value: string): string {
	if (LONE_SURROGATE.test(value)) refuse("lone surrogate");
	return JSON.stringify(value);
}

function write(node: unknown, open: Set<object>): string {
	if (node === null) return "null";
	if (typeof node === "string") return text(node);
	if (typeof node === "boolean") return node ? "true" : "false";
	if (typeof node === "number") {
		if (!Number.isSafeInteger(node) || Object.is(node, -0)) refuse("number is not a safe integer");
		return String(node);
	}
	if (typeof node !== "object") refuse(typeof node);
	if (open.has(node)) refuse("cycle");
	open.add(node);
	try {
		const prototype: unknown = Object.getPrototypeOf(node);
		if (Object.getOwnPropertySymbols(node).length > 0) refuse("symbol key");
		if (Array.isArray(node)) {
			if (prototype !== Array.prototype) refuse("array subclass");
			const items: string[] = [];
			for (let index = 0; index < node.length; index++) {
				const descriptor = Object.getOwnPropertyDescriptor(node, index);
				if (descriptor === undefined || !("value" in descriptor))
					refuse("sparse or accessor entry");
				items.push(write(descriptor.value, open));
			}
			return `[${items.join(",")}]`;
		}
		if (prototype !== Object.prototype && prototype !== null) refuse("not a plain object");
		const members: string[] = [];
		for (const key of Object.keys(node)) {
			const descriptor = Object.getOwnPropertyDescriptor(node, key) as PropertyDescriptor;
			if (!("value" in descriptor)) refuse("accessor member");
			members.push(`${text(key)}:${write(descriptor.value, open)}`);
		}
		return `{${members.join(",")}}`;
	} finally {
		open.delete(node);
	}
}

/** Serializes `value` to P1 bytes, or throws a TypeError for anything outside the P1 subset. */
export function encodeP1(value: unknown): Uint8Array {
	return encoder.encode(write(value, new Set()));
}
