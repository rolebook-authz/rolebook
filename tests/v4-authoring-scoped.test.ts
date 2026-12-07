import { describe, expect, test } from "bun:test";
import {
	analyzePolicy,
	compilePolicy,
	defineFactSchema,
	type FactSchema,
	FactSchemaError,
	validateFacts,
} from "../src/authoring";
import { canonicalValueJson } from "../src/index";
import {
	isValidIsoDate,
	RAW_MAX_BYTES,
	RAW_MAX_NODES,
	resolveEffectiveFacts,
	SCHEMA_LIMITS,
	utf8Length,
} from "../src/internal/authoring-schema";

const HEADER = { format: "rolebook-fact-schema", version: 1, id: "app" } as const;
const schemaOf = (facts: unknown, resources?: unknown) =>
	resources === undefined ? { ...HEADER, facts } : { ...HEADER, facts, resources };

function schemaError(input: unknown): FactSchemaError {
	try {
		defineFactSchema(input);
	} catch (error) {
		expect(error).toBeInstanceOf(FactSchemaError);
		return error as FactSchemaError;
	}
	throw new Error("expected defineFactSchema to throw");
}

const pointers = (input: unknown) => schemaError(input).diagnostics.map((entry) => entry.pointer);
const expectStructural = (input: unknown) => expect(pointers(input)).toEqual([""]);

/** A handle is accepted back directly and after a JSON round trip, yielding an equal handle. */
function expectRoundTrip(schema: FactSchema): void {
	expect(defineFactSchema(schema)).toStrictEqual(schema);
	const parsed = JSON.parse(JSON.stringify(schema));
	expect(parsed).toEqual(schema);
	expect(defineFactSchema(parsed)).toStrictEqual(schema);
}

function countNodes(value: unknown): number {
	if (value === null || typeof value !== "object") return 1;
	return 1 + Object.values(value).reduce<number>((sum, child) => sum + countNodes(child), 0);
}

const bytesOf = (value: unknown) => utf8Length(canonicalValueJson(value));

const codes = (result: { diagnostics: readonly { code: string; pointer: string }[] }) =>
	result.diagnostics.map(({ code, pointer }) => `${code} ${pointer}`);

describe("integer and iso-date refinements", () => {
	test("isValidIsoDate is strict Gregorian YYYY-MM-DD with year 0001..9999", () => {
		for (const valid of [
			"0001-01-01",
			"0004-02-29",
			"0099-12-31",
			"0400-02-29",
			"1999-12-31",
			"2000-02-29",
			"2024-02-29",
			"2024-04-30",
			"2024-01-31",
			"9999-12-31",
		])
			expect(isValidIsoDate(valid)).toBe(true);
		for (const invalid of [
			"0000-01-01",
			"0100-02-29",
			"1900-02-29",
			"2023-02-29",
			"2024-02-30",
			"2024-04-31",
			"2024-06-31",
			"2024-09-31",
			"2024-11-31",
			"2024-13-01",
			"2024-00-10",
			"2024-01-00",
			"2024-01-32",
			"2024-1-01",
			"2024-01-1",
			"24-01-01",
			"+2024-01-01",
			"10000-01-01",
			"2024-01-01T00:00:00Z",
			" 2024-01-01",
			"2024-01-01\n",
			"2024/01/01",
			"２０２４-01-01",
			"",
		])
			expect(isValidIsoDate(invalid)).toBe(false);
	});

	test("refined types, nullable and mixed unions are accepted and normalized", () => {
		const schema = defineFactSchema(
			schemaOf({
				"resource.count": { types: ["integer"] },
				"resource.due": { types: ["iso-date", "null"], required: true },
				"resource.days": { types: [{ array: "iso-date" }, "null"] },
				"resource.sizes": { types: [{ array: "integer" }, "null"] },
				"resource.limit": { types: ["integer", "null"] },
				"resource.mixed": { types: ["integer", "string"] },
				"resource.mixed2": { types: ["iso-date", "number"] },
				"resource.six": {
					types: ["integer", "iso-date", "boolean", "null", "object", { array: "integer" }],
				},
			}),
		);
		expect(schema.facts["resource.due"]).toEqual({ types: ["iso-date", "null"], required: true });
		expect(schema.facts["resource.sizes"]).toEqual({
			types: [{ array: "integer" }, "null"],
			required: false,
		});
		expect(SCHEMA_LIMITS.types).toBe(6);
		expectRoundTrip(schema);
	});

	test("a refinement declared with the type it refines is rejected", () => {
		for (const types of [
			["integer", "number"],
			["number", "integer"],
			["iso-date", "string"],
			["string", "iso-date", "null"],
			["integer", "null", "number"],
		])
			expect(pointers(schemaOf({ "subject.a": { types } }))).toEqual(["/facts/subject.a"]);
		// An array of one does not make the scalar redundant.
		defineFactSchema(schemaOf({ "subject.a": { types: ["number", { array: "integer" }] } }));
		defineFactSchema(schemaOf({ "subject.a": { types: ["iso-date", { array: "string" }] } }));
	});

	test("validateFacts matches integer and iso-date strictly", () => {
		const schema = defineFactSchema(
			schemaOf({
				"resource.count": { types: ["integer"] },
				"resource.due": { types: ["iso-date"] },
				"resource.sizes": { types: [{ array: "integer" }] },
				"resource.days": { types: [{ array: "iso-date" }] },
			}),
		);
		const check = (attributes: Record<string, unknown>) =>
			codes(
				validateFacts(schema, {
					subject: { type: "user", id: "u" },
					resource: { ref: { type: "doc", id: "d" }, ancestors: [], attributes },
				}),
			);
		expect(
			check({ count: -3, due: "2024-02-29", sizes: [0, 2 ** 53 - 1], days: ["0001-01-01"] }),
		).toEqual([]);
		expect(check({ count: 1.5, due: "2023-02-29", sizes: [1, 0.5], days: ["2024-1-1"] })).toEqual([
			"FACT_TYPE_MISMATCH /resource/count",
			"FACT_TYPE_MISMATCH /resource/days",
			"FACT_TYPE_MISMATCH /resource/due",
			"FACT_TYPE_MISMATCH /resource/sizes",
		]);
		expect(check({ count: 2 ** 53, due: 20240101, sizes: ["1"], days: [20240101] })).toHaveLength(
			4,
		);
		expect(check({ count: "1", due: null })).toHaveLength(2);
	});
});

