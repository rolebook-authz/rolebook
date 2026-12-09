import { expect, test } from "bun:test";
import {
	decodeRequestBody,
	encodeRequestBody,
	type HttpInspectionResult,
	isSharingOperation,
	isValidResult,
	matchesSchema,
	OPERATION_KEYS,
	openApiDocument,
	parseStrictJson,
	REQUEST_SCHEMA_NAMES,
	RESULT_SCHEMA_NAMES,
	reviveResult,
	SCHEMAS,
	serializeResult,
	SHARING_OPERATIONS,
	type SharingSchemaName,
} from "../src/index.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface WireCase {
	readonly name: string;
	readonly status: number;
	readonly body?: Json;
	readonly rawBody?: string;
	readonly explained?: string;
	readonly patch?: readonly { readonly path: readonly (string | number)[]; readonly value: Json }[];
	readonly expect:
		| { readonly kind: "result"; readonly result?: Json; readonly explained?: string }
		| { readonly kind: "error"; readonly status: number; readonly code: string };
}

const WIRE = (await Bun.file(new URL("./fixtures/explain-wire.json", import.meta.url)).json()) as {
	readonly fixedBodies: Readonly<
		Record<string, { readonly status: number; readonly text: string }>
	>;
	readonly explained: Readonly<Record<string, Json>>;
	readonly cases: readonly WireCase[];
};

/** The response text of a fixture case: the patched explained sample, a JSON body, or raw text. */
function caseText(entry: WireCase): string {
	if (entry.rawBody !== undefined) return entry.rawBody;
	if (entry.body !== undefined) return JSON.stringify(entry.body);
	const copy = structuredClone(WIRE.explained[entry.explained as string]) as Json;
	for (const { path, value } of entry.patch ?? []) {
		let target = copy as Record<string | number, Json>;
		for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, Json>;
		target[path[path.length - 1] as string | number] = value;
	}
	return JSON.stringify(copy);
}

const STATUS_SCHEMAS = new Map<number, SharingSchemaName>([
	[400, "ExplainInvalidRequest"],
	[404, "ExplainNotFoundOrDenied"],
	[429, "ExplainRateLimited"],
	[503, "ExplainUnavailable"],
]);

test("sharing.explain is the seventh registered operation", () => {
	expect(SHARING_OPERATIONS).toEqual([
		"sharing.authorize",
		"sharing.permissions",
		"sharing.describeAccess",
		"sharing.listAccessible",
		"sharing.auditHistory",
		"sharing.execute",
		"sharing.explain",
		"sharing.executeIfUnchanged",
		"sharing.describeInheritedAccess",
		"sharing.delegated.check",
		"sharing.delegated.issueRoot",
		"sharing.delegated.issueChild",
		"sharing.delegated.narrow",
		"sharing.delegated.revoke",
		"sharing.delegated.listGrants",
		"sharing.delegated.resolveOutcome",
		"sharing.describeAccessDetails",
	]);
	expect(isSharingOperation("sharing.explain")).toBe(true);
	expect(OPERATION_KEYS["sharing.explain"]).toEqual(["resource", "action", "subject", "field"]);
	expect(Object.isFrozen(OPERATION_KEYS["sharing.explain"])).toBe(true);
	expect(REQUEST_SCHEMA_NAMES["sharing.explain"]).toBe("ExplainRequest");
	expect(RESULT_SCHEMA_NAMES["sharing.explain"]).toBe("ExplainResult");
});

test("every fixture case is decided by the schemas exactly as the fixture expects", () => {
	expect(WIRE.cases.length).toBeGreaterThan(40);
	for (const entry of WIRE.cases) {
		const parsed = parseStrictJson(caseText(entry));
		const schema = entry.status === 200 ? "ExplainResult" : STATUS_SCHEMAS.get(entry.status);
		const accepted =
			parsed.ok && schema !== undefined && matchesSchema(schema, parsed.value as unknown);
		expect({ name: entry.name, accepted }).toEqual({
			name: entry.name,
			accepted: entry.expect.kind === "result",
		});
		if (entry.status === 200 && parsed.ok)
			expect(isValidResult("sharing.explain", parsed.value)).toBe(accepted);
	}
});

