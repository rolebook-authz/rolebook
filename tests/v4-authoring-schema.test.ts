import { describe, expect, test } from "bun:test";
import {
	analyzePolicy,
	compilePolicy,
	defineFactSchema,
	type Diagnostic,
	type FactSchema,
	FactSchemaError,
	type FactType,
	validateFacts,
} from "../src/authoring";
import { canonicalValueJson } from "../src/index";
import { SCHEMA_LIMITS, utf8Length } from "../src/internal/authoring-schema";

const HEADER = { format: "rolebook-fact-schema", version: 1, id: "app" } as const;
const schemaOf = (facts: unknown) => ({ ...HEADER, facts });

function schemaError(input: unknown): FactSchemaError {
	try {
		defineFactSchema(input);
	} catch (error) {
		expect(error).toBeInstanceOf(FactSchemaError);
		return error as FactSchemaError;
	}
	throw new Error("expected defineFactSchema to throw");
}

/** The pointers of the diagnostics `defineFactSchema` reports for `input`. */
function schemaPointers(input: unknown): string[] {
	const error = schemaError(input);
	for (const entry of error.diagnostics) {
		expect(entry.code).toBe("INVALID_SCHEMA");
		expect(entry.severity).toBe("error");
	}
	return error.diagnostics.map((entry) => entry.pointer);
}

function expectStructural(input: unknown): void {
	const error = schemaError(input);
	expect(error.diagnostics).toEqual([
		{
			severity: "error",
			code: "INVALID_SCHEMA",
			pointer: "",
			message: error.diagnostics[0]?.message as string,
		},
	]);
	expect(error.truncated).toBe(false);
}

function expectDeepFrozen(value: unknown, seen = new Set<unknown>()): void {
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	expect(Object.isFrozen(value)).toBe(true);
	for (const key of Reflect.ownKeys(value))
		expectDeepFrozen((value as Record<PropertyKey, unknown>)[key], seen);
}