const decl = (types: unknown[] = ["string"], required?: boolean) =>
	required === undefined ? { types } : { types, required };

describe("resource- and action-scoped schemas", () => {
	test("normalization keeps only declared blocks, sorted, on Object.prototype", () => {
		const schema = defineFactSchema(
			schemaOf(
				{ "subject.team": decl() },
				{
					report: { actions: { publish: { "context.reason": decl(["string"], true) } } },
					doc: {
						facts: { "resource.status": decl(), "resource.owner": decl() },
						actions: {
							sign: { "context.otp": decl() },
							approve: { "context.note": decl(), "context.amount": decl(["integer"]) },
						},
					},
					folder: { facts: { "resource.path": decl() } },
				},
			),
		);
		expect(schema).toStrictEqual({
			format: "rolebook-fact-schema",
			version: 1,
			id: "app",
			facts: { "subject.team": { types: ["string"], required: false } },
			resources: {
				doc: {
					facts: {
						"resource.owner": { types: ["string"], required: false },
						"resource.status": { types: ["string"], required: false },
					},
					actions: {
						approve: {
							"context.amount": { types: ["integer"], required: false },
							"context.note": { types: ["string"], required: false },
						},
						sign: { "context.otp": { types: ["string"], required: false } },
					},
				},
				folder: { facts: { "resource.path": { types: ["string"], required: false } } },
				report: {
					actions: { publish: { "context.reason": { types: ["string"], required: true } } },
				},
			},
		} as unknown as FactSchema);
		expect(Reflect.ownKeys(schema)).toEqual(["format", "version", "id", "facts", "resources"]);
		expect(Object.keys(schema.resources ?? {})).toEqual(["doc", "folder", "report"]);
		expect(Object.keys(schema.resources?.doc?.actions ?? {})).toEqual(["approve", "sign"]);
		expect(Reflect.ownKeys(schema.resources?.folder ?? {})).toEqual(["facts"]);
		expect(Reflect.ownKeys(schema.resources?.report ?? {})).toEqual(["actions"]);
		for (const value of [
			schema,
			schema.facts,
			schema.resources,
			schema.resources?.doc,
			schema.resources?.doc?.actions,
			schema.resources?.doc?.actions?.sign,
		]) {
			expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
			expect(Object.isFrozen(value)).toBe(true);
		}
		expectRoundTrip(schema);
		// A global-only schema has no `resources` key at all.
		expect(Reflect.ownKeys(defineFactSchema(schemaOf({})))).toEqual([
			"format",
			"version",
			"id",
			"facts",
		]);
	});

	test("facts-only and actions-only handles round-trip directly and through JSON", () => {
		expectRoundTrip(
			defineFactSchema(schemaOf({}, { doc: { facts: { "resource.a": decl(["iso-date"]) } } })),
		);
		expectRoundTrip(
			defineFactSchema(
				schemaOf({}, { doc: { actions: { read: { "context.a": decl(["integer"], true) } } } }),
			),
		);
	});

	test("Object.prototype member names are ordinary resource and action names", () => {
		const schema = defineFactSchema(
			schemaOf(
				{},
				{
					toString: { facts: { "resource.a": decl() } },
					valueOf: {
						actions: { toString: { "context.b": decl() }, valueOf: { "context.c": decl() } },
					},
					hasOwnProperty: { actions: { isPrototypeOf: { "context.d": decl() } } },
				},
			),
		);
		expect(Object.keys(schema.resources ?? {})).toEqual(["hasOwnProperty", "toString", "valueOf"]);
		const valueOf = Object.getOwnPropertyDescriptor(schema.resources, "valueOf")?.value as {
			actions: object;
		};
		expect(Object.hasOwn(valueOf.actions, "toString")).toBe(true);
		expectRoundTrip(schema);
		expect([...resolveEffectiveFacts(schema, "toString", "valueOf").keys()]).toContain(
			"resource.a",
		);
		expect([...resolveEffectiveFacts(schema, "valueOf", "toString").keys()]).toContain("context.b");
		expect([...resolveEffectiveFacts(schema, "valueOf", "valueOf").keys()]).toContain("context.c");
		expect([...resolveEffectiveFacts(schema, "valueOf", "constructor").keys()]).not.toContain(
			"context.b",
		);
		// A schema without `resources` never resolves an inherited member.
		const plainSchema = defineFactSchema(schemaOf({ "subject.a": decl() }));
		expect([...resolveEffectiveFacts(plainSchema, "toString", "valueOf").keys()]).toEqual([
			"resource.id",
			"resource.type",
			"subject.a",
			"subject.id",
			"subject.type",
		]);
	});

	test("resolveEffectiveFacts merges global, resource and concrete-action facts", () => {
		const schema = defineFactSchema(
			schemaOf(
				{ "subject.team": decl() },
				{
					doc: {
						facts: { "resource.status": decl() },
						actions: { approve: { "context.note": decl(["string"], true) } },
					},
				},
			),
		);
		const implicit = ["resource.id", "resource.type", "subject.id", "subject.type"];
		const keys = (type: string, action?: string) => [
			...resolveEffectiveFacts(schema, type, action).keys(),
		];
		expect(keys("doc", "approve")).toEqual(
			[...implicit, "subject.team", "resource.status", "context.note"].sort(),
		);
		expect(keys("doc", "*")).toEqual([...implicit, "subject.team", "resource.status"].sort());
		expect(keys("doc")).toEqual(keys("doc", "*"));
		expect(keys("doc", "read")).toEqual(keys("doc"));
		expect(keys("folder", "approve")).toEqual([...implicit, "subject.team"].sort());
		expect(resolveEffectiveFacts(schema, "doc", "approve").get("subject.id")).toEqual({
			types: ["string"],
			required: true,
		});
	});

	test("malformed scoped blocks are one structural diagnostic", () => {
		const ok = { "resource.a": decl() };
		for (const resources of [
			null,
			[],
			"doc",
			{},
			{ doc: null },
			{ doc: [] },
			{ doc: {} },
			{ doc: { fields: ok } },
			{ doc: { facts: ok, extra: 1 } },
			{ doc: { facts: {} } },
			{ doc: { facts: [] } },
			{ doc: { facts: null } },
			{ doc: { actions: {} } },
			{ doc: { actions: [] } },
			{ doc: { actions: { read: {} } } },
			{ doc: { actions: { read: null } } },
			{ doc: { actions: { read: [] } } },
			{ doc: { actions: { "*": ok } } },
			{ doc: { actions: { "read:all": ok } } },
			{ doc: { actions: { __proto__x: ok, constructor: ok } } },
			{ "*": { facts: ok } },
			{ "1doc": { facts: ok } },
			{ "doc:read": { facts: ok } },
			{ "": { facts: ok } },
			{ prototype: { facts: ok } },
		])
			expectStructural(schemaOf({}, resources));
		// `resources` sits only at the root.
		expectStructural({ ...HEADER, facts: {}, resource: {} });
		expectStructural({ ...HEADER, resources: { doc: { facts: ok } } });
	});

	test("resource, action, scoped-fact and total-fact bounds are exact", () => {
		const named = (count: number, prefix: string, value: () => unknown) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, index) => [`${prefix}${index}`, value()]),
			);
		const one = () => ({ facts: { "resource.a": decl() } });
		expect(
			Object.keys(defineFactSchema(schemaOf({}, named(128, "r", one))).resources ?? {}),
		).toHaveLength(128);
		expectStructural(schemaOf({}, named(129, "r", one)));
		const actions = (count: number) => ({
			doc: { actions: named(count, "a", () => ({ "context.x": decl() })) },
		});
		expect(
			Object.keys(defineFactSchema(schemaOf({}, actions(128))).resources?.doc?.actions ?? {}),
		).toHaveLength(128);
		expectStructural(schemaOf({}, actions(129)));
		const facts = (count: number, root: string) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, index) => [`${root}.f${index}`, decl()]),
			);
		expect(
			Object.keys(
				defineFactSchema(schemaOf({}, { doc: { facts: facts(256, "resource") } })).resources?.doc
					?.facts ?? {},
			),
		).toHaveLength(256);
		expectStructural(schemaOf({}, { doc: { facts: facts(257, "resource") } }));
		expectStructural(schemaOf({}, { doc: { actions: { read: facts(257, "context") } } }));
		// A nested object named like a scoped block keeps the ordinary key bound.
		expectStructural(
			schemaOf({ "subject.a": { types: ["string"], actions: named(65, "k", () => 1) } }),
		);
		// 512 declarations in total fit; 513 do not, wherever they sit.
		const total = (resourceFacts: number, actionFacts: number) =>
			schemaOf(facts(256, "subject"), {
				doc: {
					facts: facts(resourceFacts, "resource"),
					actions: { read: facts(actionFacts, "context") },
				},
			});
		expect(Object.keys(defineFactSchema(total(128, 128)).facts)).toHaveLength(256);
		expectStructural(total(128, 129));
		expectStructural(total(129, 128));
		expectStructural(
			schemaOf(facts(256, "subject"), {
				doc: { facts: facts(255, "resource") },
				folder: { actions: { read: facts(2, "context") } },
			}),
		);
		expect(SCHEMA_LIMITS).toMatchObject({
			resources: 128,
			actions: 128,
			scopedFacts: 256,
			totalFacts: 512,
		});
	});

	test("scoped declarations are diagnosed at their own pointers in a fixed order", () => {
		expect(
			pointers(
				schemaOf(
					{ "subject.bad": decl(["nope"]), "subject.ok": decl() },
					{
						zeta: { facts: { "resource.x": decl(["number", "integer"]) } },
						alpha: {
							facts: { "resource.b": decl([]), "resource.a": decl(), "resource.type": decl() },
							actions: {
								write: { "context.w": { types: ["string"], pad: 1 } },
								read: {
									"context.r": decl(["json", "string"]),
									"subject.id": decl(),
									"nope.x": decl(),
								},
							},
						},
					},
				),
			),
		).toEqual([
			"/facts/subject.bad",
			"/resources/alpha/facts/resource.b",
			"/resources/alpha/facts/resource.type",
			"/resources/alpha/actions/read/context.r",
			"/resources/alpha/actions/read/nope.x",
			"/resources/alpha/actions/read/subject.id",
			"/resources/alpha/actions/write/context.w",
			"/resources/zeta/facts/resource.x",
		]);
	});

	test("a scoped layer may not redeclare an outer path", () => {
		const global = { "subject.team": decl() };
		expect(pointers(schemaOf(global, { doc: { facts: { "subject.team": decl() } } }))).toEqual([
			"/resources/doc/facts/subject.team",
		]);
		expect(
			pointers(schemaOf(global, { doc: { actions: { read: { "subject.team": decl() } } } })),
		).toEqual(["/resources/doc/actions/read/subject.team"]);
		expect(
			pointers(
				schemaOf(
					{},
					{
						doc: {
							facts: { "resource.status": decl() },
							actions: { read: { "resource.status": decl(["number"]) } },
						},
					},
				),
			),
		).toEqual(["/resources/doc/actions/read/resource.status"]);
		// Independent resources and independent actions may declare the same path.
		defineFactSchema(
			schemaOf(
				{},
				{
					doc: {
						facts: { "resource.status": decl() },
						actions: { read: { "context.x": decl() }, write: { "context.x": decl(["number"]) } },
					},
					folder: { facts: { "resource.status": decl(["number"]) } },
				},
			),
		);
	});

	test("proper-prefix conflicts are bidirectional and reported at the inner pointer", () => {
		// Outer scalar, inner child: conflict.
		expect(
			pointers(
				schemaOf(
					{ "resource.profile": decl() },
					{ doc: { facts: { "resource.profile.name": decl() } } },
				),
			),
		).toEqual(["/resources/doc/facts/resource.profile.name"]);
		// Outer child, inner scalar: conflict, at the inner (shorter) path.
		expect(
			pointers(
				schemaOf(
					{ "resource.profile.name": decl() },
					{ doc: { facts: { "resource.profile": decl() } } },
				),
			),
		).toEqual(["/resources/doc/facts/resource.profile"]);
		expect(
			pointers(
				schemaOf(
					{ "resource.profile.name": decl(["object"]) },
					{ doc: { facts: { "resource.profile": decl(["string"]) } } },
				),
			),
		).toEqual(["/resources/doc/facts/resource.profile"]);
		// Outer child, inner object or json: valid.
		for (const types of [["object"], ["json"], ["object", "null"]])
			defineFactSchema(
				schemaOf(
					{ "resource.profile.name": decl() },
					{ doc: { facts: { "resource.profile": decl(types) } } },
				),
			);
		// Outer object, inner child: valid.
		defineFactSchema(
			schemaOf(
				{ "resource.profile": decl(["object"]) },
				{ doc: { facts: { "resource.profile.name": decl() } } },
			),
		);
		// Action layer against the global layer and against the resource layer, both directions.
		expect(
			pointers(
				schemaOf(
					{ "context.req": decl(), "context.deep.a.b": decl() },
					{
						doc: {
							facts: { "resource.meta": decl(["integer"]), "resource.tree.x": decl() },
							actions: {
								read: {
									"context.req.id": decl(),
									"context.deep.a": decl(["iso-date"]),
									"resource.meta.k": decl(),
									"resource.tree": decl(["boolean"]),
									"resource.ok": decl(),
								},
								write: { "context.deep": decl(["object"]), "resource.tree": decl(["json"]) },
							},
						},
					},
				),
			),
		).toEqual([
			"/resources/doc/actions/read/context.deep.a",
			"/resources/doc/actions/read/context.req.id",
			"/resources/doc/actions/read/resource.meta.k",
			"/resources/doc/actions/read/resource.tree",
		]);
		// The reserved identities may not be an ancestor or a declaration in any layer.
		expect(
			pointers(
				schemaOf(
					{},
					{
						doc: {
							facts: { "resource.id.x": decl() },
							actions: { read: { "subject.type": decl(), "subject.type.x": decl() } },
						},
					},
				),
			),
		).toEqual([
			"/resources/doc/facts/resource.id.x",
			"/resources/doc/actions/read/subject.type",
			"/resources/doc/actions/read/subject.type.x",
		]);
		// A deeper non-traversable ancestor in the outer layer conflicts too.
		expect(
			pointers(
				schemaOf(
					{ "resource.a": decl(["object"]), "resource.a.b": decl(["number"]) },
					{ doc: { actions: { read: { "resource.a.b.c": decl() } } } },
				),
			),
		).toEqual(["/resources/doc/actions/read/resource.a.b.c"]);
	});
});