test("the fixed bodies match only their own schema and the transport error schema", () => {
	const names = [...STATUS_SCHEMAS.values()];
	for (const [code, { status, text }] of Object.entries(WIRE.fixedBodies)) {
		const parsed = parseStrictJson(text);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) continue;
		expect(parsed.value).toEqual({ error: { code, message: expect.any(String) } });
		expect(JSON.stringify(parsed.value)).toBe(text);
		for (const name of names) {
			expect(matchesSchema(name, parsed.value)).toBe(name === STATUS_SCHEMAS.get(status));
		}
		// The bodies are not the ordinary transport errors for any other code.
		expect(isValidResult("sharing.explain", parsed.value)).toBe(false);
	}
	// INVALID_REQUEST is also an ordinary transport code; the other three are not.
	expect(matchesSchema("Error", JSON.parse(WIRE.fixedBodies.INVALID_REQUEST?.text ?? ""))).toBe(
		true,
	);
	for (const code of ["NOT_FOUND_OR_DENIED", "RATE_LIMITED", "INSPECTION_UNAVAILABLE"]) {
		expect(matchesSchema("Error", JSON.parse(WIRE.fixedBodies[code]?.text ?? ""))).toBe(false);
	}
});

test("the request schema is exactly the library input", () => {
	const resource = { type: "project", id: "project_1" };
	expect(matchesSchema("ExplainRequest", { resource, action: "read" })).toBe(true);
	expect(
		matchesSchema("ExplainRequest", {
			resource,
			action: "read",
			subject: { type: "user", id: "viewer" },
			field: "title",
		}),
	).toBe(true);
	for (const extra of ["tenantId", "actor", "context", "assignments", "groups", "timestamp"]) {
		expect(matchesSchema("ExplainRequest", { resource, action: "read", [extra]: "x" })).toBe(false);
	}
	expect(matchesSchema("ExplainRequest", { action: "read" })).toBe(false);
	expect(matchesSchema("ExplainRequest", { resource })).toBe(false);
	expect(matchesSchema("ExplainRequest", { resource, action: "read", subject: null })).toBe(false);
	expect(matchesSchema("ExplainRequest", { resource, action: "read", field: 1 })).toBe(false);
});

test("a condition tree is checked at every depth", () => {
	const leaf = {
		kind: "leaf",
		path: "/where",
		operator: "equals",
		fact: "resource.status",
		result: false,
		reasonCode: "UNSATISFIED",
	};
	const nest = (node: unknown, depth: number): unknown =>
		depth === 0
			? node
			: nest(
					{
						kind: "logical",
						path: "/where",
						operator: "not",
						result: false,
						children: [node],
						skippedChildren: 0,
						childrenTruncated: false,
					},
					depth - 1,
				);
	expect(matchesSchema("InspectionConditionNode", nest(leaf, 16))).toBe(true);
	expect(matchesSchema("InspectionConditionNode", nest({ ...leaf, operator: "matches" }, 16))).toBe(
		false,
	);
	expect(matchesSchema("InspectionConditionNode", nest({ ...leaf, value: "secret" }, 3))).toBe(
		false,
	);
	expect(matchesSchema("InspectionConditionNode", { ...leaf, kind: "logical" })).toBe(false);
	for (const operator of (
		SCHEMAS.InspectionConditionNode.oneOf[0].properties.operator as { enum: string[] }
	).enum) {
		expect(matchesSchema("InspectionConditionNode", { ...leaf, operator })).toBe(true);
	}
	expect(matchesSchema("InspectionConditionResult", "unknown")).toBe(true);
	expect(matchesSchema("InspectionConditionResult", true)).toBe(true);
	expect(matchesSchema("InspectionConditionResult", null)).toBe(false);
	expect(matchesSchema("InspectionConditionResult", "true")).toBe(false);
});