const policy = {
	resources: { document: { actions: ["read"] } },
	roles: {
		member: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
};
const facts = {
	subject: { type: "user", id: "u1" },
	resource: { ref: { type: "document", id: "d1" }, ancestors: [], attributes: {} },
};

function expectRejectedHandle(handle: unknown): void {
	const invalid: Diagnostic[] = [
		{
			severity: "error",
			code: "INVALID_SCHEMA",
			pointer: "",
			message: "The fact schema is invalid.",
		},
	];
	for (const result of [
		analyzePolicy(policy, handle as FactSchema),
		compilePolicy(policy, handle as FactSchema),
		validateFacts(handle as FactSchema, facts),
	]) {
		expect(result).toEqual({ ok: false, diagnostics: invalid, truncated: false });
		expectDeepFrozen(result);
	}
}

describe("defineFactSchema normalization", () => {
	test("copies, normalizes required, sorts paths and freezes the handle", () => {
		const input = {
			...HEADER,
			facts: {
				"subject.tags": { types: [{ array: "string" }, "null"] },
				"context.ip": { types: ["string"], required: true },
				"resource.owner": { types: ["object"], required: false },
				"resource.owner.id": { types: ["string", "number", "boolean", "null"] },
				"resource.data": { types: ["json"] },
			},
		};
		const schema = defineFactSchema(input);
		expect(schema).toEqual({
			format: "rolebook-fact-schema",
			version: 1,
			id: "app",
			facts: {
				"context.ip": { types: ["string"], required: true },
				"resource.data": { types: ["json"], required: false },
				"resource.owner": { types: ["object"], required: false },
				"resource.owner.id": { types: ["string", "number", "boolean", "null"], required: false },
				"subject.tags": { types: [{ array: "string" }, "null"], required: false },
			},
		});
		expect(Object.keys(schema.facts)).toEqual([
			"context.ip",
			"resource.data",
			"resource.owner",
			"resource.owner.id",
			"subject.tags",
		]);
		expectDeepFrozen(schema);
		// The handle is a copy: changing the input afterwards changes nothing.
		input.facts["context.ip"].types[0] = "number";
		(input.facts["subject.tags"].types[0] as { array: string }).array = "number";
		expect(schema.facts["context.ip"]?.types).toEqual(["string"]);
		expect(schema.facts["subject.tags"]?.types[0]).toEqual({ array: "string" });
	});

	test("the handle carries no brand property and round-trips through JSON", () => {
		const schema = defineFactSchema(schemaOf({ "subject.age": { types: ["number"] } }));
		expect(Reflect.ownKeys(schema)).toEqual(["format", "version", "id", "facts"]);
		expect(Object.getOwnPropertySymbols(schema)).toEqual([]);
		for (const key of Reflect.ownKeys(schema))
			expect(Object.getOwnPropertyDescriptor(schema, key)?.enumerable).toBe(true);
		expect(Reflect.ownKeys(schema.facts["subject.age"] as object)).toEqual(["types", "required"]);
		expect(Object.getPrototypeOf(schema)).toBe(Object.prototype);
		const parsed = JSON.parse(JSON.stringify(schema));
		expect(parsed).toEqual(schema);
		const redefined = defineFactSchema(parsed);
		expect(redefined).toEqual(schema);
		expect(redefined).not.toBe(schema);
		expect(defineFactSchema(schema)).toEqual(schema);
	});

	test("accepts every declared type form and an empty facts map", () => {
		expect(defineFactSchema(schemaOf({})).facts).toEqual({});
		for (const types of [
			["string"],
			["number"],
			["boolean"],
			["null"],
			["object"],
			["json"],
			[{ array: "string" }],
			[{ array: "number" }],
			[{ array: "boolean" }],
			[{ array: "null" }],
			[{ array: "json" }],
			[{ array: "json" }, "string", "number", "boolean", "null", "object"],
		] as FactType[][])
			expect(defineFactSchema(schemaOf({ "context.value": { types } })).facts).toEqual({
				"context.value": { types, required: false },
			});
	});

	test("accepts the schema id grammar and the declared path grammar at its limits", () => {
		for (const id of ["a", "A", "z9", "a-b_c", `a${"b".repeat(63)}`])
			expect(defineFactSchema({ ...HEADER, id, facts: {} }).id).toBe(id);
		const deep = `subject.${Array.from({ length: 16 }, (_, index) => `s${index}`).join(".")}`;
		const long = `context.${"a".repeat(128)}.${"b".repeat(128)}.${"c".repeat(128)}.${"d".repeat(117)}`;
		expect(long.length).toBe(512);
		const schema = defineFactSchema(
			schemaOf({ [deep]: { types: ["string"] }, [long]: { types: ["string"] } }),
		);
		expect(Object.keys(schema.facts)).toEqual([long, deep]);
	});
});

describe("schema handle identity", () => {
	const schema = defineFactSchema(schemaOf({ "subject.age": { types: ["number"] } }));

	test("forged, deserialized and wrapped handles return one INVALID_SCHEMA without throwing", () => {
		expectRejectedHandle({ ...schema });
		expectRejectedHandle(JSON.parse(JSON.stringify(schema)));
		expectRejectedHandle(structuredClone(schema));
		expectRejectedHandle(Object.create(schema));
		expectRejectedHandle(new Proxy(schema, {}));
		expectRejectedHandle(Object.freeze({ ...schema, facts: { ...schema.facts } }));
		for (const value of [undefined, null, "app", 1, [], () => schema]) expectRejectedHandle(value);
	});

	test("a forged handle is rejected before the policy or facts are read", () => {
		let reads = 0;
		const watched = new Proxy(
			{},
			{
				ownKeys() {
					reads++;
					return [];
				},
				getPrototypeOf() {
					reads++;
					return Object.prototype;
				},
			},
		);
		expect(analyzePolicy(watched, { ...schema }).diagnostics[0]?.code).toBe("INVALID_SCHEMA");
		expect(compilePolicy(watched, { ...schema }).ok).toBe(false);
		expect(validateFacts({ ...schema }, watched as never).diagnostics[0]?.code).toBe(
			"INVALID_SCHEMA",
		);
		expect(reads).toBe(0);
	});

	test("the genuine handle is accepted", () => {
		expect(analyzePolicy(policy, schema)).toEqual({ ok: true, diagnostics: [], truncated: false });
	});
});

describe("FactSchemaError", () => {
	test("has a fixed message, readonly code and frozen fields", () => {
		const error = schemaError(schemaOf({ "subject.secretPath": { types: ["nope"] } }));
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("FactSchemaError");
		expect(error.message).toBe("Invalid Rolebook fact schema");
		expect(error.code).toBe("INVALID_SCHEMA");
		expect(error.truncated).toBe(false);
		expect(Object.isFrozen(error.diagnostics)).toBe(true);
		expectDeepFrozen(error.diagnostics);
		expect(() => {
			(error as { code: string }).code = "OTHER";
		}).toThrow(TypeError);
		expect(() => {
			(error as { truncated: boolean }).truncated = true;
		}).toThrow(TypeError);
		expect(() => {
			(error as { diagnostics: readonly Diagnostic[] }).diagnostics = [];
		}).toThrow(TypeError);
		expect(error.code).toBe("INVALID_SCHEMA");
		expect(error.message).not.toContain("secretPath");
		expect(error.diagnostics[0]?.message).not.toContain("secretPath");
		expect(error.diagnostics[0]?.message.length).toBeLessThanOrEqual(160);
	});

	test("snapshots the diagnostics it is constructed with", () => {
		const list: Diagnostic[] = [];
		const error = new FactSchemaError(list, true);
		list.push({ severity: "error", code: "INVALID_SCHEMA", pointer: "", message: "x" });
		expect(error.diagnostics).toEqual([]);
		expect(error.truncated).toBe(true);
	});
});

describe("schema structural faults stop at one diagnostic at the empty pointer", () => {
	test("header and root shape", () => {
		for (const input of [
			undefined,
			null,
			"schema",
			1,
			true,
			[],
			new Map(),
			Object.assign(Object.create({ inherited: true }), schemaOf({})),
			{ format: "rolebook-fact-schema", version: 1, id: "app" },
			{ ...HEADER, facts: {}, extra: true },
			{ ...HEADER, format: "rolebook-fact-schema-v2", facts: {} },
			{ ...HEADER, version: 2, facts: {} },
			{ ...HEADER, version: "1", facts: {} },
			{ ...HEADER, version: 0, facts: {} },
			{ format: "rolebook-fact-schema", version: 1, facts: {} },
			{ ...HEADER, id: "", facts: {} },
			{ ...HEADER, id: "1app", facts: {} },
			{ ...HEADER, id: "_app", facts: {} },
			{ ...HEADER, id: "app.v1", facts: {} },
			{ ...HEADER, id: `a${"b".repeat(64)}`, facts: {} },
			{ ...HEADER, id: 5, facts: {} },
			{ ...HEADER, facts: [] },
			{ ...HEADER, facts: null },
			{ ...HEADER, facts: "subject.a" },
		])
			expectStructural(input);
	});

	test("values that are not bounded JSON", () => {
		const cyclic: Record<string, unknown> = { ...HEADER };
		cyclic.facts = { "subject.a": cyclic };
		const sparse = new Array(2);
		sparse[1] = "string";
		const extraProperty = Object.assign(["string"], { note: "x" });
		const symbolKey = { types: ["string"], [Symbol("brand")]: true };
		const hidden = { types: ["string"] };
		Object.defineProperty(hidden, "required", { value: true, enumerable: false });
		const hiddenIndex = ["string"];
		Object.defineProperty(hiddenIndex, 0, { value: "string", enumerable: false });
		for (const declaration of [
			undefined,
			{ types: ["string"], required: undefined },
			{ types: [undefined] },
			{ types: [() => "string"] },
			{ types: [Symbol("string")] },
			{ types: [1n] },
			{ types: [Number.NaN] },
			{ types: [Number.POSITIVE_INFINITY] },
			{ types: sparse },
			{ types: extraProperty },
			{ types: hiddenIndex },
			symbolKey,
			hidden,
			{ types: ["string"], at: new Date(0) },
			{ types: ["s".repeat(513)] },
		])
			expectStructural(schemaOf({ "subject.a": declaration }));
		expectStructural(cyclic);
		expectStructural(schemaOf({ [`subject.${"a".repeat(505)}`]: { types: ["string"] } }));
	});

	test("accessors are rejected without being executed", () => {
		let calls = 0;
		const declaration = { types: ["string"] };
		Object.defineProperty(declaration, "required", {
			get() {
				calls++;
				return true;
			},
			enumerable: true,
		});
		expectStructural(schemaOf({ "subject.a": declaration }));
		const root = { ...HEADER };
		Object.defineProperty(root, "facts", {
			get() {
				calls++;
				return {};
			},
			enumerable: true,
		});
		expectStructural(root);
		const types: unknown[] = [];
		Object.defineProperty(types, 0, {
			get() {
				calls++;
				return "string";
			},
			enumerable: true,
		});
		expectStructural(schemaOf({ "subject.a": { types } }));
		expect(calls).toBe(0);
	});

	test("proxy traps run but their exceptions become INVALID_SCHEMA, and get never runs", () => {
		let gets = 0;
		const trap = (name: keyof ProxyHandler<object>) => ({
			[name]() {
				throw new Error("trap failure with private text");
			},
			get(target: object, key: PropertyKey) {
				gets++;
				return Reflect.get(target, key);
			},
		});
		for (const name of ["ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"] as const) {
			expectStructural(new Proxy(schemaOf({}), trap(name)));
			expectStructural(schemaOf(new Proxy({ "subject.a": { types: ["string"] } }, trap(name))));
			// Arrays are read through their own descriptors only, as Core reads them.
			if (name !== "getPrototypeOf")
				expectStructural(schemaOf({ "subject.a": { types: new Proxy(["string"], trap(name)) } }));
		}
		const { proxy, revoke } = Proxy.revocable(schemaOf({}), {});
		revoke();
		expectStructural(proxy);
		const revocable = Proxy.revocable(["string"], {});
		revocable.revoke();
		expectStructural(schemaOf({ "subject.a": { types: revocable.proxy } }));
		// A transparent proxy over valid data is accepted through descriptors alone.
		const passthrough = new Proxy(schemaOf({ "subject.a": { types: ["string"] } }), {
			get(target, key) {
				gets++;
				return Reflect.get(target, key);
			},
		});
		expect(defineFactSchema(passthrough).facts).toEqual({
			"subject.a": { types: ["string"], required: false },
		});
		expect(gets).toBe(0);
	});

	test("key, array, string, depth, node and size bounds", () => {
		const keys = (count: number, prefix = "k") =>
			Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, 1]));
		const factsOf = (count: number) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, index) => [`context.f${index}`, { types: ["string"] }]),
			);
		// `facts` may hold 256 keys; nothing else may hold more than 64.
		expect(Object.keys(defineFactSchema(schemaOf(factsOf(256))).facts)).toHaveLength(256);
		expectStructural(schemaOf(factsOf(257)));
		expectStructural({ ...schemaOf({}), ...keys(61) });
		expect(
			schemaError(schemaOf({ "subject.a": { types: ["string"], ...keys(63) } })).diagnostics[0]
				?.pointer,
		).toBe("/facts/subject.a");
		expectStructural(schemaOf({ "subject.a": { types: ["string"], ...keys(64) } }));
		expectStructural(schemaOf({ "subject.a": { types: [{ array: "string", ...keys(64, "x") }] } }));
		// A nested object named `facts` does not get the larger key bound.
		expectStructural(schemaOf({ "subject.a": { types: ["string"], facts: keys(65) } }));
		expectStructural(schemaOf({ "subject.a": { types: Array(129).fill("string") } }));
		// Depth: 32 nested containers fit; 33 do not.
		const nest = (levels: number): unknown => {
			let value: unknown = "string";
			for (let level = 0; level < levels; level++) value = [value];
			return value;
		};
		// root (1) -> facts (2) -> declaration (3) -> types (4): 29 nested arrays reach depth 32.
		expect(
			schemaError(schemaOf({ "subject.a": { types: nest(29) } })).diagnostics[0]?.pointer,
		).toBe("/facts/subject.a");
		expectStructural(schemaOf({ "subject.a": { types: nest(30) } }));
	});

	test("the node bound is exact", () => {
		// root, 3 header values, facts, declaration, types, "string" and `pad` itself are 9 nodes.
		const nodes = (total: number) => {
			const arrays: unknown[] = [];
			let remaining = total - 9;
			while (remaining > 0) {
				const size = Math.min(128, remaining - 1);
				arrays.push(Array.from({ length: size }, () => 0));
				remaining -= size + 1;
			}
			return schemaOf({ "subject.a": { types: ["string"], pad: arrays } });
		};
		// The unknown `pad` key makes the declaration malformed, which only a complete snapshot reports.
		expect(schemaError(nodes(4096)).diagnostics[0]?.pointer).toBe("/facts/subject.a");
		expectStructural(nodes(4097));
		// An explicit `required: false` beside malformed content is never omitted.
		const padded = nodes(4096) as { facts: Record<string, Record<string, unknown>> };
		(padded.facts["subject.a"] as Record<string, unknown>).required = false;
		expectStructural(padded);
	});

	test("the 64 KiB canonical UTF-8 size bound is exact", () => {
		const pathOf = (index: number, length: number) => {
			let path = `context.p${index}`;
			while (path.length < length) {
				let room = length - path.length - 1;
				if (room > 127) room = Math.min(127, room - 2);
				path += `.${"a".repeat(room)}`;
			}
			return path;
		};
		const sized = (size: number) => {
			const base = canonicalValueJson(schemaOf({})).length;
			const entry =
				canonicalValueJson(schemaOf({ "context.a": { types: ["json"] } })).length -
				base -
				"context.a".length;
			const count = 140;
			const characters = size - base - count * entry - (count - 1);
			const facts: Record<string, unknown> = {};
			for (let index = 0; index < count; index++)
				facts[
					pathOf(index, Math.floor(characters / count) + (index < characters % count ? 1 : 0))
				] = { types: ["json"] };
			return schemaOf(facts);
		};
		const exact = sized(SCHEMA_LIMITS.bytes);
		expect(canonicalValueJson(exact).length).toBe(65_536);
		const handle = defineFactSchema(exact);
		expect(Object.keys(handle.facts)).toHaveLength(140);
		// The handle spells out every `required: false` default, yet is accepted back as it is
		// and after a JSON round trip: the byte bound applies to the compact form.
		expect(utf8Length(canonicalValueJson(handle))).toBe(67_916);
		expect(defineFactSchema(handle)).toStrictEqual(handle);
		expect(defineFactSchema(JSON.parse(JSON.stringify(handle)))).toStrictEqual(handle);
		const explicit = sized(SCHEMA_LIMITS.bytes) as { facts: Record<string, object> };
		const first = Object.keys(explicit.facts)[0] as string;
		explicit.facts[first] = { types: ["json"], required: false };
		expect(utf8Length(canonicalValueJson(explicit))).toBe(65_553);
		expect(defineFactSchema(explicit)).toStrictEqual(handle);
		const over = sized(SCHEMA_LIMITS.bytes + 1);
		expect(canonicalValueJson(over).length).toBe(65_537);
		expectStructural(over);
	});

	test("utf8Length counts UTF-8 bytes of well-formed JSON text", () => {
		for (const text of ["", "ascii", "é", "€", "😀", "a😀é€", JSON.stringify("\ud800")])
			expect(utf8Length(text)).toBe(Buffer.byteLength(text, "utf8"));
		// Non-ASCII input is still measured before it is rejected.
		expectStructural({ ...HEADER, id: "é😀€", facts: {} });
	});
});

