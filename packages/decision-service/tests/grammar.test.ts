import { describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import { fieldPath, opaqueId, ownDataArray, ownDataRecord, safeName } from "../src/grammar.js";
import { acceptableMediaType, declaredLength, matchRoute } from "../src/http.js";
import { COMPILED_POLICY, ORG1, P1_REF, WS1 } from "./helpers.js";

// The service restates Core's public ref, name and field grammar because Core does not export its
// validators. These tests pin the restatement to Core's observable behaviour.

const authorizer = createAuthorizer(COMPILED_POLICY);
const resource = { ref: { ...P1_REF }, ancestors: [WS1, ORG1], attributes: {} };

function coreAcceptsSubject(type: string, id: string): boolean {
	const decision = authorizer.bind({ subject: { type, id }, assignments: [] }).check({
		permission: "project:read",
		resource,
	});
	return decision.code !== "INVALID_SUBJECT" && decision.code !== "INVALID_REQUEST";
}

function coreAcceptsField(field: string): boolean {
	const decision = authorizer.bind({ subject: { type: "user", id: "a" }, assignments: [] }).check({
		permission: "project:update",
		resource,
		field,
	});
	return decision.code !== "INVALID_REQUEST";
}

describe("restated Core grammar", () => {
	test("safe names agree with Core's subject type validation", () => {
		for (const type of [
			"user",
			"User9",
			"a.b-c_d",
			"x".repeat(128),
			"x".repeat(129),
			"",
			"9user",
			"_user",
			"us er",
			"prototype",
			"constructor",
			"__proto__",
			"café",
		])
			expect([type, safeName(type)]).toEqual([type, coreAcceptsSubject(type, "id")]);
	});

	test("opaque ids agree with Core's subject id validation", () => {
		for (const id of ["a", "x".repeat(128), "x".repeat(129), "", "with space", "\u{1f600}", "42"])
			expect([id, opaqueId(id)]).toEqual([id, coreAcceptsSubject("user", id)]);
	});

	test("field paths agree with Core's field validation", () => {
		for (const field of [
			"title",
			"metadata.visibility",
			"a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p",
			"a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q",
			"",
			"a..b",
			".a",
			"a.*",
			"a.constructor",
			"9a",
		])
			expect([field, fieldPath(field)]).toEqual([field, coreAcceptsField(field)]);
		expect(fieldPath(1)).toBe(false);
		expect(fieldPath(`${"a".repeat(100)}.`.repeat(6))).toBe(false);
	});
});

describe("own data readers", () => {
	test("an inherited Object.prototype.value never makes an accessor look like data", () => {
		const record = Object.defineProperty({}, "kind", { get: () => "not_found", enumerable: true });
		const list = Object.defineProperty([], "0", { get: () => 1, enumerable: true });
		Object.defineProperty(Object.prototype, "value", {
			value: "forged",
			configurable: true,
			writable: true,
			enumerable: false,
		});
		try {
			expect(ownDataRecord(record)).toBeUndefined();
			expect(ownDataArray(list)).toBeUndefined();
		} finally {
			Reflect.deleteProperty(Object.prototype, "value");
		}
		expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
	});

	test("closed arrays: indices and length only", () => {
		expect(ownDataArray([1, 2])).toEqual([1, 2]);
		expect(ownDataArray([])).toEqual([]);
		expect(ownDataArray(Object.assign([1], { extra: 2 }))).toBeUndefined();
		expect(ownDataArray(Object.assign([1], { [Symbol("s")]: 2 }))).toBeUndefined();
		const holed = [1, 2, 3];
		Reflect.deleteProperty(holed, "1");
		expect(ownDataArray(holed)).toBeUndefined();
		// A hole balanced by an extra key keeps the key count but still fails.
		expect(ownDataArray(Object.assign(holed, { extra: 2 }))).toBeUndefined();
	});
});

describe("HTTP helpers", () => {
	test("routes: fragments are unknown, exact routes match", () => {
		expect(matchRoute("http://h/v1/scopes/a/decisions:check#x", "POST")).toEqual({
			kind: "not_found",
		});
		expect(matchRoute("http://h/v1/scopes/a/decisions:checkBatch", "POST")).toEqual({
			kind: "match",
			scopeId: "a",
			operation: "check_batch",
		});
		expect(matchRoute("http://h/v1/scopes/a/decisions:check", "GET")).toEqual({
			kind: "method_not_allowed",
		});
	});

	test("media type and declared length parsing", () => {
		expect(acceptableMediaType(null)).toBe(false);
		expect(
			acceptableMediaType("application/vnd.rolebook.decision-service.v1+json; foo=utf-8"),
		).toBe(false);
		expect(declaredLength(null, 10)).toEqual({ kind: "absent" });
		expect(declaredLength("0", 10)).toEqual({ kind: "length", value: 0 });
		expect(declaredLength("0000", 10)).toEqual({ kind: "length", value: 0 });
		expect(declaredLength("10", 10)).toEqual({ kind: "length", value: 10 });
		expect(declaredLength("11", 10)).toEqual({ kind: "too_large" });
		expect(declaredLength("1".repeat(16), 10)).toEqual({ kind: "too_large" });
		expect(declaredLength(" 1", 10)).toEqual({ kind: "invalid" });
		expect(declaredLength("", 10)).toEqual({ kind: "invalid" });
	});
});