describe("compact-form structural budget", () => {
	test("raw ingestion bounds", () => {
		expect(RAW_MAX_NODES).toBe(4608);
		expect(RAW_MAX_BYTES).toBe(74_240);
	});

	/** 512 declarations of 7 or 9 nodes; root, header, both maps and the resource are 8 nodes. */
	function scopedNodes(total: number, explicit: boolean) {
		const typesOf = (index: number) =>
			index < 252
				? ["string", "number", "boolean", "null", "object", { array: "json" }]
				: ["string", "number", "boolean", "null", "object"];
		const declaration = (index: number) =>
			explicit ? { types: typesOf(index), required: false } : { types: typesOf(index) };
		const global: Record<string, unknown> = {};
		const scoped: Record<string, unknown> = {};
		for (let index = 0; index < 512; index++)
			(index % 2 === 0 ? global : scoped)[`${index % 2 === 0 ? "subject" : "resource"}.f${index}`] =
				declaration(index);
		const input = schemaOf(global, { doc: { facts: scoped } });
		// Each extra node is a required `true` that is never omitted.
		for (let extra = 0; extra < total - 4096; extra++)
			(global[`subject.f${extra * 2}`] as { required?: boolean }).required = true;
		return input;
	}

	test("an exact 4096-node scoped schema round-trips; 4097 compact nodes do not", () => {
		const exact = scopedNodes(4096, false);
		expect(countNodes(exact)).toBe(4096);
		const schema = defineFactSchema(exact);
		expect(countNodes(schema)).toBe(4608);
		expect(countNodes(JSON.parse(JSON.stringify(schema)))).toBe(4608);
		expectRoundTrip(schema);
		// The same schema spelled with every default explicit is the same compact form.
		const explicit = scopedNodes(4096, true);
		expect(countNodes(explicit)).toBe(4608);
		expect(defineFactSchema(explicit)).toStrictEqual(schema);
		const over = scopedNodes(4097, false);
		expect(countNodes(over)).toBe(4097);
		expectStructural(over);
		expectStructural(scopedNodes(4097, true));
		// Explicit `required: true` is never omitted: 4608 nodes stay 4608.
		const required = scopedNodes(4096, true) as unknown as {
			facts: object;
			resources: { doc: { facts: object } };
		};
		for (const map of [required.facts, required.resources.doc.facts])
			for (const declaration of Object.values(map as Record<string, { required: boolean }>))
				declaration.required = true;
		expect(countNodes(required)).toBe(4608);
		expectStructural(required);
	});

	test("action-scoped explicit defaults are compacted too", () => {
		const input = scopedNodes(4096, true) as unknown as {
			facts: Record<string, { types: unknown[] }>;
			resources: Record<string, unknown>;
		};
		const scoped = (input.resources.doc as { facts: Record<string, unknown> }).facts;
		input.resources = { doc: { actions: { read: scoped } } };
		// The action map adds one node; dropping one array type removes two.
		(input.facts["subject.f0"] as { types: unknown[] }).types.pop();
		expect(countNodes(input)).toBe(4607);
		const schema = defineFactSchema(input);
		expect(Object.keys(schema.resources?.doc?.actions?.read ?? {})).toHaveLength(256);
		expectRoundTrip(schema);
	});

	test("malformed declarations are never compacted", () => {
		const pad = (count: number) => {
			const arrays: unknown[] = [];
			let remaining = count;
			while (remaining > 0) {
				const size = Math.min(128, remaining - 1);
				arrays.push(Array.from({ length: size }, () => 0));
				remaining -= size + 1;
			}
			return arrays;
		};
		// root, 3 header values, facts, declaration, types, "string", `false` and `pad`: 10 nodes.
		const nodes = (total: number) =>
			schemaOf({ "subject.a": { types: ["string"], required: false, pad: pad(total - 10) } });
		expect(countNodes(nodes(4096))).toBe(4096);
		expect(pointers(nodes(4096))).toEqual(["/facts/subject.a"]);
		expect(countNodes(nodes(4097))).toBe(4097);
		expectStructural(nodes(4097));
	});

	test("the byte budget applies to the compact form", () => {
		const pathOf = (index: number, length: number) => {
			let path = `context.p${index}`;
			while (path.length < length) {
				let room = length - path.length - 1;
				if (room > 127) room = Math.min(127, room - 2);
				path += `.${"a".repeat(room)}`;
			}
			return path;
		};
		const sized = (size: number, count: number) => {
			const base = canonicalValueJson(schemaOf({})).length;
			const entry =
				canonicalValueJson(schemaOf({ "context.a": { types: ["json"] } })).length -
				base -
				"context.a".length;
			const characters = size - base - count * entry - (count - 1);
			const facts: Record<string, { types: string[]; required?: boolean }> = {};
			for (let index = 0; index < count; index++)
				facts[
					pathOf(index, Math.floor(characters / count) + (index < characters % count ? 1 : 0))
				] = { types: ["json"] };
			return schemaOf(facts) as { facts: Record<string, { types: string[]; required?: boolean }> };
		};
		const exact = sized(SCHEMA_LIMITS.bytes, 140);
		expect(bytesOf(exact)).toBe(65_536);
		const schema = defineFactSchema(exact);
		expect(bytesOf(schema)).toBe(67_916);
		expectRoundTrip(schema);
		// One explicit default: 65,553 raw bytes, 65,536 compact bytes.
		const explicit = sized(SCHEMA_LIMITS.bytes, 140);
		(Object.values(explicit.facts)[0] as { required?: boolean }).required = false;
		expect(bytesOf(explicit)).toBe(65_553);
		expect(defineFactSchema(explicit)).toStrictEqual(schema);
		// 65,537 compact bytes fail whether or not defaults are explicit.
		const over = sized(SCHEMA_LIMITS.bytes + 1, 140);
		expectStructural(over);
		for (const declaration of Object.values(over.facts)) declaration.required = false;
		expect(bytesOf(over)).toBe(65_537 + 140 * 17);
		expectStructural(over);
		// Past the raw byte guard nothing is compacted.
		const huge = sized(RAW_MAX_BYTES + 1, 160);
		expect(bytesOf(huge)).toBe(74_241);
		expectStructural(huge);
	});
});

