import { describe, expect, test } from "bun:test";
import {
	type DiagnosticCode,
	defineFactSchema,
	type FactDeclaration,
	validateFacts,
} from "../src/authoring";
import { trustedResource } from "../src/index";

const define = (facts: Record<string, FactDeclaration>) =>
	defineFactSchema({ format: "rolebook-fact-schema", version: 1, id: "facts", facts });

const subject = { type: "user", id: "user_1" };
const resource = { ref: { type: "document", id: "doc_1" }, ancestors: [], attributes: {} };

function findings(schema: ReturnType<typeof define>, facts: unknown): unknown[] {
	return validateFacts(schema, facts as never).diagnostics.map(
		(entry): [DiagnosticCode, string] => [entry.code, entry.pointer],
	);
}

function expectInvalidFacts(schema: ReturnType<typeof define>, facts: unknown): void {
	expect(validateFacts(schema, facts as never)).toEqual({
		ok: false,
		diagnostics: [
			{
				severity: "error",
				code: "INVALID_FACTS",
				pointer: "",
				message: "The facts are structurally invalid.",
			},
		],
		truncated: false,
	});
}

function expectDeepFrozen(value: unknown, seen = new Set<unknown>()): void {
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	expect(Object.isFrozen(value)).toBe(true);
	for (const key of Reflect.ownKeys(value))
		expectDeepFrozen((value as Record<PropertyKey, unknown>)[key], seen);
}

describe("declared types", () => {
	const schema = define({
		"subject.name": { types: ["string"] },
		"subject.age": { types: ["number"] },
		"subject.active": { types: ["boolean"] },
		"subject.none": { types: ["null"] },
		"subject.profile": { types: ["object"] },
		"subject.data": { types: ["json"] },
		"subject.tags": { types: [{ array: "string" }] },
		"subject.scores": { types: [{ array: "number" }] },
		"subject.flags": { types: [{ array: "boolean" }] },
		"subject.blanks": { types: [{ array: "null" }] },
		"subject.items": { types: [{ array: "json" }] },
		"subject.mixed": { types: ["string", { array: "string" }, "null"] },
	});

	test("matching values pass and every result is frozen", () => {
		const result = validateFacts(schema, {
			subject: {
				...subject,
				attributes: {
					name: "Ada",
					age: 36,
					active: false,
					none: null,
					profile: { nested: { deep: [1] } },
					data: [{ any: "thing" }, 1, null],
					tags: ["a", "b"],
					scores: [1, 2.5],
					flags: [true],
					blanks: [null],
					items: [{}, [], "x", 0, null, false],
					mixed: ["x"],
					undeclared: { kept: true },
				},
			},
			resource,
		});
		expect(result).toEqual({ ok: true, diagnostics: [], truncated: false });
		expectDeepFrozen(result);
		for (const value of [[], null, "only"])
			expect(
				validateFacts(schema, { subject: { ...subject, attributes: { mixed: value } }, resource })
					.ok,
			).toBe(true);
		for (const data of ["s", 1, true, null, {}, []])
			expect(
				validateFacts(schema, { subject: { ...subject, attributes: { data } }, resource }).ok,
			).toBe(true);
	});

	test("mismatched values report FACT_TYPE_MISMATCH at the logical pointer, in sorted order", () => {
		expect(
			findings(schema, {
				subject: {
					...subject,
					attributes: {
						tags: ["a", 1],
						name: 1,
						age: "36",
						active: "true",
						none: 0,
						profile: [],
						scores: [Number.MAX_VALUE, "1"],
						flags: [null],
						blanks: [false],
						mixed: [1],
					},
				},
				resource,
			}),
		).toEqual([
			["FACT_TYPE_MISMATCH", "/subject/active"],
			["FACT_TYPE_MISMATCH", "/subject/age"],
			["FACT_TYPE_MISMATCH", "/subject/blanks"],
			["FACT_TYPE_MISMATCH", "/subject/flags"],
			["FACT_TYPE_MISMATCH", "/subject/mixed"],
			["FACT_TYPE_MISMATCH", "/subject/name"],
			["FACT_TYPE_MISMATCH", "/subject/none"],
			["FACT_TYPE_MISMATCH", "/subject/profile"],
			["FACT_TYPE_MISMATCH", "/subject/scores"],
			["FACT_TYPE_MISMATCH", "/subject/tags"],
		]);
		for (const profile of [null, "x", 1, ["x"]])
			expect(
				findings(schema, { subject: { ...subject, attributes: { profile } }, resource }),
			).toEqual([["FACT_TYPE_MISMATCH", "/subject/profile"]]);
		expect(
			findings(schema, { subject: { ...subject, attributes: { tags: "a" } }, resource }),
		).toEqual([["FACT_TYPE_MISMATCH", "/subject/tags"]]);
	});
});

