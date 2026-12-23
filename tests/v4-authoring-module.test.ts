import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as builtAuthoring from "../dist/authoring.js";
import * as builtCore from "../dist/index.js";
import * as builtAnalysis from "../dist/internal/authoring-analysis.js";
import * as builtDiagnostics from "../dist/internal/authoring-diagnostics.js";
import * as builtSchema from "../dist/internal/authoring-schema.js";
import * as builtInput from "../dist/internal/input.js";
import * as sourceAuthoring from "../src/authoring";
import * as sourceCore from "../src/index";
import * as sourceAnalysis from "../src/internal/authoring-analysis";
import * as sourceDiagnostics from "../src/internal/authoring-diagnostics";
import * as sourceSchema from "../src/internal/authoring-schema";
import * as sourceInput from "../src/internal/input";
import {
	createModuleCompiler,
	type ModuleDiagnostic,
	type ModuleOrigin,
} from "./authoring-module/compiler";
import fixture from "./authoring-module/module-v1.json";

type Json = Record<string, unknown>;

/** Source and built modules keep separate schema-handle registries, so each set stays together. */
const sourceInternals = {
	...sourceAnalysis,
	...sourceDiagnostics,
	...sourceSchema,
	...sourceInput,
};
const builtInternals = {
	...builtAnalysis,
	...builtDiagnostics,
	...builtSchema,
	...builtInput,
};
const implementations = [
	["source", { internals: sourceInternals, authoring: sourceAuthoring, core: sourceCore }],
	["built", { internals: builtInternals, authoring: builtAuthoring, core: builtCore }],
] as const;

const STAFF = { fact: "subject.staff", operator: "equals", value: true };
const NOT_STAFF = { fact: "subject.staff", operator: "equals", value: false };
const READ = "doc:read";
const AT = "/policy/roles/editor/rules";
const ref = (name: string) => ({ ref: name });
const set = (name: string) => ({ set: name });
const allow = (permission: unknown, where?: unknown): Json => ({
	effect: "allow",
	permission,
	...(where === undefined ? {} : { where }),
});
const editor = (rules: unknown[]) => ({ editor: { scope: "doc", rules } });
const policyOf = (roles: Json, actions: readonly string[] = ["read", "write"]) => ({
	resources: { doc: { actions } },
	roles,
});
const envelope = (parts: Json = {}): Json => ({
	format: "rolebook-module",
	version: 1,
	conditions: {},
	permissionSets: {},
	policy: policyOf(editor([allow(READ)])),
	...parts,
});
const range = (count: number) => Array.from({ length: count }, (_, index) => index);
const named = <T>(prefix: string, values: readonly T[]) =>
	Object.fromEntries(
		values.map((value, index) => [`${prefix}${String(index).padStart(3, "0")}`, value]),
	);
/** `count` nested arrays. */
const nested = (count: number): unknown[] => (count === 0 ? [] : [nested(count - 1)]);
const nots = (count: number, inner: unknown): unknown =>
	count === 0 ? inner : { not: nots(count - 1, inner) };
/** The number of values the policy snapshot visits. */
const nodeCount = (value: unknown): number =>
	value === null || typeof value !== "object"
		? 1
		: Object.values(value).reduce((sum: number, child) => sum + nodeCount(child), 1);

function expectDeepFrozen(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	expect(Object.isFrozen(value)).toBe(true);
	for (const child of Object.values(value)) expectDeepFrozen(child);
}

