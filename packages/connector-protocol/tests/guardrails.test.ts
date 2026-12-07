import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { defineGuardrails, GuardrailsError, guardrailsDigest } from "@rolebook/guardrails";
import { canonicalJson } from "../src/canonical.js";
import { commandSchemas, parseCommandResult } from "../src/commands.js";
import { Capability, ConnectorError, Frame, Hello, HelloOk } from "../src/frames.js";
import { GuardrailsDocument } from "../src/wire.js";
import { envelope, guardedHello, guardrails, hash, hello, helloOk } from "./examples.js";

const [policy] = guardrails.policies;
if (!policy) throw new Error("the example set has a policy");
const [exception] = policy.except;
if (!exception) throw new Error("the example policy has an exception");
const { except: _except, ...plain } = policy;
const { revision: _revision, ...unrevised } = plain;

/** The example set with its one policy replaced or extended. */
const withPolicy = (change: Record<string, unknown>) => ({
	...guardrails,
	policies: [{ ...policy, ...change }],
});
const withCondition = (condition: unknown) => withPolicy({ when: [condition] });
const withEffect = (change: Record<string, unknown>) =>
	withPolicy({ effect: { ...policy.effect, ...change } });
const withException = (change: Record<string, unknown>) =>
	withPolicy({ except: [{ ...exception, ...change }] });
const reads = (field: string) => withCondition({ field, operator: "exists" });
const compares = (operator: string, values?: unknown) =>
	withCondition({
		field: "context.region",
		operator,
		...(values === undefined ? {} : { values }),
	});
const policies = (count: number) => ({
	...guardrails,
	policies: Array.from({ length: count }, (_, index) => ({ ...plain, id: `policy-${index}` })),
});
const conditions = (count: number) =>
	withPolicy({ when: Array(count).fill({ field: "action", operator: "exists" }) });
const values = (count: number) =>
	compares(
		"isAnyOf",
		Array.from({ length: count }, (_, index) => `a${index}`),
	);
const exceptions = (count: number) =>
	withPolicy({
		except: Array.from({ length: count }, (_, index) => ({ ...exception, id: `e-${index}` })),
	});
const approvers = (count: number) =>
	withEffect({
		approvers: Array.from({ length: count }, (_, index) => ({ type: "team", id: `t${index}` })),
	});
/** A string JSON can carry and UTF-8 cannot: half of a surrogate pair. */
const lone = "deploy \ud800";
/** One character outside the Basic Multilingual Plane: one code point, two UTF-16 code units. */
const rocket = "\u{1F680}";

/**
 * What the wire schema must say about a document. The same documents are then given to
 * `defineGuardrails()`, the authority the schema repeats, which must agree on every one except
 * the two it is deliberately stricter about.
 */
