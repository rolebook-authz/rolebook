import { expect, mock, test } from "bun:test";
import { types as realTypes } from "node:util";

// Run only by tests/fifth-review.test.ts, in its own `bun test` process, so this module-wide mock of
// `node:util` is invisible to every other test. It reproduces runtimes (such as Node 24.22.2) whose
// `types.isNativeError` is true for a DOMException; amendment 26 makes it a record there too.

const real = { ...realTypes };
// Values the mock reports as native errors whatever their prototype.
const flagged = new WeakSet<object>();
await mock.module("node:util", () => ({
	types: {
		...real,
		isNativeError: (value: unknown) =>
			real.isNativeError(value) ||
			value instanceof DOMException ||
			(typeof value === "object" && value !== null && flagged.has(value)),
	},
}));
const { isRecord } = await import("../../src/capture.js");
const { types: mocked } = await import("node:util");

test("a DOMException is a record where isNativeError includes it", () => {
	let calls = 0;
	const exception = Object.defineProperty(new DOMException("x", "AbortError"), "name", {
		get() {
			calls += 1;
			return "AbortError";
		},
	});
	expect(isRecord(exception)).toBe(true);
	expect(isRecord(new DOMException("y"))).toBe(true);
	expect(calls).toBe(0);
	expect(isRecord(new Error("z"))).toBe(false);
	expect(isRecord(Object.setPrototypeOf(new Error("z"), DOMException.prototype))).toBe(false);
});

test("a genuine DOMException with a replaced prototype is still a record where it is a native error", () => {
	for (const prototype of [{}, null]) {
		const exception = Object.setPrototypeOf(new DOMException("x", "AbortError"), prototype);
		flagged.add(exception);
		expect(exception instanceof DOMException).toBe(false);
		expect(mocked.isNativeError(exception)).toBe(true);
		expect(isRecord(exception)).toBe(true);
	}
});