test("serializeResult copies an inspection result exactly, as plain JSON data", () => {
	for (const sample of Object.values(WIRE.explained)) {
		const frozen = deepFreeze(structuredClone(sample));
		const copy = serializeResult("sharing.explain", frozen, {});
		expect(copy).toEqual(sample);
		expect(copy).not.toBe(frozen);
		expect(Object.isFrozen(copy)).toBe(false);
		expect(isValidResult("sharing.explain", copy)).toBe(true);
	}
	// Failures and unknown shapes are copied unchanged; the schema decides what is a 200.
	expect(serializeResult("sharing.explain", { ok: false, code: "TARGET_UNAVAILABLE" }, {})).toEqual(
		{
			ok: false,
			code: "TARGET_UNAVAILABLE",
		},
	);
	const extra = serializeResult(
		"sharing.explain",
		{ ...(WIRE.explained.allowed as object), x: 1 },
		{},
	);
	expect(extra).toMatchObject({ x: 1 });
	expect(isValidResult("sharing.explain", extra)).toBe(false);
	const nullPrototype = Object.assign(Object.create(null), { ok: false, code: "RATE_LIMITED" });
	expect(serializeResult("sharing.explain", nullPrototype, {})).toEqual({
		ok: false,
		code: "RATE_LIMITED",
	});
	const proto = JSON.parse('{"__proto__":{"polluted":true},"ok":false}') as object;
	const copied = serializeResult("sharing.explain", proto, {}) as Record<string, unknown>;
	expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
	expect(Object.hasOwn(copied, "__proto__")).toBe(true);
	expect((copied as { polluted?: unknown }).polluted).toBeUndefined();
	expect(serializeResult("sharing.explain", [1, "a", null, true, [-1.5]], {})).toEqual([
		1,
		"a",
		null,
		true,
		[-1.5],
	]);
	expect(serializeResult("sharing.explain", "x", {})).toBe("x");
});

test("serializeResult refuses anything that is not plain JSON data", () => {
	let getterCalls = 0;
	const accessor = Object.defineProperty({}, "ok", {
		enumerable: true,
		get() {
			getterCalls += 1;
			return true;
		},
	});
	const hidden = Object.defineProperty({ ok: true }, "secret", { value: 1, enumerable: false });
	const sparse: unknown[] = [1];
	sparse[2] = 3;
	const extraKey = Object.assign([1, 2], { extra: true });
	const symbolKey = { ok: true, [Symbol("s")]: 1 };
	const arraySymbol = Object.assign([1], { [Symbol("s")]: 1 });
	class Result {
		readonly ok = true;
	}
	class List extends Array<number> {}
	let toJsonCalls = 0;
	const withToJson = {
		ok: true,
		toJSON: () => {
			toJsonCalls += 1;
			return {};
		},
	};
	let deep: unknown = {};
	for (let index = 0; index < 64; index += 1) deep = { child: deep };
	let deepArrays: unknown = [];
	for (let index = 0; index < 64; index += 1) deepArrays = [deepArrays];
	const throwingProxy = new Proxy(
		{},
		{
			ownKeys() {
				throw new Error("trap");
			},
		},
	);
	for (const value of [
		accessor,
		hidden,
		sparse,
		extraKey,
		symbolKey,
		arraySymbol,
		new Result(),
		List.from([1]),
		withToJson,
		deep,
		deepArrays,
		undefined,
		{ ok: undefined },
		Number.NaN,
		Number.POSITIVE_INFINITY,
		{ evaluatedAt: Number.NEGATIVE_INFINITY },
		1n,
		Symbol("s"),
		() => {},
		new Date(0),
		new Map(),
	]) {
		expect(() => serializeResult("sharing.explain", value, {})).toThrow(
			new TypeError("Inspection result is not plain JSON data"),
		);
	}
	// A trap's own error propagates; the server answers any throw with its fixed 503.
	expect(() => serializeResult("sharing.explain", throwingProxy, {})).toThrow("trap");
	expect(getterCalls).toBe(0);
	expect(toJsonCalls).toBe(0);
	// 64 levels of containers are copied; the 65th is refused.
	let limit: unknown = 1;
	for (let index = 0; index < 64; index += 1) limit = [limit];
	expect(() => serializeResult("sharing.explain", limit, {})).not.toThrow();
	expect(parseStrictJson(JSON.stringify(limit)).ok).toBe(true);
	expect(parseStrictJson(JSON.stringify([limit])).ok).toBe(false);
});