describe("declaration diagnostics", () => {
	test("each malformed declaration is one diagnostic at its escaped path", () => {
		const malformed = [
			"string",
			null,
			[],
			["string"],
			{},
			{ required: true },
			{ types: [] },
			{ types: "string" },
			{ types: ["string"], required: "yes" },
			{ types: ["string"], required: 1 },
			{ types: ["string"], optional: true },
			{ types: ["string"], default: "x" },
			{ types: ["enum"] },
			{ types: ["String"] },
			{ types: ["array"] },
			{ types: ["undefined"] },
			{ types: [1] },
			{ types: [null] },
			{ types: [["string"]] },
			{ types: ["string", "string"] },
			{ types: [{ array: "string" }, { array: "string" }] },
			{ types: [{ array: "string" }, { array: "number" }] },
			{ types: ["json", "string"] },
			{ types: ["string", "json"] },
			{ types: [{ array: "object" }] },
			{ types: [{ array: { array: "string" } }] },
			{ types: [{ array: "string", required: true }] },
			{ types: [{}] },
			{ types: [{ items: "string" }] },
			{ types: ["string", "number", "boolean", "null", "object", { array: "json" }, "json"] },
			{ types: ["string", "number", "boolean", "null", "object", { array: "json" }, "number"] },
		];
		for (const declaration of malformed)
			expect(schemaPointers(schemaOf({ "subject.a": declaration }))).toEqual(["/facts/subject.a"]);
	});

	test("unsupported paths are rejected", () => {
		for (const path of [
			"subject",
			"resource",
			"context",
			"tenant.id",
			"Subject.a",
			"subject.",
			"subject..a",
			".subject.a",
			"subject.a.",
			"subject.0",
			"subject.items.0",
			"subject.*",
			"subject.a.**",
			"subject.__proto__",
			"subject.constructor",
			"context.prototype",
			"subject.a b",
			"subject.a-b.",
			"subject.1a",
			`subject.${"a".repeat(129)}`,
			`subject.${Array.from({ length: 17 }, (_, index) => `s${index}`).join(".")}`,
		])
			expect(schemaPointers(schemaOf({ [path]: { types: ["string"] } }))).toEqual([
				`/facts/${path}`,
			]);
	});

	test("pointers escape ~ and / per RFC 6901", () => {
		expect(
			schemaPointers(
				schemaOf({ "subject.a/b": { types: ["string"] }, "subject.~c": { types: ["string"] } }),
			),
		).toEqual(["/facts/subject.a~1b", "/facts/subject.~0c"]);
	});

	test("reserved identities cannot be redeclared, even with matching types", () => {
		for (const path of ["subject.type", "subject.id", "resource.type", "resource.id"])
			expect(schemaPointers(schemaOf({ [path]: { types: ["string"], required: true } }))).toEqual([
				`/facts/${path}`,
			]);
		// Context has no reserved identity.
		expect(
			Object.keys(defineFactSchema(schemaOf({ "context.id": { types: ["string"] } })).facts),
		).toEqual(["context.id"]);
	});

	test("prefix conflicts are attributed to the descendant, in sorted order", () => {
		expect(
			schemaPointers(
				schemaOf({
					"subject.profile": { types: ["string", "null"] },
					"subject.profile.name": { types: ["string"] },
					"subject.list": { types: [{ array: "json" }] },
					"subject.list.first": { types: ["string"] },
					"subject.id.child": { types: ["string"] },
					"resource.type.child": { types: ["string"] },
					"subject.ok": { types: ["object", "null"] },
					"subject.ok.name": { types: ["string"] },
					"subject.any": { types: ["json"] },
					"subject.any.deep.er": { types: ["string"] },
				}),
			),
		).toEqual([
			"/facts/resource.type.child",
			"/facts/subject.id.child",
			"/facts/subject.list.first",
			"/facts/subject.profile.name",
		]);
	});

	test("conflicts with any ancestor, not only the parent, and with grandparents through gaps", () => {
		expect(
			schemaPointers(
				schemaOf({
					"context.a": { types: ["number"] },
					"context.a.b.c": { types: ["string"] },
					"context.x": { types: ["object"] },
					"context.x.y": { types: ["boolean"] },
					"context.x.y.z": { types: ["string"] },
				}),
			),
		).toEqual(["/facts/context.a.b.c", "/facts/context.x.y.z"]);
	});

	test("a malformed ancestor does not constrain its descendants", () => {
		expect(
			schemaPointers(
				schemaOf({
					"subject.profile": { types: ["string", "string"] },
					"subject.profile.name": { types: ["string"] },
					"subject.bad": { types: ["nope"] },
					"subject.bad.child": { types: ["nope"] },
				}),
			),
		).toEqual(["/facts/subject.bad", "/facts/subject.bad.child", "/facts/subject.profile"]);
	});

	test("declaration errors are listed in UTF-16 code-unit order", () => {
		expect(
			schemaPointers(
				schemaOf({
					"subject.b": { types: [] },
					"subject.B": { types: [] },
					"context.z": { types: [] },
					"subject.a": { types: [] },
					"resource.Z": { types: [] },
				}),
			),
		).toEqual([
			"/facts/context.z",
			"/facts/resource.Z",
			"/facts/subject.B",
			"/facts/subject.a",
			"/facts/subject.b",
		]);
	});

	test("records at most 128 diagnostics and marks truncation only when one was omitted", () => {
		const invalid = (count: number) =>
			schemaOf(
				Object.fromEntries(
					Array.from({ length: count }, (_, index) => [
						`context.f${String(index).padStart(3, "0")}`,
						{ types: [] },
					]),
				),
			);
		const exact = schemaError(invalid(128));
		expect(exact.diagnostics).toHaveLength(128);
		expect(exact.truncated).toBe(false);
		const over = schemaError(invalid(129));
		expect(over.diagnostics).toHaveLength(128);
		expect(over.truncated).toBe(true);
		expect(over.diagnostics[127]?.pointer).toBe("/facts/context.f127");
		const all = schemaError(invalid(256));
		expect(all.diagnostics).toHaveLength(128);
		expect(all.truncated).toBe(true);
	});
});