describe("presence", () => {
	const schema = define({
		"context.region": { types: ["string"], required: true },
		"context.optional": { types: ["string"] },
		"resource.owner": { types: ["string", "null"], required: true },
		"subject.email": { types: ["string"], required: true },
	});

	test("required means present, not non-null; optional absence passes", () => {
		expect(
			validateFacts(schema, {
				subject: { ...subject, attributes: { email: "a@example.com" } },
				resource: { ...resource, attributes: { owner: null } },
				context: { region: "eu" },
			}).ok,
		).toBe(true);
		expect(
			findings(schema, {
				subject: { ...subject, attributes: { email: null } },
				resource,
				context: {},
			}),
		).toEqual([
			["MISSING_REQUIRED_FACT", "/context/region"],
			["MISSING_REQUIRED_FACT", "/resource/owner"],
			["FACT_TYPE_MISMATCH", "/subject/email"],
		]);
	});

	test("omitted and explicitly undefined context follow Core omission", () => {
		for (const facts of [
			{ subject, resource },
			{ subject, resource, context: undefined },
		])
			expect(findings(schema, facts)).toEqual([
				["MISSING_REQUIRED_FACT", "/context/region"],
				["MISSING_REQUIRED_FACT", "/resource/owner"],
				["MISSING_REQUIRED_FACT", "/subject/email"],
			]);
	});

	test("accepts a trustedResource() snapshot", () => {
		expect(
			validateFacts(schema, {
				subject: { ...subject, attributes: { email: "x" } },
				resource: trustedResource({ type: "document", id: "d" }, [], { owner: "u" }),
				context: { region: "eu" },
			}).ok,
		).toBe(true);
	});
});

describe("nested facts and traversal", () => {
	const schema = define({
		"resource.meta": { types: ["object", "null"] },
		"resource.meta.owner": { types: ["string"], required: true },
		"resource.meta.note": { types: ["string"] },
		"resource.list": { types: ["json"] },
		"resource.list.first": { types: ["string"], required: true },
		"context.a.b.c": { types: ["number"], required: true },
		"context.a.b.d": { types: ["number"] },
	});
	const check = (attributes: Record<string, unknown>, context?: Record<string, unknown>) =>
		findings(schema, {
			subject,
			resource: { ...resource, attributes },
			...(context === undefined ? {} : { context }),
		});

	test("missing, null, primitive and array intermediates are untraversable", () => {
		const expected = [
			["MISSING_REQUIRED_FACT", "/context/a/b/c"],
			["MISSING_REQUIRED_FACT", "/resource/list/first"],
			["MISSING_REQUIRED_FACT", "/resource/meta/owner"],
		];
		expect(check({})).toEqual(expected);
		expect(check({ meta: null, list: null }, { a: null })).toEqual(expected);
		expect(check({ meta: null, list: "first" }, { a: { b: 1 } })).toEqual(expected);
		expect(check({ meta: null, list: [{ first: "x" }] }, { a: [{ b: { c: 1 } }] })).toEqual(
			expected,
		);
		expect(check({ meta: null, list: { first: ["x"] } }, { a: { b: { c: 1 } } })).toEqual([
			["FACT_TYPE_MISMATCH", "/resource/list/first"],
			["MISSING_REQUIRED_FACT", "/resource/meta/owner"],
		]);
	});

	test("a property an array, a string or a prototype has is still not a fact", () => {
		// Core traverses own properties of plain objects only. An array owns `length` and a string
		// has one, and every object inherits `toString`, so each of these would be found by a
		// traversal that only asked whether the property exists.
		const declare = (required: boolean) =>
			define({
				"resource.tags": { types: ["json"] },
				"resource.tags.length": { types: ["json"], required },
				"resource.title": { types: ["json"] },
				"resource.title.length": { types: ["json"], required },
				"resource.nested": { types: ["json"] },
				"resource.nested.toString": { types: ["json"], required },
			});
		const facts = {
			subject,
			resource: { ...resource, attributes: { tags: ["a", "b"], title: "text", nested: {} } },
		};
		expect(findings(declare(true), facts)).toEqual([
			["MISSING_REQUIRED_FACT", "/resource/nested/toString"],
			["MISSING_REQUIRED_FACT", "/resource/tags/length"],
			["MISSING_REQUIRED_FACT", "/resource/title/length"],
		]);
		expect(findings(declare(false), facts)).toEqual([]);
	});

	test("a separately declared ancestor validates independently", () => {
		expect(check({ meta: [], list: {} }, { a: { b: { c: 1, d: 2 } } })).toEqual([
			["MISSING_REQUIRED_FACT", "/resource/list/first"],
			["FACT_TYPE_MISMATCH", "/resource/meta"],
			["MISSING_REQUIRED_FACT", "/resource/meta/owner"],
		]);
		expect(
			check(
				{ meta: { owner: "u", note: "n", extra: 1 }, list: { first: "x" } },
				{ a: { b: { c: 2 } } },
			),
		).toEqual([]);
	});

	test("reserved identities come from the subject and resource ref; attribute shadows are ignored", () => {
		const reserved = define({ "subject.idx": { types: ["string"] } });
		expect(
			validateFacts(reserved, {
				subject: { ...subject, attributes: { type: 1, id: { nested: true } } },
				resource: { ...resource, attributes: { type: null, id: [1] } },
			}),
		).toEqual({ ok: true, diagnostics: [], truncated: false });
	});
});