const scopedSchema = () =>
	defineFactSchema(
		schemaOf(
			{ "subject.team": decl() },
			{
				doc: {
					facts: { "resource.status": decl() },
					actions: {
						approve: { "context.note": decl(["string"], true) },
						sign: { "context.otp": decl(["integer"]) },
					},
				},
			},
		),
	);

describe("scoped policy analysis", () => {
	test("each rule sees the facts of its permission's resource type and action", () => {
		const policy = {
			resources: {
				doc: { actions: ["read", "approve", "sign"] },
				folder: { actions: ["read"] },
			},
			roles: {
				d: {
					scope: "doc",
					rules: [
						{
							effect: "allow",
							permission: "doc:approve",
							where: { fact: "context.note", operator: "equals", value: "x" },
						},
						{
							effect: "allow",
							permission: "doc:read",
							where: { fact: "context.note", operator: "exists" },
						},
						{
							effect: "allow",
							permission: "doc:*",
							where: {
								all: [
									{ fact: "resource.status", operator: "equals", value: { fact: "subject.team" } },
									{ fact: "resource.status", operator: "equals", value: { fact: "context.otp" } },
									{ fact: "context.note", operator: "exists" },
								],
							},
						},
						{
							effect: "deny",
							permission: "doc:sign",
							where: { fact: "context.otp", operator: "lessThan", value: 1.5 },
						},
						{
							effect: "deny",
							permission: "doc:sign",
							where: { fact: "context.otp", operator: "lessThan", value: { fact: "context.note" } },
						},
					],
				},
				f: {
					scope: "folder",
					rules: [
						{
							effect: "allow",
							permission: "folder:read",
							where: {
								any: [
									{ fact: "resource.status", operator: "exists" },
									{ fact: "subject.team", operator: "equals", value: "eng" },
								],
							},
						},
					],
				},
			},
		};
		const result = analyzePolicy(policy, scopedSchema());
		expect(codes(result)).toEqual([
			"UNKNOWN_FACT /roles/d/rules/1/where/fact",
			"UNKNOWN_FACT /roles/d/rules/2/where/all/1/value/fact",
			"UNKNOWN_FACT /roles/d/rules/2/where/all/2/fact",
			"POSSIBLY_UNSUPPORTED_OPERANDS /roles/d/rules/3/where/operator",
			"UNKNOWN_FACT /roles/d/rules/4/where/value/fact",
			"UNKNOWN_FACT /roles/f/rules/0/where/any/0/fact",
		]);
		expect(compilePolicy(policy, scopedSchema()).ok).toBe(false);
		// Resource and action names that are Object.prototype members resolve nothing extra.
		const proto = {
			resources: { toString: { actions: ["valueOf"] } },
			roles: {
				r: {
					scope: "toString",
					rules: [
						{
							effect: "allow",
							permission: "toString:valueOf",
							where: { fact: "subject.team", operator: "equals", value: "x" },
						},
						{
							effect: "allow",
							permission: "toString:*",
							where: { fact: "resource.status", operator: "exists" },
						},
					],
				},
			},
		};
		expect(codes(analyzePolicy(proto, scopedSchema()))).toEqual([
			"UNKNOWN_FACT /roles/r/rules/1/where/fact",
		]);
	});
});

