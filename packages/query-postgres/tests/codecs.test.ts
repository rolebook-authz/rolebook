import { expect, test } from "bun:test";
import { keyValue, validKey } from "../src/codecs.js";
import { captureContext } from "../src/descriptor.js";

test("codecs: signed decimal limits, no normalization or coercion", () => {
	// @ts-expect-error unknown runtime codecs never fall back to text
	expect(validKey("numeric", "1")).toBe(false);
	for (const codec of ["int4", "int8"] as const) {
		const edge = codec === "int4" ? 2n ** 31n : 2n ** 63n;
		for (const n of ["0", "-1", String(-edge), String(edge - 1n)])
			expect(validKey(codec, n)).toBe(true);
		for (const n of [
			String(edge),
			String(-edge - 1n),
			"-0",
			"+1",
			"01",
			" 1",
			"1.0",
			1,
			1n,
			"1e2",
			"-01",
		])
			expect(validKey(codec, n)).toBe(false);
	}
	for (const v of ["", null, "\0", "\ud800", "😀".repeat(65)])
		expect(validKey("text", v)).toBe(false);
	for (const v of ["😀".repeat(64), "e\u0301", "é"])
		expect(keyValue("text", v, "RESOURCE_INVALID")).toBe(v);
});
test("codecs: UUID request keys are canonical, Core actor ids are opaque", () => {
	const uuid = "aaaaaaaa-1234-0000-0000-000000000000";
	const context = {
		tenant: uuid,
		actor: { type: "Person.v1", id: uuid.toUpperCase() },
		session: "session",
	};
	expect(captureContext(context, "uuid").actor.id).toBe(uuid.toUpperCase());
	for (const tenant of [
		uuid.toUpperCase(),
		`A${uuid.slice(1)}`,
		uuid.replaceAll("-", ""),
		`{${uuid}}`,
	]) {
		expect(() => captureContext({ ...context, tenant }, "uuid")).toThrow("REQUEST_INVALID");
		expect(() => keyValue("uuid", tenant, "AUTHORITY_INVALID")).toThrow("AUTHORITY_INVALID");
	}
	for (const bad of [
		{ session: "" },
		{ actor: { type: "*", id: "a" } },
		{ actor: { ...context.actor, id: "" } },
		{ extra: true },
	])
		expect(() => captureContext({ ...context, ...bad }, "uuid")).toThrow("REQUEST_INVALID");
});