describe("structural failures are one INVALID_FACTS at the empty pointer", () => {
	const schema = define({
		"subject.email": { types: ["string"], required: true },
		"resource.title": { types: ["string"], required: true },
	});

	test("malformed envelopes and identities never produce per-fact diagnostics", () => {
		const cases: unknown[] = [
			undefined,
			null,
			"facts",
			[],
			{},
			{ subject },
			{ resource },
			{ subject, resource, extra: true },
			{ subject, resource, context: null },
			{ subject, resource, context: "x" },
			{ subject, resource, context: [] },
			Object.assign(Object.create({ inherited: true }), { subject, resource }),
			{ subject: { id: "u" }, resource },
			{ subject: { type: "user" }, resource },
			{ subject: { type: "user", id: "" }, resource },
			{ subject: { type: "user", id: "u".repeat(129) }, resource },
			{ subject: { type: "1user", id: "u" }, resource },
			{ subject: { type: "user", id: 1 }, resource },
			{ subject: { ...subject, attributes: [] }, resource },
			{ subject: { ...subject, attributes: null }, resource },
			{ subject: { ...subject, attributes: undefined }, resource },
			{ subject: { ...subject, extra: 1 }, resource },
			{ subject, resource: { ref: { type: "document" }, ancestors: [], attributes: {} } },
			{ subject, resource: { ref: { type: "document", id: "d" }, attributes: {} } },
			{ subject, resource: { ref: { type: "document", id: "d" }, ancestors: [] } },
			{ subject, resource: { ...resource, ancestors: [{ type: "x" }] } },
			{
				subject,
				resource: {
					...resource,
					ancestors: Array.from({ length: 17 }, (_, index) => ({ type: "f", id: `${index}` })),
				},
			},
			{ subject, resource: { ...resource, extra: 1 } },
			{ subject, resource: { ...resource, ref: { type: "document", id: "d", extra: 1 } } },
		];
		for (const facts of cases) expectInvalidFacts(schema, facts);
	});

	test("unsupported or unbounded values fail even when undeclared", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const keys = (count: number) =>
			Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, 1]));
		let deep: unknown = 1;
		for (let level = 0; level < 17; level++) deep = { next: deep };
		const values: unknown[] = [
			undefined,
			{ nested: undefined },
			[undefined],
			() => 1,
			Symbol("x"),
			1n,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			new Date(0),
			new Map(),
			cyclic,
			"x".repeat(513),
			Array(129).fill(0),
			keys(65),
			deep,
			Array.from({ length: 8 }, () => Array.from({ length: 128 }, () => 0)),
			{ [Symbol("x")]: 1 },
			{ "unsafe key": 1 },
			{ __proto__: null, constructor: 1 },
		];
		for (const value of values) {
			expectInvalidFacts(schema, {
				subject: { ...subject, attributes: { undeclared: value } },
				resource,
			});
			expectInvalidFacts(schema, {
				subject,
				resource: { ...resource, attributes: { undeclared: value } },
			});
			expectInvalidFacts(schema, { subject, resource, context: { undeclared: value } });
		}
	});

	test("Core snapshot limits are per fact root", () => {
		const half = () => Array.from({ length: 4 }, () => Array.from({ length: 120 }, () => 0));
		// Each root holds about 490 nodes: within 1024 each, though over 1024 together.
		expect(
			findings(schema, {
				subject: { ...subject, attributes: { email: "e", a: half(), b: half() } },
				resource: { ...resource, attributes: { title: "t", a: half(), b: half() } },
				context: { a: half(), b: half() },
			}),
		).toEqual([]);
	});

	test("accessors are rejected without running, and proxy trap failures are caught", () => {
		let calls = 0;
		const attributes = {};
		Object.defineProperty(attributes, "email", {
			get() {
				calls++;
				return "e";
			},
			enumerable: true,
		});
		expectInvalidFacts(schema, { subject: { ...subject, attributes }, resource });
		const envelope = { resource };
		Object.defineProperty(envelope, "subject", {
			get() {
				calls++;
				return subject;
			},
			enumerable: true,
		});
		expectInvalidFacts(schema, envelope);
		expect(calls).toBe(0);
		const throwing = (target: object) =>
			new Proxy(target, {
				ownKeys() {
					throw new Error("private trap text");
				},
			});
		expectInvalidFacts(schema, throwing({ subject, resource }));
		expectInvalidFacts(schema, { subject: throwing(subject), resource });
		expectInvalidFacts(schema, { subject, resource: throwing(resource) });
		expectInvalidFacts(schema, { subject, resource, context: throwing({}) });
		const { proxy, revoke } = Proxy.revocable({ subject, resource }, {});
		revoke();
		expectInvalidFacts(schema, proxy);
	});

	test("inputs are captured once", () => {
		let reads = 0;
		const watched = new Proxy(
			{ subject: { ...subject, attributes: { email: "e" } }, resource },
			{
				ownKeys(target) {
					reads++;
					return Reflect.ownKeys(target);
				},
			},
		);
		expect(findings(schema, watched)).toEqual([["MISSING_REQUIRED_FACT", "/resource/title"]]);
		expect(reads).toBe(1);
	});
});