const accepted: readonly (readonly [string, unknown])[] = [
	["the example", guardrails],
	["an empty set", { format: "rolebook.guardrails/1", policies: [] }],
	["a policy without exceptions", { ...guardrails, policies: [plain] }],
	["a block", withPolicy({ effect: { type: "block" } })],
	["a block with a message", withPolicy({ effect: { type: "block", message: "Not from here." } })],
	["a notification", withPolicy({ effect: { type: "notify", target: "#security" } })],
	...["enforced", "monitor", "draft"].map(
		(status) => [`status ${status}`, withPolicy({ status })] as const,
	),
	["the longest ID", withPolicy({ id: `a${"b".repeat(63)}` })],
	["the longest name", withPolicy({ name: "a".repeat(256) })],
	["the longest description", withPolicy({ description: "a".repeat(1024) })],
	["no revision", { ...guardrails, policies: [unrevised] }],
	["the largest revision", withPolicy({ revision: Number.MAX_SAFE_INTEGER })],
	...[
		"permission",
		"action",
		"resource.type",
		"resource.id",
		"subject.type",
		"subject.id",
		"principal",
		"resource.attributes.status",
		"subject.attributes.mfa",
		"context.incident",
		"scope.environment",
		// A scope names a resource type, which may hold dots; an attribute key may not.
		"scope.billing.account",
		`scope.${"a".repeat(128)}`,
		`context.${"a".repeat(64)}`,
	].map((field) => [`field ${field}`, reads(field)] as const),
	["isAnyOf with every scalar", compares("isAnyOf", ["eu", 1, true, "", -0.5])],
	["isNoneOf", compares("isNoneOf", ["eu"])],
	["matches", compares("matches", ["eu-*"])],
	["notMatches", compares("notMatches", ["*"])],
	["exists", compares("exists")],
	["notExists", compares("notExists")],
	["lessThan", compares("lessThan", [3])],
	["greaterThan", compares("greaterThan", [-1.5])],
	["the longest value", compares("isAnyOf", ["a".repeat(256)])],
	[
		"the shortest and longest TTL",
		withEffect({ requestTtlSeconds: 60, grantTtlSeconds: 2_592_000 }),
	],
	[
		"an approver type with dots",
		withEffect({ approvers: [{ type: "idp.group", id: "sec ops / α" }] }),
	],
	["256 policies", policies(256)],
	["16 conditions", conditions(16)],
	["64 values", values(64)],
	["8 exceptions", exceptions(8)],
	["32 approvers", approvers(32)],
	[
		"a disabled exception without a label or target",
		withPolicy({ except: [{ id: "x", enabled: false, when: exception.when }] }),
	],
	// Exception IDs are unique within a policy, not across the set.
	[
		"two policies with the same exception ID",
		{ ...guardrails, policies: [policy, { ...policy, id: "other" }] },
	],
	[
		"64 patterns",
		compares(
			"matches",
			Array.from({ length: 64 }, (_, index) => `p${index}-*`),
		),
	],
	// Lengths are counted in UTF-16 code units, so a rocket counts as two.
	["a name of 128 rockets", withPolicy({ name: rocket.repeat(128) })],
	["a description of 512 rockets", withPolicy({ description: rocket.repeat(512) })],
	["a value of 128 rockets", compares("isAnyOf", [rocket.repeat(128)])],
	["a pattern of 128 rockets", compares("matches", [rocket.repeat(128)])],
	[
		"an approver ID of 64 rockets",
		withEffect({ approvers: [{ type: "team", id: rocket.repeat(64) }] }),
	],
];
const refused: readonly (readonly [string, unknown])[] = [
	["another format", { ...guardrails, format: "rolebook.guardrails/2" }],
	["no policies key", { format: "rolebook.guardrails/1" }],
	["an unknown key on the set", { ...guardrails, extra: true }],
	["an unknown key on a policy", withPolicy({ extra: true })],
	[
		"an unknown key on a condition",
		withCondition({ field: "action", operator: "exists", extra: 1 }),
	],
	["an unknown key on an exception", withException({ extra: true })],
	["an unknown status", withPolicy({ status: "live" })],
	["no conditions", withPolicy({ when: [] })],
	["an unknown effect", withPolicy({ effect: { type: "allow" } })],
	// Each effect has its own keys: a block has no target, a notification no message.
	["a block with a target", withPolicy({ effect: { type: "block", target: "#security" } })],
	[
		"a notification with a message",
		withPolicy({ effect: { type: "notify", target: "#s", message: "m" } }),
	],
	["a notification without a target", withPolicy({ effect: { type: "notify" } })],
	["a blank block message", withPolicy({ effect: { type: "block", message: " " } })],
	...["Prod", "1st", "", "a".repeat(65), "prod deploys"].map(
		(id) => [`policy ID ${JSON.stringify(id.slice(0, 12))}`, withPolicy({ id })] as const,
	),
	...["", "   ", "a".repeat(257)].map(
		(name) =>
			[`name ${JSON.stringify(name.slice(0, 4))} (${name.length})`, withPolicy({ name })] as const,
	),
	["a description too long", withPolicy({ description: "a".repeat(1025) })],
	["a blank description", withPolicy({ description: "\n" })],
	...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"].map(
		(revision) => [`revision ${JSON.stringify(revision)}`, withPolicy({ revision })] as const,
	),
	...[
		"",
		"resource",
		"resource.name",
		"subject.attributes.",
		"context.a.b",
		"context.__proto__",
		// Reserved names that the key grammar alone would let through.
		"context.constructor",
		"subject.attributes.prototype",
		"resource.attributes.constructor",
		"scope.constructor",
		"scope.prototype",
		"scope.",
		`context.${"a".repeat(65)}`,
		`scope.${"a".repeat(129)}`,
		"Permission",
	].map((field) => [`field ${JSON.stringify(field.slice(0, 40))}`, reads(field)] as const),
	["isNoneOf without values", compares("isNoneOf", [])],
	["isAnyOf without a values key", compares("isAnyOf")],
	["a null value", compares("isAnyOf", [null])],
	["a nested value", compares("isAnyOf", [["eu"]])],
	["a value too long", compares("isAnyOf", ["a".repeat(257)])],
	["an empty pattern", compares("notMatches", [""])],
	["a pattern that is not text", compares("matches", [1])],
	["notExists with values", compares("notExists", ["eu"])],
	["greaterThan with two numbers", compares("greaterThan", [1, 2])],
	["lessThan with text", compares("lessThan", ["3"])],
	["an unknown operator", compares("equals", ["eu"])],
	["no approvers", withEffect({ approvers: [] })],
	[
		"a repeated approver",
		withEffect({
			approvers: [
				{ type: "team", id: "s" },
				{ type: "team", id: "s" },
			],
		}),
	],
	["a reserved approver type", withEffect({ approvers: [{ type: "constructor", id: "x" }] })],
	["an approver type with a colon", withEffect({ approvers: [{ type: "team:x", id: "x" }] })],
	["an approver without an ID", withEffect({ approvers: [{ type: "team", id: "" }] })],
	["an approver ID too long", withEffect({ approvers: [{ type: "team", id: "a".repeat(129) }] })],
	[
		"an unknown key on an approver",
		withEffect({ approvers: [{ type: "team", id: "s", name: "S" }] }),
	],
	...[59, 60.5, 2_592_001].flatMap((seconds) => [
		[`a request TTL of ${seconds}`, withEffect({ requestTtlSeconds: seconds })] as const,
		[`a grant TTL of ${seconds}`, withEffect({ grantTtlSeconds: seconds })] as const,
	]),
	["257 policies", policies(257)],
	["a repeated policy ID", { ...guardrails, policies: [plain, plain] }],
	["17 conditions", conditions(17)],
	["65 values", values(65)],
	["9 exceptions", exceptions(9)],
	["33 approvers", approvers(33)],
	["a repeated exception ID", withPolicy({ except: [exception, exception] })],
	["an exception without conditions", withException({ when: [] })],
	["an exception that is not switched on or off", withException({ enabled: "yes" })],
	["an exception with a blank label", withException({ label: " " })],
	["an exception with a bad ID", withException({ id: "Incident" })],
	[
		"65 patterns",
		compares(
			"matches",
			Array.from({ length: 65 }, (_, index) => `p${index}-*`),
		),
	],
	["no patterns", compares("matches", [])],
	["a value that is not a finite number", compares("isAnyOf", [Number.POSITIVE_INFINITY])],
	["a limit that is not a number", compares("lessThan", [Number.NaN])],
	["a name of 129 rockets", withPolicy({ name: rocket.repeat(129) })],
	["a description of 513 rockets", withPolicy({ description: rocket.repeat(513) })],
	["a value of 129 rockets", compares("isAnyOf", [rocket.repeat(129)])],
	["a pattern of 129 rockets", compares("matches", [rocket.repeat(129)])],
	[
		"an approver ID of 65 rockets",
		withEffect({ approvers: [{ type: "team", id: rocket.repeat(65) }] }),
	],
	[
		"a block message of 129 rockets",
		withPolicy({ effect: { type: "block", message: rocket.repeat(129) } }),
	],
	[
		"a notification target of 129 rockets",
		withPolicy({ effect: { type: "notify", target: rocket.repeat(129) } }),
	],
	["an exception label of 129 rockets", withException({ label: rocket.repeat(129) })],
];
/**
 * Documents `defineGuardrails()` accepts and the wire refuses, so that every document on the wire
 * has exactly one hash and can be signed.
 */