type Verdict = "ok" | "INCOMPATIBLE_OPERANDS" | "POSSIBLY_UNSUPPORTED_OPERANDS";

/** The single analysis verdict of `context.l <operator> value`, or of a reference to `context.r`. */
function verdict(left: unknown[], operator: string, value: unknown, right?: unknown[]): Verdict {
	const facts: Record<string, unknown> = { "context.l": decl(left) };
	if (right !== undefined) facts["context.r"] = decl(right);
	const result = analyzePolicy(
		{
			resources: { doc: { actions: ["read"] } },
			roles: {
				r: {
					scope: "doc",
					rules: [
						{
							effect: "allow",
							permission: "doc:read",
							where: {
								fact: "context.l",
								operator,
								value: right === undefined ? value : { fact: "context.r" },
							},
						},
					],
				},
			},
		},
		defineFactSchema(schemaOf(facts)),
	);
	expect(result.diagnostics.length).toBeLessThanOrEqual(1);
	return (result.diagnostics[0]?.code as Verdict | undefined) ?? "ok";
}

const REF = Symbol("fact reference");
const OK = "ok";
const NEVER = "INCOMPATIBLE_OPERANDS";
const MAYBE = "POSSIBLY_UNSUPPORTED_OPERANDS";

describe("operator x refined-type table", () => {
	const ordering = ["lessThan", "lessThanOrEqual", "greaterThan", "greaterThanOrEqual"];
	const rows: [unknown[], string[], unknown, unknown[] | undefined, Verdict][] = [
		// equals, notEquals
		[["integer"], ["equals", "notEquals"], 12.5, undefined, MAYBE],
		[["integer"], ["equals", "notEquals"], 2 ** 53, undefined, MAYBE],
		[["integer"], ["equals", "notEquals"], 12, undefined, OK],
		[["integer"], ["equals", "notEquals"], "x", undefined, OK],
		[["integer", "null"], ["equals", "notEquals"], null, undefined, OK],
		[["integer", "null"], ["equals", "notEquals"], 100, undefined, OK],
		[["integer", "null"], ["equals", "notEquals"], 0.5, undefined, MAYBE],
		[["iso-date"], ["equals", "notEquals"], "2024-02-30", undefined, MAYBE],
		[["iso-date"], ["equals", "notEquals"], "2024-02-29", undefined, OK],
		[["iso-date", "null"], ["equals", "notEquals"], 5, undefined, OK],
		[["number"], ["equals", "notEquals"], 12.5, undefined, OK],
		[["string"], ["equals", "notEquals"], "x", undefined, OK],
		[["json"], ["equals", "notEquals"], 12.5, undefined, OK],
		[["integer"], ["equals", "notEquals"], REF, ["number"], OK],
		[["iso-date"], ["equals", "notEquals"], REF, ["string"], OK],
		// oneOf, noneOf
		[["integer"], ["oneOf", "noneOf"], REF, ["integer"], NEVER],
		[["iso-date"], ["oneOf", "noneOf"], REF, ["iso-date", "null"], NEVER],
		[["integer"], ["oneOf", "noneOf"], REF, [{ array: "integer" }], MAYBE],
		[["integer"], ["oneOf", "noneOf"], REF, [{ array: "integer" }, "null"], MAYBE],
		[["integer", "null"], ["oneOf", "noneOf"], [100, null], undefined, OK],
		[["integer", "null"], ["oneOf", "noneOf"], [100, 12.5], undefined, MAYBE],
		[["integer"], ["oneOf", "noneOf"], ["1", 2], undefined, OK],
		[["number"], ["oneOf", "noneOf"], [1.5], undefined, OK],
		[["iso-date"], ["oneOf", "noneOf"], ["2024-01-01"], undefined, OK],
		[["iso-date"], ["oneOf", "noneOf"], ["2024-01-01", "soon"], undefined, MAYBE],
		[["string"], ["oneOf", "noneOf"], ["soon"], undefined, OK],
		// ordering
		[["integer"], ordering, "2024-01-01", undefined, NEVER],
		[["iso-date"], ordering, 5, undefined, NEVER],
		[["integer"], ordering, REF, ["iso-date"], NEVER],
		[["boolean"], ordering, REF, ["integer"], NEVER],
		[["integer", "string"], ordering, 5, undefined, MAYBE],
		[["integer", "null"], ordering, 5, undefined, MAYBE],
		[["integer"], ordering, 1.5, undefined, MAYBE],
		[["integer"], ordering, 2, undefined, OK],
		[["number"], ordering, 1.5, undefined, OK],
		[["iso-date"], ordering, "2024-13-01", undefined, MAYBE],
		[["iso-date"], ordering, "2024-12-01", undefined, OK],
		[["string"], ordering, "2024-13-01", undefined, OK],
		[["iso-date"], ordering, REF, ["iso-date"], OK],
		[["iso-date"], ordering, REF, ["string"], MAYBE],
		[["string"], ordering, REF, ["iso-date"], MAYBE],
		[["string"], ordering, REF, ["string"], OK],
		[["integer"], ordering, REF, ["integer"], OK],
		[["integer"], ordering, REF, ["number"], OK],
		[["number"], ordering, REF, ["integer"], OK],
		[["json"], ordering, 1.5, undefined, MAYBE],
		// sizeEquals
		[["iso-date"], ["sizeEquals"], 10, undefined, OK],
		[[{ array: "integer" }], ["sizeEquals"], 3, undefined, OK],
		[["string"], ["sizeEquals"], REF, ["integer"], MAYBE],
		[["string"], ["sizeEquals"], REF, ["number"], MAYBE],
		[[{ array: "iso-date" }], ["sizeEquals"], REF, ["integer"], MAYBE],
		[["integer"], ["sizeEquals"], 1, undefined, NEVER],
		[["string"], ["sizeEquals"], REF, ["iso-date"], NEVER],
		// contains
		[[{ array: "integer" }], ["contains"], 1.5, undefined, MAYBE],
		[[{ array: "integer" }], ["contains"], 1, undefined, OK],
		[[{ array: "integer" }], ["contains"], "x", undefined, OK],
		[[{ array: "iso-date" }], ["contains"], "bad", undefined, MAYBE],
		[[{ array: "iso-date" }], ["contains"], "2024-01-01", undefined, OK],
		[[{ array: "number" }], ["contains"], 1.5, undefined, OK],
		[[{ array: "integer" }], ["contains"], REF, ["number"], OK],
		[["string"], ["contains"], "", undefined, NEVER],
		[["iso-date"], ["contains"], "", undefined, NEVER],
		[["string"], ["contains"], "a", undefined, OK],
		[["iso-date"], ["contains"], "-", undefined, OK],
		[["string"], ["contains"], REF, ["iso-date"], OK],
		[["iso-date"], ["contains"], REF, ["iso-date"], OK],
		[["string"], ["contains"], REF, ["string"], MAYBE],
		[["string"], ["contains"], REF, ["iso-date", "null"], MAYBE],
		[["integer"], ["contains"], 1, undefined, NEVER],
		// containsAll
		[[{ array: "integer" }], ["containsAll"], [1, 2], undefined, OK],
		[[{ array: "integer" }], ["containsAll"], [1, 2.5], undefined, MAYBE],
		[[{ array: "iso-date" }], ["containsAll"], ["2024-01-01", "nope"], undefined, MAYBE],
		[[{ array: "iso-date" }], ["containsAll"], ["2024-01-01"], undefined, OK],
		[[{ array: "string" }], ["containsAll"], ["a"], undefined, OK],
		[[{ array: "integer" }], ["containsAll"], REF, [{ array: "integer" }], MAYBE],
		[["integer"], ["containsAll"], [1], undefined, NEVER],
		[[{ array: "integer" }], ["containsAll"], REF, ["integer"], NEVER],
		// startsWith, endsWith
		[["iso-date"], ["startsWith", "endsWith"], "2025-", undefined, OK],
		[["string"], ["startsWith", "endsWith"], "x", undefined, OK],
		[["string"], ["startsWith", "endsWith"], REF, ["iso-date"], OK],
		[["iso-date"], ["startsWith", "endsWith"], REF, ["iso-date"], OK],
		[["string"], ["startsWith", "endsWith"], REF, ["string"], MAYBE],
		[["integer"], ["startsWith", "endsWith"], "1", undefined, NEVER],
		[["iso-date"], ["startsWith", "endsWith"], REF, ["integer"], NEVER],
	];
	for (const [left, operators, value, right, expected] of rows)
		for (const operator of operators)
			test(`${JSON.stringify(left)} ${operator} ${
				value === REF ? `fact ${JSON.stringify(right)}` : JSON.stringify(value)
			} is ${expected}`, () => {
				expect(verdict(left, operator, value === REF ? undefined : value, right)).toBe(expected);
			});

	test("a Core-invalid literal fails INVALID_POLICY before any refinement check", () => {
		const schema = defineFactSchema(schemaOf({ "context.l": decl(["integer"]) }));
		const policy = (operator: string, value: unknown) => ({
			resources: { doc: { actions: ["read"] } },
			roles: {
				r: {
					scope: "doc",
					rules: [
						{
							effect: "allow",
							permission: "doc:read",
							where: { fact: "context.l", operator, value },
						},
					],
				},
			},
		});
		for (const [operator, value] of [
			["oneOf", 1.5],
			["oneOf", []],
			["sizeEquals", 1.5],
			["startsWith", ""],
			["lessThan", true],
		] as const)
			expect(codes(analyzePolicy(policy(operator, value), schema))).toEqual(["INVALID_POLICY "]);
	});
});