for (const [label, rolebook] of implementations) {
	const { internals, authoring, core } = rolebook;
	const { compilePolicyModule, createOriginIndex } = createModuleCompiler(internals);
	const schema = authoring.defineFactSchema(fixture.schema);
	const compile = (input: unknown) => compilePolicyModule(input, schema);
	const summary = (diagnostics: readonly ModuleDiagnostic[]) =>
		diagnostics.map(({ code, pointer, usePointer }) =>
			usePointer === undefined ? [code, pointer] : [code, pointer, usePointer],
		);
	/** The findings of a module that must be refused. */
	const refused = (input: unknown) => {
		const result = compile(input);
		expect(result.ok).toBe(false);
		expect(Object.keys(result)).toEqual(["ok", "diagnostics", "truncated"]);
		expectDeepFrozen(result);
		return summary(result.diagnostics);
	};
	const accepted = (input: unknown) => {
		const result = compile(input);
		if (!result.ok) throw new Error(JSON.stringify(result.diagnostics.slice(0, 3)));
		return result;
	};
	const canonicalValue = (value: unknown) => core.canonicalValueJson(value);
	const canonical = (policy: unknown) => core.canonicalPolicyJson(policy as never);
	const rulesOf = (input: unknown, role = "editor") => {
		const roles = accepted(input).policy.roles as Readonly<
			Record<string, { readonly rules: readonly unknown[] }>
		>;
		return JSON.parse(JSON.stringify(roles[role]?.rules)) as Json[];
	};

	describe(`compilePolicyModule (${label})`, () => {
		describe("conversion", () => {
			const { module, policy, origins } = fixture.conversion;

			test("the documented example equals two handwritten rules", () => {
				const result = accepted(module);
				expect(canonical(result.policy)).toBe(canonical(policy));
				expect(result.policy).toEqual(core.definePolicy(policy as never) as never);
				expect(result.diagnostics).toEqual([]);
				expect(result.truncated).toBe(false);
				expect(result.origins).toEqual(origins);
				expect(Object.keys(result)).toEqual([
					"ok",
					"policy",
					"diagnostics",
					"truncated",
					"origins",
				]);
			});

			test("check, enforce and explain match for staff true, false and absent", () => {
				const converted = accepted(module).policy;
				const handwritten = core.definePolicy(policy as never);
				const resource = core.trustedResource({ type: "doc", id: "d1" });
				const outcome = (run: () => unknown) => {
					try {
						return { returned: run() };
					} catch (error) {
						const { name, message, decision } = error as Error & { decision?: unknown };
						return { name, message, decision };
					}
				};
				const codes: unknown[] = [];
				for (const attributes of [{ staff: true }, { staff: false }, {}])
					for (const permission of ["doc:read", "doc:write"]) {
						const subject = { type: "user", id: "u1", attributes };
						const request = {
							subject,
							assignments: [
								{
									subject: { type: "user", id: "u1" },
									role: "editor",
									scope: { resource: resource.ref, appliesTo: "self" },
								},
							],
							permission,
							resource,
						};
						for (const operation of ["check", "enforce", "explain"] as const) {
							const run = (target: unknown) =>
								outcome(() => core[operation](target as never, request as never));
							expect(run(converted)).toEqual(run(handwritten));
						}
						codes.push(core.check(converted as never, request as never).code);
					}
				expect(codes).toEqual([
					"ALLOWED",
					"ALLOWED",
					"NOT_GRANTED",
					"NOT_GRANTED",
					"NOT_GRANTED",
					"NOT_GRANTED",
				]);
			});

			test("a module without references keeps the canonical bytes, legacy names included", () => {
				const legacy = {
					version: "v7",
					resources: { "doc.v1": { actions: ["read.all", "write"] } },
					roles: {
						"editor.v1": {
							scope: "doc.v1",
							rules: [
								allow("doc.v1:*", { none: [STAFF, { not: NOT_STAFF }] }),
								{ effect: "deny", permission: "doc.v1:read.all", fields: ["a.*", "b"] },
							],
						},
					},
				};
				const result = accepted(envelope({ policy: legacy }));
				expect(canonical(result.policy)).toBe(canonical(legacy));
				expect(result.policy.version).toBe("v7");
			});

			test("a set keeps listed order, position, effect, fields and duplicates", () => {
				const input = envelope({
					conditions: { staff: STAFF },
					permissionSets: { edit: ["doc:write", "doc:read"] },
					policy: policyOf(
						editor([
							allow("doc:read"),
							{
								effect: "deny",
								permission: set("edit"),
								fields: ["b", "a.*"],
								where: ref("staff"),
							},
							allow("doc:read"),
							allow(set("edit")),
						]),
					),
				});
				const denied = { effect: "deny", fields: ["b", "a.*"], where: STAFF };
				expect(rulesOf(input)).toEqual([
					allow("doc:read"),
					{ ...denied, permission: "doc:write" },
					{ ...denied, permission: "doc:read" },
					allow("doc:read"),
					allow("doc:write"),
					allow("doc:read"),
				]);
				expect(summary(accepted(input).diagnostics)).toEqual([
					["DUPLICATE_RULE", `${AT}/2`],
					["DUPLICATE_RULE", `${AT}/3`],
				]);
			});

			test("role order and inheritance are unchanged", () => {
				const input = envelope({
					permissionSets: { edit: ["doc:read", "doc:write"] },
					policy: policyOf({
						writer: { scope: "doc", inherits: ["base"], rules: [allow(set("edit"))] },
						base: { scope: "doc", rules: [{ effect: "deny", permission: set("edit") }] },
					}),
				});
				const { roles } = accepted(input).policy as unknown as { roles: Record<string, Json> };
				expect(Object.keys(roles)).toEqual(["writer", "base"]);
				expect(roles.writer?.inherits).toEqual(["base"]);
				expect(rulesOf(input, "base")).toEqual([
					{ effect: "deny", permission: "doc:read" },
					{ effect: "deny", permission: "doc:write" },
				]);
			});

			test("references expand below every logical operator and inside definitions", () => {
				const input = envelope({
					conditions: {
						staff: STAFF,
						alias: ref("staff"),
						mixed: { all: [ref("alias"), { any: [ref("staff"), NOT_STAFF] }] },
					},
					policy: policyOf(editor([allow(READ, { none: [{ not: ref("mixed") }, ref("staff")] })])),
				});
				expect(rulesOf(input)).toEqual([
					allow(READ, {
						none: [{ not: { all: [STAFF, { any: [STAFF, NOT_STAFF] }] } }, STAFF],
					}),
				]);
			});

			test("objects that look like references stay data in a comparison value", () => {
				const leaves = [
					{ fact: "subject.staff", operator: "equals", value: { ref: "staff" } },
					{
						fact: "subject.staff",
						operator: "oneOf",
						value: [{ ref: "nowhere" }, { set: "edit" }],
					},
					{ fact: "subject.staff", operator: "equals", value: { all: [{ ref: 1, extra: true }] } },
				];
				const input = envelope({
					conditions: { literal: leaves[0] },
					policy: policyOf(editor([allow(READ, { any: [ref("literal"), leaves[1], leaves[2]] })])),
				});
				expect(rulesOf(input)).toEqual([allow(READ, { any: leaves })]);
			});

			test("output is deeply frozen and does not follow later input changes", () => {
				const input = structuredClone(module);
				const result = accepted(input);
				const before = JSON.stringify(result);
				input.conditions.staff.value = false;
				input.permissionSets.edit.push("doc:delete");
				input.policy.roles.editor.rules.length = 0;
				expect(JSON.stringify(result)).toBe(before);
				expectDeepFrozen(result);
			});
		});

		describe("shape", () => {
			test("a forged schema is reported alone, before a malformed envelope", () => {
				for (const forged of [fixture.schema, { ...schema }, null, undefined]) {
					const result = compilePolicyModule({ nothing: true }, forged as never);
					expect(result).toEqual({
						ok: false,
						diagnostics: [
							{
								severity: "error",
								code: "INVALID_SCHEMA",
								pointer: "",
								message: "The fact schema is invalid.",
							},
						],
						truncated: false,
					});
					expectDeepFrozen(result);
				}
			});

			test("messages are fixed", () => {
				const only = (input: unknown) => compile(input).diagnostics[0];
				const error = (code: string, pointer: string, message: string) => ({
					severity: "error",
					code,
					pointer,
					message,
				});
				expect(only(null) as unknown).toEqual(
					error("MODULE_SHAPE", "", "The module shape is invalid."),
				);
				expect(
					only(envelope({ policy: policyOf(editor([allow(READ, ref("x"))])) })) as unknown,
				).toEqual(error("REFERENCE", `${AT}/0/where`, "The reference is undefined."));
				expect(only(envelope({ conditions: { a: ref("a") } })) as unknown).toEqual(
					error("CYCLE", "/conditions/a", "The reference graph contains a cycle."),
				);
				expect(only(envelope({ conditions: { a: STAFF } })) as unknown).toEqual(
					error("UNUSED", "/conditions/a", "The definition is unused."),
				);
				expect(
					only(envelope({ policy: policyOf(editor([allow(READ, nots(17, STAFF))])) })) as unknown,
				).toEqual(
					error(
						"EXPANSION_LIMIT",
						`${AT}/0/where${"/not".repeat(17)}`,
						"The expanded policy exceeds a limit.",
					),
				);
			});

			test("wrong format, wrong version and wrong keys are reported at each key", () => {
				expect(refused(envelope({ version: 2 }))).toEqual([["MODULE_SHAPE", "/version"]]);
				expect(refused(envelope({ version: "1" }))).toEqual([["MODULE_SHAPE", "/version"]]);
				expect(refused(envelope({ format: "module" }))).toEqual([["MODULE_SHAPE", "/format"]]);
				const { conditions: _conditions, policy: _policy, ...rest } = envelope({ zeta: 1, B: 1 });
				expect(refused(rest)).toEqual([
					["MODULE_SHAPE", "/B"],
					["MODULE_SHAPE", "/conditions"],
					["MODULE_SHAPE", "/policy"],
					["MODULE_SHAPE", "/zeta"],
				]);
				expect(refused(envelope({ conditions: [], permissionSets: 1 }))).toEqual([
					["MODULE_SHAPE", "/conditions"],
					["MODULE_SHAPE", "/permissionSets"],
				]);
				for (const input of [undefined, null, 1, "module", [], () => 1, new Date(0)])
					expect(refused(input)).toEqual([["MODULE_SHAPE", ""]]);
			});

			test("dotted definition and reference names are refused", () => {
				expect(
					refused(
						envelope({
							conditions: { "a.b": ref("c.d") },
							permissionSets: { "e.f": [], g: [READ] },
							policy: policyOf(editor([allow(set("e.f"), ref("a.b"))])),
						}),
					),
				).toEqual([
					// The entry's bad name and bad body share a pointer and are reported once.
					["MODULE_SHAPE", "/conditions/a.b"],
					["MODULE_SHAPE", "/permissionSets/e.f"],
					["MODULE_SHAPE", `${AT}/0/permission`],
					["MODULE_SHAPE", `${AT}/0/where`],
				]);
			});

			test("a marked object needs exactly one key and a valid name", () => {
				for (const bad of [
					{ ref: "staff", extra: 1 },
					{ ref: "staff", all: [STAFF] },
					{ ref: 1 },
					{ ref: "" },
					{ ref: "constructor" },
				])
					expect(
						refused(
							envelope({
								conditions: { staff: STAFF },
								policy: policyOf(editor([allow(READ, { all: [STAFF, { not: bad }] })])),
							}),
						),
					).toEqual([["MODULE_SHAPE", `${AT}/0/where/all/1/not`]]);
				for (const bad of [{ set: "edit", extra: 1 }, { set: ["edit"] }])
					expect(refused(envelope({ policy: policyOf(editor([allow(bad)])) }))).toEqual([
						["MODULE_SHAPE", `${AT}/0/permission`],
					]);
			});

			test("permission lists hold 1 to 64 unique concrete permissions", () => {
				const shape = (list: unknown) =>
					refused(
						envelope({
							permissionSets: { s: list },
							policy: policyOf(editor([allow(set("s"))])),
						}),
					);
				for (const list of [[], READ, null, range(65).map((index) => `doc:a${index}`)])
					expect(shape(list)).toEqual([["MODULE_SHAPE", "/permissionSets/s"]]);
				expect(shape([READ, "doc:*", READ, "doc", { set: "s" }, 1])).toEqual(
					[1, 2, 3, 4, 5].map((index) => ["MODULE_SHAPE", `/permissionSets/s/${index}`]),
				);
				const actions = range(64).map((index) => `a${index}`);
				expect(
					rulesOf(
						envelope({
							permissionSets: { s: actions.map((action) => `doc:${action}`) },
							policy: policyOf(editor([allow(set("s"))]), actions),
						}),
					),
				).toHaveLength(64);
			});

			test("accessors are never read and hostile objects never throw", () => {
				let reads = 0;
				const trap = (target: object, key: string) =>
					Object.defineProperty(target, key, {
						enumerable: true,
						get() {
							reads++;
							return "rolebook-module";
						},
					});
				expect(refused(trap(envelope(), "format"))).toEqual([["MODULE_SHAPE", ""]]);
				expect(
					refused(envelope({ conditions: { staff: trap({ operator: "exists" }, "fact") } })),
				).toEqual([["MODULE_SHAPE", "/conditions/staff"]]);
				expect(
					refused(envelope({ policy: policyOf(editor([allow(READ), trap([], "0")])) })),
				).toEqual([["MODULE_SHAPE", `${AT}/1`]]);
				expect(reads).toBe(0);

				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				expect(refused(proxy)).toEqual([["MODULE_SHAPE", ""]]);
				const throwing = new Proxy(
					{},
					{
						getPrototypeOf() {
							throw "private trap text";
						},
					},
				);
				expect(refused(throwing)).toEqual([["MODULE_SHAPE", ""]]);
				const cyclic: Json = envelope();
				cyclic.conditions = cyclic;
				expect(refused(cyclic)).toEqual([["MODULE_SHAPE", "/conditions"]]);
				expect(refused(envelope({ conditions: { a: nested(60) } }))[0]?.[0]).toBe("MODULE_SHAPE");
				expect(refused(envelope({ conditions: { constructor: STAFF } }))).toEqual([
					["MODULE_SHAPE", "/conditions"],
				]);
			});
		});

		describe("references", () => {
			test("dangling references and cycles are found everywhere, unused definitions included", () => {
				expect(
					refused(
						envelope({
							conditions: {
								a: { all: [ref("b"), ref("missing")] },
								b: { not: ref("a") },
								self: ref("self"),
							},
							policy: policyOf({
								z: { scope: "doc", rules: [allow(set("gone"), { any: [STAFF, ref("absent")] })] },
								editor: { scope: "doc", rules: [allow(READ, ref("none"))] },
							}),
						}),
					),
				).toEqual([
					["CYCLE", "/conditions/b/not"],
					["REFERENCE", "/conditions/a/all/1"],
					["CYCLE", "/conditions/self"],
					["REFERENCE", `${AT}/0/where`],
					["REFERENCE", "/policy/roles/z/rules/0/permission"],
					["REFERENCE", "/policy/roles/z/rules/0/where/any/1"],
				]);
			});

			test("names of inherited object members do not resolve", () => {
				expect(
					refused(envelope({ policy: policyOf(editor([allow(set("toString"), ref("valueOf"))])) })),
				).toEqual([
					["REFERENCE", `${AT}/0/permission`],
					["REFERENCE", `${AT}/0/where`],
				]);
			});

			test("definitions no rule reaches are refused", () => {
				expect(
					refused(
						envelope({
							conditions: { used: ref("inner"), inner: STAFF, chain: ref("tail"), tail: STAFF },
							permissionSets: { spare: [READ], edit: [READ] },
							policy: policyOf(editor([allow(set("edit"), ref("used"))])),
						}),
					),
				).toEqual([
					["UNUSED", "/conditions/chain"],
					["UNUSED", "/conditions/tail"],
					["UNUSED", "/permissionSets/spare"],
				]);
			});

			test("a reference below a malformed logical condition does not count as a use", () => {
				const input = (...rules: Json[]) =>
					envelope({ conditions: { staff: STAFF }, policy: policyOf(editor(rules)) });
				const malformed = (name: string) => allow(READ, { all: [ref(name)], extra: true });
				expect(refused(input(malformed("staff")))).toEqual([["UNUSED", "/conditions/staff"]]);
				// Used elsewhere, the definition is fine and Core reports the malformed condition.
				expect(refused(input(malformed("staff"), allow(READ, ref("staff"))))).toEqual([
					["INVALID_POLICY", ""],
				]);
				expect(refused(input(malformed("missing"), allow(READ, ref("staff"))))).toEqual([
					["INVALID_POLICY", ""],
				]);
			});

			test("only the first failing phase reports", () => {
				const everything = {
					conditions: { bad: ref("missing"), unused: STAFF },
					policy: policyOf(editor([allow("nothing", nots(17, STAFF))])),
				};
				expect(refused(envelope({ ...everything, version: 2 }))).toEqual([
					["MODULE_SHAPE", "/version"],
				]);
				expect(refused(envelope(everything))).toEqual([["REFERENCE", "/conditions/bad"]]);
				expect(refused(envelope({ ...everything, conditions: { unused: STAFF } }))).toEqual([
					["UNUSED", "/conditions/unused"],
				]);
				expect(refused(envelope({ ...everything, conditions: {} }))[0]?.[0]).toBe(
					"EXPANSION_LIMIT",
				);
			});
		});

		describe("expansion limits", () => {
			const limit = (input: unknown) => {
				const found = refused(input);
				expect(found).toHaveLength(1);
				expect(found[0]?.[0]).toBe("EXPANSION_LIMIT");
				return found[0]?.[1];
			};

			test("128 definitions", () => {
				const definitions = (conditions: number, sets: number) =>
					envelope({
						conditions: named(
							"c",
							range(conditions)
								.fill(0)
								.map(() => STAFF),
						),
						permissionSets: named(
							"s",
							range(sets).map(() => [READ]),
						),
						policy: policyOf(
							editor([
								...Object.keys(named("s", range(sets))).map((name) => allow(set(name))),
								allow(READ, { any: Object.keys(named("c", range(conditions))).map(ref) }),
							]),
						),
					});
				accepted(definitions(100, 28));
				accepted(definitions(128, 0));
				expect(limit(definitions(100, 29))).toBe("/permissionSets");
				expect(limit(definitions(129, 0))).toBe("/conditions");
				expect(limit(definitions(0, 129))).toBe("/permissionSets");
				// One map of 130 is past the snapshot's key bound, so capture refuses it first.
				expect(refused(definitions(130, 0))).toEqual([["MODULE_SHAPE", "/conditions"]]);
				expect(refused(definitions(0, 130))).toEqual([["MODULE_SHAPE", "/permissionSets"]]);
			});

			test("256 written references", () => {
				const uses = (inDefinition: number, inRules: number) =>
					envelope({
						conditions: {
							staff: STAFF,
							group: { any: range(inDefinition).map(() => ref("staff")) },
						},
						policy: policyOf(
							editor([
								allow(READ, ref("group")),
								allow(READ, { any: range(inRules).map(() => ref("staff")) }),
							]),
						),
					});
				accepted(uses(128, 127));
				expect(limit(uses(128, 128))).toBe(`${AT}/1/where/any/127`);
			});

			test("16 reference hops, through aliases and shared suffixes", () => {
				const chain = (length: number) => ({
					...named("c", [
						...range(length - 1).map((index) => ref(`c${String(index + 1).padStart(3, "0")}`)),
						STAFF,
					]),
				});
				const uses = (length: number) =>
					envelope({
						conditions: chain(length),
						// The suffix is costed on its own before the longer path reaches it.
						policy: policyOf(editor([allow(READ, ref("c001")), allow(READ, ref("c000"))])),
					});
				expect(rulesOf(uses(16))[1]).toEqual(allow(READ, STAFF));
				expect(limit(uses(17))).toBe(`${AT}/1/where`);
				expect(limit(uses(18))).toBe("/conditions/c000");
			});

			test("condition depth 16", () => {
				const depth = (outer: number, inner: number) =>
					envelope({
						conditions: { deep: nots(inner, STAFF), alias: ref("deep") },
						policy: policyOf(editor([allow(READ, nots(outer, ref("alias")))])),
					});
				expect(rulesOf(depth(8, 8))).toEqual([allow(READ, nots(16, STAFF))]);
				expect(limit(depth(9, 8))).toBe(`${AT}/0/where${"/not".repeat(9)}`);
				expect(limit(depth(0, 17))).toBe(`/conditions/deep${"/not".repeat(17)}`);
				accepted(envelope({ policy: policyOf(editor([allow(READ, nots(16, STAFF))])) }));
			});

			test("256 condition nodes per rule", () => {
				const nodes = (leaves: number, references: number) =>
					envelope({
						conditions: { many: { any: range(leaves).map(() => STAFF) } },
						policy: policyOf(
							editor([allow(READ, { all: range(references).map(() => ref("many")) }), allow(READ)]),
						),
					});
				// One `all`, then per reference one `any` and its leaves.
				accepted(nodes(50, 5));
				expect(rulesOf(nodes(254, 1))).toHaveLength(2);
				expect(limit(nodes(255, 1))).toBe(`${AT}/0/where/all/0`);
				expect(limit(nodes(51, 5))).toBe(`${AT}/0/where/all/4`);
				expect(
					limit(
						envelope({
							policy: policyOf(editor([allow(READ, { any: range(256).map(() => STAFF) })])),
						}),
					),
				).toBe(`${AT}/0/where/any/255`);
			});

			test("a diamond that doubles is charged at every occurrence", () => {
				const diamond = (levels: number) =>
					envelope({
						conditions: Object.fromEntries(
							range(levels).map((level) => [
								`d${level}`,
								level === 0 ? STAFF : { all: [ref(`d${level - 1}`), ref(`d${level - 1}`)] },
							]),
						),
						policy: policyOf(editor([allow(READ, ref(`d${levels - 1}`))])),
					});
				accepted(diamond(8));
				// d8 needs 511 nodes: the first half fits and the second does not.
				expect(limit(diamond(9))).toBe("/conditions/d8/all/1");
				expect(limit(diamond(16))).toBe("/conditions/d8/all/1");
			});

			const actions = range(64).map((index) => `a${index}`);
			const every = { every: actions.map((action) => `doc:${action}`), pair: ["doc:a0", "doc:a1"] };
			const sized = (roles: Json, extra: Json = {}) =>
				envelope({ permissionSets: every, policy: policyOf(roles, actions), ...extra });
			const full = { scope: "doc", rules: range(4).map(() => allow(set("every"))) };

			test("256 rules per role", () => {
				const role = (rules: unknown[]) => sized(editor(rules));
				const filler = [...full.rules.slice(1), allow(set("pair"))];
				const literal = (count: number) => range(count).map(() => allow("doc:a0"));
				expect(rulesOf(role([...filler, ...literal(62)]))).toHaveLength(256);
				expect(limit(role([...filler, ...literal(63)]))).toBe(AT);
				expect(limit(role([...filler, ...literal(61), allow(set("pair"))]))).toBe(
					`${AT}/65/permission`,
				);
			});

			test("4096 direct rules", () => {
				const roles = named(
					"r",
					range(16).map(() => full),
				);
				const { every: all } = every;
				const only = { permissionSets: { every: all } };
				const { policy } = accepted(sized(roles, only));
				const lists = Object.values(policy.roles) as { readonly rules: readonly unknown[] }[];
				expect(lists.reduce((sum, role) => sum + role.rules.length, 0)).toBe(4096);
				const last = (permission: unknown) =>
					sized({ ...roles, last: { scope: "doc", rules: [allow(permission)] } }, only);
				expect(limit(last("doc:a0"))).toBe("/policy/roles/last/rules");
				expect(limit(last(set("every")))).toBe("/policy/roles/last/rules/0/permission");
			});

			/** 463 snapshot nodes in one condition: a logical node and leaves with long literals. */
			const heavy = {
				any: range(5).map((index) => ({
					fact: "subject.staff",
					operator: "oneOf",
					value: range(88).map((value) => value + index),
				})),
			};
			const fields = (count: number) => range(count).map((index) => `f${index}`);

			/** A module whose expansion has 32,768 nodes and `more`, and its last rule's leaf count. */
			const brimming = (more = 0) => {
				const heavyNodes = nodeCount(heavy);
				const input = (tail: Json) =>
					sized(
						{
							a: { scope: "doc", rules: [allow(set("every"), ref("heavy"))] },
							b: { scope: "doc", rules: [allow("doc:a0"), tail] },
						},
						{ conditions: { heavy }, permissionSets: { every: every.every } },
					);
				const base = nodeCount(accepted(input(allow("doc:a1"))).policy);
				expect(base).toBeGreaterThan(64 * heavyNodes);
				// Pad the last rule with a condition of its own until the policy is exactly full.
				const room = 32_768 - base;
				const leaf = (size: number) => ({
					fact: "subject.staff",
					operator: "oneOf",
					value: range(size),
				});
				const leaves = Math.ceil((room - 2) / 128);
				const literals = room - 2 - leaves * 4;
				const sizes = range(leaves).map(
					(index) => Math.floor(literals / leaves) + (index < literals % leaves ? 1 : 0),
				);
				const where = { any: sizes.map((size, index) => leaf(size + (index ? 0 : more))) };
				return { module: input(allow("doc:a1", where)), leaves };
			};
			/** The same 32,768 nodes written out as a 1.x policy. */
			const brimmingPolicy = () =>
				JSON.parse(JSON.stringify(accepted(brimming().module).policy)) as {
					roles: Record<"a" | "b", { rules: Json[] }>;
				};

			test("the policy snapshot's node limit, at and one past it", () => {
				const { module, leaves } = brimming();
				expect(nodeCount(accepted(module).policy)).toBe(32_768);
				expect(limit(brimming(1).module)).toBe(`/policy/roles/b/rules/1/where/any/${leaves - 1}`);
			});

			test("wrapping a policy of 32,768 nodes in a module does not refuse it", () => {
				const policy = brimmingPolicy();
				expect(nodeCount(policy)).toBe(32_768);
				expect(authoring.compilePolicy(policy, schema).ok).toBe(true);
				expect(canonical(accepted(envelope({ policy })).policy)).toBe(canonical(policy));

				// The same expansion, written with more nodes than the policy and envelope hold.
				const shared = structuredClone(policy);
				const [first, last] = shared.roles.b.rules as [Json, Json];
				const { where } = last;
				first.permission = set("first");
				last.permission = set("last");
				last.where = ref("last");
				const input = envelope({
					conditions: { last: where },
					permissionSets: { first: ["doc:a0"], last: ["doc:a1"] },
					policy: shared,
				});
				expect(nodeCount(input)).toBeGreaterThan(32_768 + 5);
				expect(canonical(accepted(input).policy)).toBe(canonical(policy));
			});

			test("capture stops at its own bound, past anything the limits allow", () => {
				const bound = 32_768 + 5 + 128 * 65 + 256 * 2 + 4096;
				const written = (count: number) => {
					const parts = (last: number) =>
						envelope({
							policy: { version: [...range(11).map(() => range(4000)), range(last)] },
						});
					return parts(count - nodeCount(parts(0)));
				};
				expect(nodeCount(written(bound))).toBe(bound);
				expect(limit(written(bound))).toBe("/policy/version");
				expect(refused(written(bound + 1))[0]?.[0]).toBe("MODULE_SHAPE");
			});

			/** A value of exactly `count` nodes that no policy position accepts. */
			const junk = (count: number): unknown => {
				const rows = Math.floor((count - 1) / 4000);
				const rest = count - 1 - rows * 4000;
				return [...range(rows).map(() => Array(3999).fill(null)), ...Array(rest).fill(null)];
			};
			const resources = { doc: { actions: ["read", "write"] } };
			const ruleWith = (rule: unknown) => ({ resources, roles: editor([rule]) });
			const malformed: [string, string, (value: unknown) => unknown][] = [
				["the policy", "/policy", (value) => value],
				["resources", "/policy/resources", (value) => ({ roles: {}, resources: value })],
				["an unknown policy key", "/policy/foo", (value) => ({ resources, foo: value })],
				["roles", "/policy/roles", (value) => ({ resources, roles: value })],
				["a role", "/policy/roles/editor", (value) => ({ resources, roles: { editor: value } })],
				[
					"a role key",
					"/policy/roles/editor/inherits",
					(value) => ({ resources, roles: { editor: { scope: "doc", inherits: value } } }),
				],
				[
					"rules",
					AT,
					(value) => ({ resources, roles: { editor: { scope: "doc", rules: { value } } } }),
				],
				["a rule", `${AT}/0`, ruleWith],
				["a permission", `${AT}/0`, (value) => ruleWith({ effect: "allow", permission: value })],
				["a condition", `${AT}/0/where`, (value) => ruleWith(allow(READ, value))],
				["a logical value", `${AT}/0/where`, (value) => ruleWith(allow(READ, { all: { value } }))],
				["an operand", `${AT}/0/where`, (value) => ruleWith(allow(READ, { ...STAFF, value }))],
			];
			for (const [name, pointer, place] of malformed)
				test(`malformed data in ${name} is costed before the policy is compiled`, () => {
					let analyzed = 0;
					const counting = createModuleCompiler({
						...internals,
						analyze(input, handle) {
							analyzed++;
							return internals.analyze(input, handle);
						},
					});
					const found = (nodes: number) => {
						// `junk(1)` is the empty array, one node.
						const policy = place(junk(nodes - nodeCount(place(junk(1))) + 1));
						expect(nodeCount(policy)).toBe(nodes);
						const result = counting.compilePolicyModule(envelope({ policy }), schema);
						expect(result.ok).toBe(false);
						return summary(result.diagnostics);
					};
					expect(found(32_769)).toEqual([["EXPANSION_LIMIT", pointer]]);
					expect(analyzed).toBe(0);
					expect(found(32_768)).toEqual([["INVALID_POLICY", ""]]);
					expect(analyzed).toBe(1);
				});

			/** 257 condition nodes, so the last leaf is one too many. */
			const crowded = { any: [ref("staff"), ...range(255).map(() => STAFF)] };
			const plainRules = (count: number) => range(count).map(() => allow("doc:a0"));

			test("a condition limit in a copy that fits comes before the rule count", () => {
				const role = (count: number) =>
					sized(editor([...plainRules(count), allow(set("pair"), crowded)]), {
						conditions: { staff: STAFF },
						permissionSets: { pair: every.pair },
					});
				for (const count of [254, 255])
					expect(limit(role(count))).toBe(`${AT}/${count}/where/any/255`);
				// No copy fits, so there is no condition to charge.
				expect(limit(role(256))).toBe(`${AT}/256/permission`);

				const total = (count: number) =>
					sized(
						{
							...named(
								"r",
								range(15).map(() => full),
							),
							s: { scope: "doc", rules: plainRules(100) },
							t: { scope: "doc", rules: [...plainRules(count), allow(set("pair"), crowded)] },
						},
						{ conditions: { staff: STAFF } },
					);
				expect(limit(total(155))).toBe("/policy/roles/t/rules/155/where/any/255");
				expect(limit(total(156))).toBe("/policy/roles/t/rules/156/permission");
			});

			test("the snapshot limit counts only the copies that fit the rule count", () => {
				const role = (count: number, where: unknown) =>
					sized(
						editor([
							allow(set("every"), ref("heavy")),
							...plainRules(count),
							allow(set("every"), where),
						]),
						{ conditions: { heavy }, permissionSets: { every: every.every } },
					);
				// Twelve copies fit the role and pass the snapshot limit; four copies pass neither.
				expect(limit(role(180, ref("heavy")))).toBe(`${AT}/181/where`);
				expect(limit(role(188, ref("heavy")))).toBe(`${AT}/189/permission`);
				expect(limit(role(180, heavy))).toBe(`${AT}/181/permission`);
			});

			test("within one copy the first limit passed is the one reported", () => {
				const wide = { fact: "subject.staff", operator: "oneOf", value: range(4000) };
				const after = (rule: Json) =>
					sized(
						{
							a: { scope: "doc", rules: [allow(set("every"), ref("heavy"))] },
							b: { scope: "doc", rules: [rule] },
						},
						{ conditions: { heavy, staff: STAFF }, permissionSets: { every: every.every } },
					);
				const rule = "/policy/roles/b/rules/0";
				const wideFirst = { any: [ref("staff"), wide, ...range(255).map(() => STAFF)] };
				expect(limit(after(allow("doc:a0", crowded)))).toBe(`${rule}/where/any/255`);
				expect(limit(after(allow("doc:a0", wideFirst)))).toBe(`${rule}/where/any/1`);
				expect(limit(after(allow(set("every"), wideFirst)))).toBe(`${rule}/permission`);
			});

			test("cost follows written role order, unlike the reference count", () => {
				const role = (where: unknown) => ({ scope: "doc", rules: [allow("doc:a0", where)] });
				const input = (roles: Json) =>
					envelope({ conditions: { staff: STAFF }, policy: policyOf(roles, actions) });
				const a = role(crowded);
				const z = role(crowded);
				expect(limit(input({ a, z }))).toBe("/policy/roles/a/rules/0/where/any/255");
				expect(limit(input({ z, a }))).toBe("/policy/roles/z/rules/0/where/any/255");

				const uses = (count: number) => role({ any: range(count).map(() => ref("staff")) });
				for (const roles of [
					{ a: uses(129), z: uses(128) },
					{ z: uses(128), a: uses(129) },
				])
					expect(limit(input(roles))).toBe("/policy/roles/z/rules/0/where/any/127");
			});

			test("a node overflow is reported at the reference, set, rule or key that causes it", () => {
				const over = (roles: Json, extra: Json = {}) => limit(sized(roles, extra));
				const sets = { permissionSets: { every: every.every } };
				const conditions = { heavy, light: STAFF };
				const twice = { any: [ref("light"), ref("heavy")] };
				const rules = range(2).map(() => allow(set("every"), twice));
				expect(over(editor(rules), { ...sets, conditions })).toBe(`${AT}/1/where/any/1`);
				// Without a condition reference, the set is what repeats the rule.
				expect(over(editor([allow(set("every"), heavy), allow(set("every"), heavy)]), sets)).toBe(
					`${AT}/1/permission`,
				);
				const wide = { ...allow(set("every")), fields: fields(64) };
				expect(
					over(
						named(
							"r",
							range(9).map(() => ({ scope: "doc", rules: [wide] })),
						),
						sets,
					),
				).toBe("/policy/roles/r007/rules/0/permission");
				// Each of these starts with a role that leaves room for less than 4000 more nodes.
				const filled = (tail: Json) => ({
					...sized(
						{
							a: { scope: "doc", rules: [allow(set("every"), ref("heavy"))] },
							...tail,
						},
						{ ...sets, conditions: { heavy } },
					),
				});
				const literalRole = {
					scope: "doc",
					rules: [{ ...allow("doc:a0"), fields: fields(64) }],
				};
				const size = nodeCount(literalRole);
				const room = 32_768 - nodeCount(accepted(filled({})).policy);
				const roles = named(
					"z",
					range(64).map(() => literalRole),
				);
				const part = ["", "/scope", "/rules"][room % size] ?? "/rules/0";
				const name = Object.keys(roles)[Math.floor(room / size)];
				expect(limit(filled(roles))).toBe(`/policy/roles/${name}${part}`);
				const reordered = filled({});
				const { roles: first, resources } = reordered.policy as Json;
				expect(
					limit({ ...reordered, policy: { roles: first, resources, version: range(4000) } }),
				).toBe("/policy/version");
				expect(limit(filled({ bad: range(4000) }))).toBe("/policy/roles/bad");
				expect(limit(filled({ bad: { scope: "doc", rules: { all: range(4000) } } }))).toBe(
					"/policy/roles/bad/rules",
				);
				expect(limit(filled({ bad: { scope: "doc", rules: [range(4000)] } }))).toBe(
					"/policy/roles/bad/rules/0",
				);
			});

			test("the policy snapshot's depth limit", () => {
				const deep = (levels: number, literal: number) =>
					envelope({
						conditions: {
							leaf: { fact: "subject.staff", operator: "equals", value: nested(literal) },
						},
						policy: policyOf(
							editor([
								allow(
									READ,
									range(levels).reduce((inner: unknown) => ({ all: [inner] }), ref("leaf")),
								),
							]),
						),
					});
				accepted(deep(16, 16));
				expect(limit(deep(16, 17))).toBe(`${AT}/0/where${"/all/0".repeat(16)}`);
				// Within the snapshot's depth, a literal that is too deep stays an ordinary policy fault.
				expect(refused(deep(15, 17))).toEqual([["INVALID_POLICY", ""]]);
			});

			test("a policy of denials past a limit is refused, not returned", () => {
				const deny = { effect: "deny", permission: set("every") };
				expect(
					limit(
						sized(editor(range(5).map(() => deny)), { permissionSets: { every: every.every } }),
					),
				).toBe(`${AT}/4/permission`);
			});
		});

		describe("compiler diagnostics", () => {
			const PUBLISHED = { fact: "resource.published", operator: "equals", value: true };

			test("the documented mapping fixture", () => {
				const { module, diagnostics, compilerDiagnostics } = fixture.mapping;
				const result = compile(module);
				expect(result as unknown).toEqual({ ok: false, diagnostics, truncated: false });
				const { visible, published } = module.conditions;
				const where = { any: [visible.any[0], published] };
				const expanded = policyOf(editor([allow("doc:read", where), allow("doc:write", where)]));
				expect(authoring.analyzePolicy(expanded, schema).diagnostics as unknown).toEqual(
					compilerDiagnostics,
				);
			});

			test("an action-specific finding names the use that failed", () => {
				expect(
					refused(
						envelope({
							conditions: { published: PUBLISHED },
							permissionSets: { edit: ["doc:read", "doc:write"] },
							policy: policyOf(
								editor([
									allow("doc:read", ref("published")),
									allow("doc:write", ref("published")),
									allow(set("edit"), { not: ref("published") }),
									allow(set("edit"), { any: [STAFF, PUBLISHED] }),
								]),
							),
						}),
					),
				).toEqual([
					["UNKNOWN_FACT", "/conditions/published/fact", `${AT}/1/where`],
					["UNKNOWN_FACT", "/conditions/published/fact", `${AT}/2/where/not`],
					// Written in the rule itself, so there is no separate use to name.
					["UNKNOWN_FACT", `${AT}/3/where/any/1/fact`],
				]);
			});

			test("a two-hop alias keeps both substitutions and maps to the innermost", () => {
				const input = (leaf: Json) =>
					envelope({
						conditions: { outer: ref("inner"), inner: leaf },
						policy: policyOf(editor([allow(READ, ref("outer"))])),
					});
				expect(accepted(input(STAFF)).origins.slice(1)).toEqual([
					{
						expandedPointer: "/roles/editor/rules/0/where",
						sourcePointer: "/conditions/outer",
						usePointer: `${AT}/0/where`,
					},
					{
						expandedPointer: "/roles/editor/rules/0/where",
						sourcePointer: "/conditions/inner",
						usePointer: "/conditions/outer",
					},
				]);
				expect(refused(input({ ...STAFF, fact: "subject.typo" }))).toEqual([
					["UNKNOWN_FACT", "/conditions/inner/fact", "/conditions/outer"],
				]);
			});

			test("sibling rule indexes 1 and 10 are not confused", () => {
				const typo = (name: string) => ({ fact: `subject.${name}`, operator: "exists" });
				const rules = range(11).map((): Json => allow(READ, STAFF));
				rules[1] = allow(READ, ref("one"));
				rules[10] = allow(READ, ref("ten"));
				const input = envelope({
					conditions: { one: typo("one"), ten: { not: typo("ten") } },
					policy: policyOf(editor(rules)),
				});
				expect(refused(input).filter(([code]) => code === "UNKNOWN_FACT")).toEqual([
					["UNKNOWN_FACT", "/conditions/one/fact", `${AT}/1/where`],
					["UNKNOWN_FACT", "/conditions/ten/not/fact", `${AT}/10/where`],
				]);
			});

			test("policy faults keep the 1.x diagnostic at the empty pointer", () => {
				const invalid = [
					policyOf(editor([allow("doc:missing")])),
					policyOf(editor([{ ...allow(READ), note: 1 }])),
					policyOf(editor([{ effect: "allow" }])),
					policyOf(editor([allow({ name: "edit" })])),
					policyOf(editor([allow(READ, set("edit"))])),
					policyOf(editor([allow(READ, { all: [STAFF], any: [STAFF] })])),
					policyOf(editor([allow(READ, {})])),
					policyOf(editor(["rule"])),
					policyOf({ editor: { scope: "doc", rules: [], inherits: ["editor"] } }),
					policyOf({ editor: 1 }),
					policyOf({ editor: { scope: "doc", rules: 1 } }),
					{ resources: {}, roles: [] },
					"policy",
				];
				for (const policy of invalid) {
					expect(refused(envelope({ policy }))).toEqual([["INVALID_POLICY", ""]]);
					expect(authoring.analyzePolicy(policy, schema).diagnostics[0]?.code).toBe(
						"INVALID_POLICY",
					);
				}
			});

			test("an omitted error still fails when every visible finding is a warning", () => {
				const input = (tail: unknown) =>
					envelope({
						conditions: { tail },
						policy: policyOf({
							a: { scope: "doc", rules: range(130).map(() => allow(READ)) },
							b: { scope: "doc", rules: [allow(READ, ref("tail"))] },
						}),
					});
				const failed = compile(input({ fact: "subject.typo", operator: "exists" }));
				expect(failed.ok).toBe(false);
				expect("policy" in failed || "origins" in failed).toBe(false);
				expect(failed.truncated).toBe(true);
				expect(failed.diagnostics).toHaveLength(128);
				expect(failed.diagnostics.every(({ severity }) => severity === "warning")).toBe(true);
				const passed = accepted(input(STAFF));
				expect(passed.truncated).toBe(true);
				expect(passed.diagnostics).toEqual(failed.diagnostics);
			});

			test("module findings stop at 128 and say so", () => {
				const dangling = (count: number) =>
					compile(
						envelope({
							policy: policyOf(editor([allow(READ, { any: range(count).map(() => ref("x")) })])),
						}),
					);
				for (const [count, truncated] of [
					[128, false],
					[129, true],
				] as const) {
					const result = dangling(count);
					expect(result.ok).toBe(false);
					expect(result.diagnostics).toHaveLength(128);
					expect(result.truncated).toBe(truncated);
				}
			});

			test("the editor converter rejects module findings", () => {
				const result = compile(envelope({ version: 2 }));
				expect(() => authoring.toEditorDiagnostics(result.diagnostics as never)).toThrow(
					new TypeError("Invalid diagnostics"),
				);
			});
		});

		test("the origin index matches whole tokens and leaves unrelated pointers under the policy", () => {
			const index = createOriginIndex();
			index.add("/b/1", "/x", "/x");
			index.add("/b/10", "/y~1z", "/use");
			index.add("/B", "/w", "/w");
			expect(index.translate("/b/1/c")).toEqual({ pointer: "/x/c" });
			expect(index.translate("/b/10/c~1d")).toEqual({ pointer: "/y~1z/c~1d", usePointer: "/use" });
			expect(index.translate("/b/100")).toEqual({ pointer: "/policy/b/100" });
			expect(index.translate("")).toEqual({ pointer: "" });
			expect(index.sorted().map((origin) => origin.expandedPointer)).toEqual([
				"/B",
				"/b/1",
				"/b/10",
			]);
		});

		test("generated modules match a direct substitution, origins included", () => {
			for (let seed = 1; seed <= 150; seed++) {
				let state = seed;
				const next = (bound: number): number => {
					state ^= state << 13;
					state ^= state >>> 17;
					state ^= state << 5;
					state >>>= 0;
					return state % bound;
				};
				const conditions: Json = {};
				const names: string[] = [];
				const build = (depth: number): unknown => {
					const pick = next(depth === 0 ? 2 : 6);
					if (pick === 0 && names.length > 0) return ref(names[next(names.length)] as string);
					if (pick <= 1) return next(2) === 0 ? STAFF : NOT_STAFF;
					if (pick === 2) return { not: build(depth - 1) };
					const operator = ["all", "any", "none"][pick - 3] as string;
					return { [operator]: range(1 + next(2)).map(() => build(depth - 1)) };
				};
				for (const index of range(1 + next(4))) {
					conditions[`c${index}`] = build(1);
					names.push(`c${index}`);
				}
				const sets = { edit: ["doc:write", "doc:read"], view: ["doc:read"] };
				const rules = [
					allow(set("edit"), { any: names.map(ref) }),
					allow(set("view"), build(2)),
					{ effect: "deny", permission: "doc:*", where: build(2), fields: ["a"] },
				];
				const input = envelope({
					conditions,
					permissionSets: sets,
					policy: policyOf(editor(rules)),
				});

				const inline = (value: unknown): unknown => {
					if (Array.isArray(value)) return value.map(inline);
					if (value === null || typeof value !== "object") return value;
					if ("ref" in value) return inline(conditions[value.ref as string]);
					return Object.fromEntries(
						Object.entries(value).map(([key, child]) => [key, inline(child)]),
					);
				};
				const listed = (granted: unknown): readonly string[] =>
					typeof granted === "string" ? [granted] : sets[(granted as { set: "edit" }).set];
				const expected = policyOf(
					editor(
						rules.flatMap((rule) =>
							listed(rule.permission).map((permission) => ({
								...(inline(rule) as Json),
								permission,
							})),
						),
					),
				);
				const result = accepted(input);
				expect(canonical(result.policy)).toBe(canonical(expected));

				const resolve = (root: unknown, at: string): unknown =>
					at
						.split("/")
						.slice(1)
						.reduce((value: unknown, token) => (value as Json)[token], root);
				const isRule = (origin: ModuleOrigin) => /\/rules\/\d+$/.test(origin.expandedPointer);
				const substituted = result.origins.filter((origin) => !isRule(origin));
				expect(
					substituted.map((origin) =>
						canonicalValue(resolve(result.policy, origin.expandedPointer)),
					),
				).toEqual(
					substituted.map((origin) => canonicalValue(inline(resolve(input, origin.sourcePointer)))),
				);
				expect(substituted.map((origin) => resolve(input, origin.usePointer))).toEqual(
					substituted.map(({ sourcePointer }) => {
						const [, kind, name] = sourcePointer.split("/") as [string, string, string];
						return kind === "conditions" ? ref(name) : set(name);
					}),
				);
				expect(result.origins.filter(isRule)).toHaveLength(4);
			}
		});

		test("public entry points reject a module as a policy", () => {
			const { module } = fixture.conversion;
			for (const legacy of [
				() => core.definePolicy(module as never),
				() => core.createAuthorizer(module as never),
				() => core.check(module as never, {} as never),
				() => core.enforce(module as never, {} as never),
				() => core.explain(module as never, {} as never),
				() => core.canonicalPolicyJson(module as never),
			])
				expect(legacy).toThrow(core.PolicyError);
			for (const input of [module, module.policy])
				for (const result of [
					authoring.compilePolicy(input, schema),
					authoring.analyzePolicy(input, schema),
					authoring.introspectAuthoring(input, schema),
				]) {
					expect(result.ok).toBe(false);
					expect(result.diagnostics.map(({ code }) => code)).toEqual(["INVALID_POLICY"]);
				}
		});
	});
}

test("the module compiler stays out of the source and the published build", () => {
	const root = join(import.meta.dir, "..");
	const paths = (directory: string) =>
		readdirSync(join(root, directory), { recursive: true, encoding: "utf8" }).map((path) =>
			join(directory, path),
		);
	const built = paths("dist");
	const source = paths("src");
	expect([...built, ...source].filter((path) => path.includes("authoring-module"))).toEqual([]);
	const files = built.filter((path) => statSync(join(root, path)).isFile());
	expect(files).toContain(join("dist", "authoring.js"));
	expect(source).toContain(join("src", "authoring.ts"));
	expect(
		files.filter((path) =>
			/PolicyModule|rolebook-module|ModuleDiagnostic/.test(readFileSync(join(root, path), "utf8")),
		),
	).toEqual([]);
});