describe("bounds and truncation", () => {
	test("records 128 diagnostics, marks truncation only when one was omitted", () => {
		const schemaOf = (count: number) =>
			define(
				Object.fromEntries(
					Array.from({ length: count }, (_, index) => [
						`context.f${String(index).padStart(3, "0")}`,
						{ types: ["string"], required: true },
					]),
				),
			);
		const exact = validateFacts(schemaOf(128), { subject, resource });
		expect(exact.diagnostics).toHaveLength(128);
		expect(exact.truncated).toBe(false);
		expect(exact.ok).toBe(false);
		const over = validateFacts(schemaOf(256), { subject, resource });
		expect(over.diagnostics).toHaveLength(128);
		expect(over.truncated).toBe(true);
		expect(over.ok).toBe(false);
		expect(over.diagnostics[127]?.pointer).toBe("/context/f127");
		expect(JSON.stringify(over).length).toBeLessThan(1024 * 1024);
	});

	test("diagnostics never contain the fact values", () => {
		const schema = define({ "subject.email": { types: ["number"] } });
		const text = JSON.stringify(
			validateFacts(schema, {
				subject: { ...subject, attributes: { email: "secret-value@example.com" } },
				resource,
			}),
		);
		expect(text).toContain("FACT_TYPE_MISMATCH");
		expect(text).not.toContain("secret-value");
	});
});