const wireOnlyRefused: readonly (readonly [string, unknown])[] = [
	// The package drops an empty list before it digests; on the wire it is left out instead.
	["an empty exception list", withPolicy({ except: [] })],
	// The canonical encoding refuses text that is not well-formed Unicode.
	["a name with half a surrogate pair", withPolicy({ name: lone })],
	["a description with half a surrogate pair", withPolicy({ description: lone })],
	["a value with half a surrogate pair", compares("isAnyOf", [lone])],
	["a pattern with half a surrogate pair", compares("matches", [lone])],
	[
		"a block message with half a surrogate pair",
		withPolicy({ effect: { type: "block", message: lone } }),
	],
	[
		"a notification target with half a surrogate pair",
		withPolicy({ effect: { type: "notify", target: lone } }),
	],
	[
		"an approver ID with half a surrogate pair",
		withEffect({ approvers: [{ type: "team", id: lone }] }),
	],
	["an exception label with half a surrogate pair", withException({ label: lone })],
	["an exception target with half a surrogate pair", withException({ notify: lone })],
];

const onWire = (value: unknown) => GuardrailsDocument.safeParse(value).success;
function inPackage(value: unknown): boolean {
	try {
		defineGuardrails(value);
		return true;
	} catch (error) {
		if (error instanceof GuardrailsError) return false;
		throw error;
	}
}
const wireHash = (value: unknown) =>
	createHash("sha256").update(canonicalJson(value)).digest("hex");

describe("guardrails document", () => {
	for (const [name, document] of accepted)
		test(`accepts ${name}, as defineGuardrails() does`, () => {
			expect(onWire(document)).toBe(true);
			expect(inPackage(document)).toBe(true);
		});
	for (const [name, document] of refused)
		test(`refuses ${name}, as defineGuardrails() does`, () => {
			expect(onWire(document)).toBe(false);
			expect(inPackage(document)).toBe(false);
		});
	for (const [name, document] of wireOnlyRefused)
		test(`refuses ${name}, which defineGuardrails() accepts`, () => {
			expect(onWire(document)).toBe(false);
			expect(inPackage(document)).toBe(true);
		});
	test("parses to the document it was given", () => {
		expect(GuardrailsDocument.parse(guardrails)).toEqual(guardrails);
	});
});

