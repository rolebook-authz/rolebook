import { describe, expect, test } from "bun:test";
import {
	analyzePolicy,
	type Diagnostic,
	type DiagnosticCode,
	defineFactSchema,
	toEditorDiagnostics,
} from "../src/authoring";

const entry = (overrides: Partial<Record<keyof Diagnostic, unknown>> = {}): Diagnostic =>
	({
		severity: "error",
		code: "UNKNOWN_FACT",
		pointer: "/roles/member/rules/0/where/fact",
		message: "The fact path is not declared in the fact schema.",
		...overrides,
	}) as Diagnostic;

function expectInvalid(input: unknown): void {
	expect(() => toEditorDiagnostics(input as readonly Diagnostic[])).toThrow(
		new TypeError("Invalid diagnostics"),
	);
	try {
		toEditorDiagnostics(input as readonly Diagnostic[]);
	} catch (error) {
		expect(error).toBeInstanceOf(TypeError);
		expect((error as Error).message).toBe("Invalid diagnostics");
	}
}

describe("toEditorDiagnostics", () => {
	test("maps analysis output in order to fresh frozen editor entries", () => {
		const schema = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "editor",
			facts: { "subject.n": { types: ["number", "string"] } },
		});
		const rule = {
			effect: "allow",
			permission: "doc:read",
			where: { fact: "subject.x", operator: "exists" },
		};
		const analysis = analyzePolicy(
			{
				resources: { doc: { actions: ["read"] } },
				roles: {
					member: {
						scope: "doc",
						rules: [
							rule,
							rule,
							{ ...rule, where: { fact: "subject.n", operator: "lessThan", value: 1 } },
						],
					},
				},
			},
			schema,
		);
		const mapped = toEditorDiagnostics(analysis.diagnostics);
		expect(mapped).toEqual(
			analysis.diagnostics.map(({ pointer, severity, code, message }) => ({
				pointer,
				severity,
				code,
				message,
			})),
		);
		expect(mapped.map((item) => item.code)).toEqual([
			"UNKNOWN_FACT",
			"DUPLICATE_RULE",
			"UNKNOWN_FACT",
			"POSSIBLY_UNSUPPORTED_OPERANDS",
		]);
		expect(Object.isFrozen(mapped)).toBe(true);
		for (const [index, item] of mapped.entries()) {
			expect(Object.keys(item)).toEqual(["pointer", "severity", "code", "message"]);
			expect(Object.isFrozen(item)).toBe(true);
			expect(item).not.toBe(analysis.diagnostics[index] as never);
		}
		expect(mapped).not.toBe(analysis.diagnostics as never);
		expect(toEditorDiagnostics([])).toEqual([]);
	});

	test("accepts every code with its own severity, unfrozen input and noncanonical messages", () => {
		const codes: [DiagnosticCode, "error" | "warning"][] = [
			["INVALID_SCHEMA", "error"],
			["INVALID_POLICY", "error"],
			["UNKNOWN_FACT", "error"],
			["INCOMPATIBLE_OPERANDS", "error"],
			["POSSIBLY_UNSUPPORTED_OPERANDS", "warning"],
			["DUPLICATE_RULE", "warning"],
			["INVALID_FACTS", "error"],
			["MISSING_REQUIRED_FACT", "error"],
			["FACT_TYPE_MISMATCH", "error"],
		];
		const input = codes.map(([code, severity]) =>
			entry({ code, severity, pointer: "", message: "An older message." }),
		);
		expect(toEditorDiagnostics(input).map((item) => item.code)).toEqual(
			codes.map(([code]) => code),
		);
		const nullPrototype = Object.assign(Object.create(null), entry());
		expect(toEditorDiagnostics([nullPrototype])).toEqual([
			{
				pointer: "/roles/member/rules/0/where/fact",
				severity: "error",
				code: "UNKNOWN_FACT",
				message: "The fact path is not declared in the fact schema.",
			},
		]);
		for (const pointer of ["", "/", "/a~0b~1c", "/facts/subject.a", `/${"a".repeat(2047)}`])
			expect(toEditorDiagnostics([entry({ pointer })])[0]?.pointer).toBe(pointer);
		expect(toEditorDiagnostics([entry({ message: "m".repeat(160) })])).toHaveLength(1);
		expect(toEditorDiagnostics(Array.from({ length: 128 }, () => entry()))).toHaveLength(128);
	});

	test("rejects malformed input with a fixed TypeError", () => {
		const sparse: unknown[] = new Array(1);
		const extra = Object.assign([entry()], { note: 1 });
		const accessorIndex: unknown[] = [];
		Object.defineProperty(accessorIndex, 0, { get: () => entry(), enumerable: true });
		const hiddenIndex: unknown[] = [];
		Object.defineProperty(hiddenIndex, 0, { value: entry(), enumerable: false });
		const accessor = entry();
		Object.defineProperty(accessor, "message", { get: () => "x", enumerable: true });
		const hidden = entry();
		Object.defineProperty(hidden, "message", { value: "x", enumerable: false });
		const { proxy, revoke } = Proxy.revocable([entry()], {});
		revoke();
		const cases: unknown[] = [
			undefined,
			null,
			"diagnostics",
			{ 0: entry(), length: 1 },
			Array.from({ length: 129 }, () => entry()),
			sparse,
			extra,
			accessorIndex,
			hiddenIndex,
			[null],
			["UNKNOWN_FACT"],
			[[]],
			[new Date(0)],
			[Object.assign(Object.create({ inherited: 1 }), entry())],
			[{ ...entry(), extra: 1 }],
			[{ severity: "error", code: "UNKNOWN_FACT", pointer: "" }],
			[{ ...entry(), [Symbol("x")]: 1 }],
			[accessor],
			[hidden],
			[entry({ code: "NOT_A_CODE" })],
			[entry({ code: 1 })],
			[entry({ code: "toString" })],
			[entry({ severity: "warning" })],
			[entry({ code: "DUPLICATE_RULE", severity: "error" })],
			[entry({ severity: "info" })],
			[entry({ pointer: 1 })],
			[entry({ pointer: "roles" })],
			[entry({ pointer: "/a~2" })],
			[entry({ pointer: "/a~" })],
			[entry({ pointer: `/${"a".repeat(2048)}` })],
			[entry({ message: "" })],
			[entry({ message: "m".repeat(161) })],
			[entry({ message: null })],
			proxy,
			new Proxy([entry()], {
				ownKeys() {
					throw new Error("private trap text");
				},
			}),
			[
				new Proxy(entry(), {
					getOwnPropertyDescriptor() {
						throw new Error("private trap text");
					},
				}),
			],
		];
		for (const input of cases) expectInvalid(input);
	});

	test("never runs getters", () => {
		let calls = 0;
		const accessor = entry();
		Object.defineProperty(accessor, "pointer", {
			get() {
				calls++;
				return "";
			},
			enumerable: true,
		});
		expectInvalid([accessor]);
		expect(calls).toBe(0);
	});
});
