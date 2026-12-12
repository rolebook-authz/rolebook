import { expect, test } from "bun:test";

// Run only by tests/fifth-review.test.ts, in its own `bun test` process: it removes the global
// DOMException before the capture module loads, as on a runtime that has none.

Reflect.deleteProperty(globalThis, "DOMException");
const { isRecord } = await import("../../src/capture.js");

test("without a global DOMException, native errors are still not records", () => {
	expect(typeof (globalThis as { DOMException?: unknown }).DOMException).toBe("undefined");
	expect(isRecord(new Error("z"))).toBe(false);
	expect(isRecord({})).toBe(true);
});