describe("validateFacts with an action", () => {
	const subject = { type: "user", id: "u", attributes: { team: "eng" } };
	const doc = (attributes: Record<string, unknown>) => ({
		ref: { type: "doc", id: "d" },
		ancestors: [],
		attributes,
	});

	test("validates the effective facts of the resource type and concrete action, sorted", () => {
		const schema = scopedSchema();
		const resource = doc({ status: "open" });
		expect(validateFacts(schema, { subject, resource }).ok).toBe(true);
		expect(
			validateFacts(schema, { subject, resource, action: undefined as unknown as string }).ok,
		).toBe(true);
		expect(validateFacts(schema, { subject, resource, action: "read" }).ok).toBe(true);
		expect(codes(validateFacts(schema, { subject, resource, action: "approve" }))).toEqual([
			"MISSING_REQUIRED_FACT /context/note",
		]);
		expect(
			codes(
				validateFacts(schema, {
					subject: { type: "user", id: "u", attributes: { team: 1 } },
					resource: doc({ status: 2 }),
					action: "sign",
					context: { otp: 1.5 },
				}),
			),
		).toEqual([
			"FACT_TYPE_MISMATCH /context/otp",
			"FACT_TYPE_MISMATCH /resource/status",
			"FACT_TYPE_MISMATCH /subject/team",
		]);
		// Another resource type sees only the global facts.
		expect(
			validateFacts(schema, {
				subject,
				resource: { ref: { type: "folder", id: "f" }, ancestors: [], attributes: { status: 1 } },
				action: "approve",
			}).ok,
		).toBe(true);
		expect(
			validateFacts(schema, {
				subject,
				resource: { ref: { type: "toString", id: "f" }, ancestors: [], attributes: {} },
				action: "valueOf",
			}).ok,
		).toBe(true);
	});

	test("an action that is not a concrete policy name is INVALID_FACTS", () => {
		const schema = scopedSchema();
		for (const action of ["*", "", "doc:approve", "1a", "__proto__", 5, null, {}])
			expect(
				codes(validateFacts(schema, { subject, resource: doc({}), action: action as string })),
			).toEqual(["INVALID_FACTS "]);
	});
});