test("the client codecs pass explain bodies through unchanged", () => {
	const input = {
		resource: { type: "project", id: "project_1" },
		action: "read",
		subject: { type: "user", id: "viewer" },
		field: "title",
	};
	expect(JSON.parse(encodeRequestBody("sharing.explain", input))).toEqual(input);
	expect(reviveResult("sharing.explain", WIRE.explained.denied)).toBe(WIRE.explained.denied);
	const decoded = decodeRequestBody("sharing.explain", input);
	expect(decoded).toEqual({ ok: true, input });
});

test("the OpenAPI path lists the fixed inspection responses", () => {
	const document = openApiDocument();
	const post = (document.paths as Record<string, { post: { responses: Record<string, unknown> } }>)[
		"/v1/sharing.explain"
	]?.post;
	const responses = post?.responses ?? {};
	expect(Object.keys(responses)).toEqual([
		"200",
		"400",
		"401",
		"403",
		"404",
		"405",
		"413",
		"415",
		"429",
		"500",
		"503",
	]);
	const schemaOf = (status: string) =>
		(responses[status] as { content: { "application/json": { schema: unknown } } }).content[
			"application/json"
		].schema;
	expect(schemaOf("200")).toEqual({ $ref: "#/components/schemas/ExplainResult" });
	expect(schemaOf("400")).toEqual({
		anyOf: [
			{ $ref: "#/components/schemas/ExplainInvalidRequest" },
			{ $ref: "#/components/schemas/Error" },
		],
	});
	expect(schemaOf("404")).toEqual({ $ref: "#/components/schemas/ExplainNotFoundOrDenied" });
	expect(schemaOf("429")).toEqual({ $ref: "#/components/schemas/ExplainRateLimited" });
	expect(schemaOf("503")).toEqual({ $ref: "#/components/schemas/ExplainUnavailable" });
	for (const status of ["401", "403", "405", "413", "415", "500"])
		expect(schemaOf(status)).toEqual({ $ref: "#/components/schemas/Error" });
	// The other operations keep their unknown-operation 404 and have no 429; their 503 is the
	// ordinary Error-schema hierarchy refusal (closure F2), never an inspection body.
	const authorize = (
		document.paths as Record<string, { post: { responses: Record<string, unknown> } }>
	)["/v1/sharing.authorize"]?.post.responses;
	expect(Object.keys(authorize ?? {})).toEqual([
		"200",
		"400",
		"401",
		"403",
		"404",
		"405",
		"413",
		"415",
		"500",
		"503",
	]);
	const authorize503 = authorize?.["503"] as
		| { content: { "application/json": { schema: unknown } } }
		| undefined;
	expect(authorize503?.content["application/json"].schema).toEqual({
		$ref: "#/components/schemas/Error",
	});
});

test("HttpInspectionResult is the narrowed union", () => {
	const denied: HttpInspectionResult = { ok: false, code: "NOT_FOUND_OR_DENIED" };
	// @ts-expect-error the disabled code never crosses the wire
	const disabled: HttpInspectionResult = { ok: false, code: "INSPECTION_DISABLED" };
	// @ts-expect-error the target code never crosses the wire
	const target: HttpInspectionResult = { ok: false, code: "TARGET_UNAVAILABLE" };
	// @ts-expect-error a success carries its explanation
	const bare: HttpInspectionResult = { ok: true, code: "EXPLAINED" };
	expect([denied.code, disabled.code, target.code, bare.code]).toHaveLength(4);
});

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}