describe("the hash of a set", () => {
	test("is the SHA-256 of the canonical JSON of the document as sent", () => {
		// Computed outside this codebase: sorted keys, no whitespace, UTF-8, SHA-256.
		expect(wireHash(guardrails)).toBe(
			"d128bd4943076ca6fdca02f245e24d3e10ad774a7adb85291998e132186a269d",
		);
		expect(wireHash({ format: "rolebook.guardrails/1", policies: [] })).toBe(
			"4fa6f6c2ff1551acccbe477fe51fb69b8f6bc439abae166e525204e7a15d4868",
		);
	});
	test("does not depend on key order", () => {
		const reordered = { policies: guardrails.policies, format: guardrails.format };
		expect(wireHash(reordered)).toBe(wireHash(guardrails));
	});
	test("is the package's digest, without its prefix, for every document the wire accepts", () => {
		for (const [name, document] of accepted)
			expect([name, `sha256:${wireHash(document)}`]).toEqual([
				name,
				guardrailsDigest(defineGuardrails(document)),
			]);
	});
	test("would differ from the digest for the one document shape the wire leaves out", () => {
		const padded = withPolicy({ except: [] });
		expect(`sha256:${wireHash(padded)}`).not.toBe(guardrailsDigest(defineGuardrails(padded)));
	});
});

describe("guardrails.activate", () => {
	const { params, result } = commandSchemas["guardrails.activate"];
	const request = { number: 3, hash: wireHash(guardrails), document: guardrails };
	test("carries a numbered, hashed set and answers with what is active", () => {
		expect(params.parse(request)).toEqual(request);
		expect(result.parse({ number: 3, hash })).toEqual({ number: 3, hash });
		expect(params.safeParse({ ...request, document: withPolicy({ id: "Bad" }) }).success).toBe(
			false,
		);
		expect(params.safeParse({ ...request, hash: `sha256:${request.hash}` }).success).toBe(false);
	});
	test("a success names exactly the set that was asked for", () => {
		const answer = { number: request.number, hash: request.hash };
		expect(parseCommandResult("guardrails.activate", request, answer)).toEqual(answer);
		for (const other of [
			{ ...answer, number: 2 },
			{ ...answer, number: 4 },
			{ ...answer, hash },
		])
			expect(() => parseCommandResult("guardrails.activate", request, other)).toThrow(
				"Guardrails result for another set",
			);
	});
	test("travels as a command without a sequence, and a malformed set is a malformed frame", () => {
		const frame = {
			...envelope,
			commandId: null,
			seq: 0,
			name: "guardrails.activate",
			params: request,
		};
		expect(Frame.safeParse(frame).success).toBe(true);
		// Only a change has a place in the change sequence.
		expect(Frame.safeParse({ ...frame, seq: 1 }).success).toBe(false);
		const malformed = { ...request, document: withPolicy({ except: [] }) };
		expect(Frame.safeParse({ ...frame, params: malformed }).success).toBe(false);
	});
	test("a refusal of the set has its own error code", () => {
		expect(
			ConnectorError.safeParse({ code: "GUARDRAILS_INVALID", message: "x", retryable: false })
				.success,
		).toBe(true);
	});
});

describe("guardrails in the handshake", () => {
	test("guardrails is a capability", () => {
		expect(Capability.options).toContain("guardrails");
	});

	test("a hello reports guardrails state exactly when it advertises the capability", () => {
		expect(Hello.safeParse(hello).success).toBe(true);
		expect(Hello.safeParse(guardedHello).success).toBe(true);
		// Nothing active yet is a known state, and it is said.
		expect(Hello.safeParse({ ...guardedHello, activeGuardrails: null }).success).toBe(true);
		const { activeGuardrails: _state, ...silent } = guardedHello;
		const missing = Hello.safeParse(silent);
		expect(missing.success).toBe(false);
		expect(missing.error?.issues[0]?.path).toEqual(["activeGuardrails"]);
		// A connector that does not offer guardrails claims no guardrails state.
		for (const activeGuardrails of [null, { number: 1, hash }])
			expect(Hello.safeParse({ ...hello, activeGuardrails }).success).toBe(false);
		expect(Frame.safeParse(silent).success).toBe(false);
	});

	test("hello.ok may name the guardrails the console wants", () => {
		expect(HelloOk.safeParse(helloOk).success).toBe(true);
		for (const desiredGuardrails of [null, { number: 2, hash }])
			expect(HelloOk.safeParse({ ...helloOk, desiredGuardrails }).success).toBe(true);
		expect(HelloOk.safeParse({ ...helloOk, desiredGuardrails: { number: 2 } }).success).toBe(false);
	});
});
