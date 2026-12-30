import { describe, expect, test } from "bun:test";
import { createDecisionEvent } from "@rolebook/core";
import { reconnectDelay } from "../src/backoff.js";
import { canonicalJson, payloadHash } from "../src/canonical.js";
import {
	COMMAND_TTL_MS,
	CommandName,
	commandSchemas,
	commandTtlMs,
	parseCommandResult,
} from "../src/commands.js";
import { MAX_FRAME_DEPTH, MAX_FRAME_NODES } from "../src/constants.js";
import { DecisionBatch, DecisionEventWire } from "../src/decision-events.js";
import {
	Command,
	Frame,
	Hello,
	parseFrame,
	UnsignedEnvelope,
	withinJsonBounds,
} from "../src/frames.js";
import { generateSigningKeyPair, signEnvelope, verifyEnvelope } from "../src/signing.js";
import { ExecuteOutcome, OpaqueId, PolicyCondition } from "../src/wire.js";
import { commandExamples, envelope, frames, hash, hello, time } from "./examples.js";
import vectors from "./vectors/canonical.json";
import signingVector from "./vectors/signing.json";

for (const frame of frames)
	describe(frame.type, () => {
		test("accepts example", () => expect(Frame.parse(frame)).toEqual(frame));
		for (const field of Object.keys(frame)) {
			if (frame.type === "command.result" && field === "result") continue;
			test(`rejects invalid ${field}`, () =>
				expect(Frame.safeParse({ ...frame, [field]: 42n }).success).toBe(false));
		}
	});
for (const [name, schemas] of Object.entries(commandSchemas)) {
	const example = commandExamples[name as keyof typeof commandExamples];
	test(`${name} params and result`, () => {
		expect(schemas.params.safeParse(example.params).success).toBe(true);
		expect(schemas.result.safeParse(example.result).success).toBe(true);
	});
	for (const part of ["params", "result"] as const)
		for (const field of Object.keys(example[part]))
			test(`${name} rejects ${part}.${field}`, () =>
				expect(schemas[part].safeParse({ ...example[part], [field]: 42n }).success).toBe(false));
}
test("the signed read name selects one strict result version", () => {
	for (const name of [
		"access.describe",
		"access.forPerson",
		"policy.preview",
		"tenantRoles.preview",
	] as const) {
		const v2 = `${name}.v2` as const;
		expect(commandSchemas[name].result.safeParse(commandExamples[v2].result).success).toBe(false);
		expect(commandSchemas[v2].result.safeParse(commandExamples[name].result).success).toBe(false);
		expect(
			commandSchemas[v2].result.safeParse({ ...commandExamples[v2].result, version: 1 }).success,
		).toBe(false);
	}
});
test("an inherited role has an ancestor and only an unavailable role carries the flag", () => {
	const { result } = commandExamples["access.describe.v2"];
	const schema = commandSchemas["access.describe.v2"].result;
	for (const invalid of [
		{ depth: 0 },
		{ from: undefined },
		{ roleUnavailable: false },
		{ token: "secret" },
	]) {
		const inherited = [{ ...result.access.inherited[0], ...invalid }];
		expect(schema.safeParse({ ...result, access: { ...result.access, inherited } }).success).toBe(
			false,
		);
	}
});
test("frame transport bounds and binary refusal", () => {
	for (const value of [
		new Uint8Array(),
		"a".repeat(1048577),
		"{",
		"{}",
		JSON.stringify({ ...frames[0], v: 2 }),
	])
		expect(() => parseFrame(value)).toThrow();
});
test("a member named __proto__ is refused in a command's parameters, at any depth", () => {
	const text = JSON.stringify(envelope);
	expect(parseFrame(text)).toEqual(envelope);
	// JSON gives such a member as an own property; a schema that dropped it would let a document
	// with an unknown key pass its strict schema.
	for (const [at, extra] of [
		['"params":{', '"__proto__":null,'],
		['"change":{', '"__proto__":{"kind":"revokeRole"},'],
		['"resource":{', '"__proto__":[],'],
	] as const) {
		expect(text).toContain(at);
		const tampered = text.replace(at, `${at}${extra}`);
		expect(() => parseFrame(tampered)).toThrow();
		// ROLEBOOK-103: the schema itself refuses it, so a caller that decodes the frame and uses
		// `Command` or `Frame` directly cannot have it dropped silently either.
		const decoded = JSON.parse(tampered) as Record<string, unknown>;
		const { sig: _sig, ...unsignedDecoded } = decoded;
		expect(Command.safeParse(decoded).success).toBe(false);
		expect(Frame.safeParse(decoded).success).toBe(false);
		expect(UnsignedEnvelope.safeParse(unsignedDecoded).success).toBe(false);
	}
	// In a list, too.
	const listed = JSON.stringify({
		...envelope,
		commandId: null,
		seq: 0,
		name: "directory.getPeople",
		params: commandExamples["directory.getPeople"].params,
	});
	expect(parseFrame(listed)).toMatchObject({ name: "directory.getPeople" });
	expect(listed).toContain('"subjects":[{');
	expect(() =>
		parseFrame(listed.replace('"subjects":[{', '"subjects":[{"__proto__":1,')),
	).toThrow();
	// `constructor` and `prototype` are ordinary own members that no copy drops: the strict
	// parameter schemas refuse them as unknown keys.
	for (const name of ["constructor", "prototype"])
		expect(() => parseFrame(text.replace('"params":{', `"params":{"${name}":1,`))).toThrow();
});

test("ROLEBOOK-103: nesting depth and value count are bounded on the text, before decoding", () => {
	expect(withinJsonBounds(JSON.stringify(envelope))).toBe(true);
	// Depth: the frame object is depth 1.
	const nested = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
	expect(withinJsonBounds(nested(MAX_FRAME_DEPTH))).toBe(true);
	expect(withinJsonBounds(nested(MAX_FRAME_DEPTH + 1))).toBe(false);
	// Brackets inside strings, escaped quotes included, are not structure.
	expect(withinJsonBounds(JSON.stringify({ a: `"${"[".repeat(200)}\\"` }))).toBe(true);
	// Value count: containers, strings and other scalars each count once.
	const values = (count: number) => `[${Array.from({ length: count - 1 }, () => "0").join(",")}]`;
	expect(withinJsonBounds(values(MAX_FRAME_NODES))).toBe(true);
	expect(withinJsonBounds(values(MAX_FRAME_NODES + 1))).toBe(false);
	expect(withinJsonBounds(`[${'"x",'.repeat(MAX_FRAME_NODES)}1]`)).toBe(false);
	expect(withinJsonBounds(`[${"true,".repeat(MAX_FRAME_NODES)}null]`)).toBe(false);
	expect(withinJsonBounds(`{${'"k":-1.5e3,'.repeat(MAX_FRAME_NODES / 2)}"z":0}`)).toBe(false);
	// A frame under 1 MiB that would cost the schemas hundreds of thousands of nodes, or nest
	// deep enough to exhaust a recursive walk, is refused before JSON.parse or Zod run.
	const wide = JSON.stringify({ ...envelope, params: Array.from({ length: 200_000 }, () => 0) });
	expect(Buffer.byteLength(wide)).toBeLessThan(1_048_576);
	const deep = JSON.stringify({ ...envelope, params: 0 }).replace(
		'"params":0',
		`"params":${nested(100_000)}`,
	);
	expect(Buffer.byteLength(deep)).toBeLessThan(1_048_576);
	const parse = JSON.parse;
	let decoded = 0;
	JSON.parse = ((...input: Parameters<typeof parse>) => {
		decoded += 1;
		return parse(...input);
	}) as typeof JSON.parse;
	try {
		for (const text of [wide, deep]) expect(() => parseFrame(text)).toThrow("Invalid text frame");
	} finally {
		JSON.parse = parse;
	}
	expect(decoded).toBe(0);
});

test("ROLEBOOK-103: a hello may mark its tenant role-set report as truncated, and only as true", () => {
	expect(Hello.safeParse({ ...hello, tenantRolesTruncated: true }).success).toBe(true);
	expect(Hello.safeParse({ ...hello, tenantRolesTruncated: false }).success).toBe(false);
	expect(Hello.safeParse(hello).success).toBe(true);
});
test("a tenant named __proto__ does not keep an environment from saying hello", () => {
	// An opaque tenant ID may be any string, and a hello lists role sets by tenant ID.
	const state = `{"revision":2,"hash":"${hash}"}`;
	const text = JSON.stringify({ ...hello, tenantRoles: { ws_1: { revision: 1, hash } } }).replace(
		'"tenantRoles":{',
		`"tenantRoles":{"__proto__":${state},`,
	);
	expect(text).toContain('"__proto__"');
	expect(parseFrame(text)).toMatchObject({
		type: "hello",
		tenantRoles: { ws_1: { revision: 1, hash } },
	});
});
test("opaque customer IDs remain opaque and bounded", () => {
	expect(OpaqueId.parse("x:y / α")).toBe("x:y / α");
	expect(OpaqueId.safeParse("").success).toBe(false);
	expect(OpaqueId.safeParse("a".repeat(129)).success).toBe(false);
});
test("lookup limits", () => {
	expect(
		commandSchemas["directory.getPeople"].params.safeParse({
			tenantId: "t",
			subjects: Array(51).fill({ type: "user", id: "x" }),
		}).success,
	).toBe(false);
});
test("governance.listRequests refuses an empty status filter", () => {
	const params = commandSchemas["governance.listRequests"].params;
	expect(params.safeParse({ tenantId: "t", status: [], limit: 10 }).success).toBe(false);
	expect(params.safeParse({ tenantId: "t", status: ["PENDING"], limit: 10 }).success).toBe(true);
	expect(params.safeParse({ tenantId: "t", limit: 10 }).success).toBe(true);
});

test("recursive condition grammar", () => {
	expect(
		PolicyCondition.safeParse({
			all: [{ not: { fact: "resource.status", operator: "equals", value: "published" } }],
		}).success,
	).toBe(true);
	expect(PolicyCondition.safeParse({ fact: "x", operator: "equals", value: 1 }).success).toBe(
		false,
	);
});
test("invitation tokens are only in live applied invitation results", () => {
	const result = {
		mutation: { ok: true, code: "APPLIED", sharingRevision: "1" },
		invitation: { id: "inv_1", replayed: false, delivery: "not_configured", token: "secret" },
	};
	expect(ExecuteOutcome.safeParse(result).success).toBe(true);
	expect(
		ExecuteOutcome.safeParse({ ...result, invitation: { ...result.invitation, replayed: true } })
			.success,
	).toBe(false);
	expect(
		ExecuteOutcome.safeParse({
			...result,
			mutation: { ...result.mutation, code: "ALREADY_APPLIED" },
		}).success,
	).toBe(false);
	expect(() =>
		parseCommandResult("sharing.execute", commandExamples["sharing.execute"].params, result),
	).toThrow();
});
for (const vector of vectors)
	test(`JCS ${vector.name}`, () => expect(canonicalJson(vector.input)).toBe(vector.expected));
test("JCS rejects non-JSON and invalid Unicode", () => {
	for (const value of [
		Number.NaN,
		Infinity,
		1n,
		undefined,
		() => 0,
		new Date(),
		[undefined],
		"\ud800",
		{ "\udc00": 1 },
	])
		expect(() => canonicalJson(value)).toThrow();
	const cyclic: { self?: unknown } = {};
	cyclic.self = cyclic;
	expect(() => canonicalJson(cyclic)).toThrow();
	expect(canonicalJson({ x: undefined, y: 1 })).toBe('{"y":1}');
});
test("payload hash ignores signature and object order but binds payload", () => {
	expect(payloadHash({ b: 2, a: 1, sig: "a" })).toBe(payloadHash({ a: 1, sig: "b", b: 2 }));
	expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
});
test("fixed signing vector", async () => {
	const signed = await signEnvelope(
		UnsignedEnvelope.parse(signingVector.frame),
		signingVector.privateKey,
	);
	expect(signed.sig).toBe(signingVector.sig);
	expect(
		await verifyEnvelope(signed, [signingVector], {
			environmentId: "env_test",
			now: new Date(time),
		}),
	).toEqual({ ok: true });
});
test("signing round trip and every verification code, in specified order", async () => {
	const key = await generateSigningKeyPair();
	const signed = await signEnvelope({ ...envelope, kid: key.kid }, key.privateKey);
	const options = { environmentId: "env_test", now: new Date(time) };
	expect(await verifyEnvelope(signed, [key], options)).toEqual({ ok: true });
	expect(await verifyEnvelope({ ...signed, environmentId: "bad" }, [], options)).toEqual({
		ok: false,
		code: "UNKNOWN_KEY",
	});
	expect(await verifyEnvelope({ ...signed, environmentId: "bad" }, [key], options)).toEqual({
		ok: false,
		code: "BAD_SIGNATURE",
	});
	expect(
		await verifyEnvelope(signed, [key], {
			...options,
			environmentId: "bad",
			now: new Date("2030-01-01"),
		}),
	).toEqual({ ok: false, code: "WRONG_ENVIRONMENT" });
	expect(
		await verifyEnvelope(signed, [key], {
			...options,
			now: new Date(Date.parse(signed.expiresAt) + 1),
		}),
	).toEqual({ ok: false, code: "COMMAND_EXPIRED" });
	expect(
		await verifyEnvelope(signed, [key], { ...options, now: new Date(Date.parse(time) - 60001) }),
	).toEqual({ ok: false, code: "CLOCK_SKEW" });
	expect(
		await verifyEnvelope(signed, [key], { ...options, now: new Date(signed.expiresAt) }),
	).toEqual({ ok: true });
	expect(
		await verifyEnvelope(signed, [key], { ...options, now: new Date(Date.parse(time) - 60000) }),
	).toEqual({ ok: true });
});
test("an invalid clock or timestamp refuses the command instead of skipping the check", async () => {
	const key = await generateSigningKeyPair();
	const signed = await signEnvelope({ ...envelope, kid: key.kid }, key.privateKey);
	for (const now of [new Date(Number.NaN), "2030-01-01" as unknown as Date, undefined as never])
		expect(await verifyEnvelope(signed, [key], { environmentId: "env_test", now })).toEqual({
			ok: false,
			code: "CLOCK_SKEW",
		});
});
test("every command has its own signed-window limit", () => {
	const expected: Record<string, number> = {
		"policy.activate": 120_000,
		"tenantRoles.set": 120_000,
		"guardrails.activate": 120_000,
		"sharing.execute": 60_000,
		"access.previewChange": 60_000,
		"policy.preview": 60_000,
		"policy.preview.v2": 60_000,
		"tenantRoles.preview": 60_000,
		"tenantRoles.preview.v2": 60_000,
	};
	for (const name of CommandName.options)
		expect([name, commandTtlMs(name)]).toEqual([name, expected[name] ?? 15_000]);
	expect(Object.keys(COMMAND_TTL_MS).sort()).toEqual([...CommandName.options].sort());
	expect(() => commandTtlMs("nope" as never)).toThrow("Unknown command");
});
test("full jitter backoff bounds", () => {
	for (let attempt = 0; attempt < 100; attempt++) {
		const bound = Math.min(60000, 1000 * 2 ** attempt);
		expect(reconnectDelay(attempt, () => 0)).toBe(0);
		expect(reconnectDelay(attempt, () => 1)).toBe(bound);
		expect(reconnectDelay(attempt, () => 0.5)).toBe(bound / 2);
	}
	expect(() => reconnectDelay(-1)).toThrow();
});
test("Command, UnsignedEnvelope and Frame reject cyclic, overly deep, oversized, and __proto__-array in-memory params cleanly", () => {
	const { sig: _sig, ...unsignedBase } = envelope;
	expect(UnsignedEnvelope.safeParse(unsignedBase).success).toBe(true);
	const cyclic: Record<string, unknown> = { a: 1 };
	cyclic.self = cyclic;
	let deep: unknown = { leaf: 1 };
	for (let index = 0; index < 70; index += 1) deep = { nested: deep };
	const huge = { items: Array.from({ length: 70_000 }, () => 0) };
	const sparse = { items: new Array(1_000_000) };
	const protoArray: unknown[] = [];
	Object.defineProperty(protoArray, "__proto__", {
		value: { polluted: true },
		enumerable: true,
		configurable: true,
	});
	const withProtoArray = { items: protoArray };
	for (const params of [cyclic, deep, huge, sparse, withProtoArray]) {
		const unsignedCandidate = { ...unsignedBase, params };
		const signedCandidate = { ...unsignedCandidate, sig: "A".repeat(86) };
		expect(UnsignedEnvelope.safeParse(unsignedCandidate).success).toBe(false);
		expect(Command.safeParse(signedCandidate).success).toBe(false);
		expect(Frame.safeParse(signedCandidate).success).toBe(false);
	}
	// Nested arrays must charge queued children to the node budget immediately so traversal work
	// stays bounded at <= MAX_FRAME_NODES even when no single array exceeds the limit.
	let nestedReads = 0;
	const wrapArray = (items: unknown[]) =>
		new Proxy(items, {
			get(target, prop, receiver) {
				if (typeof prop === "string" && /^\d+$/.test(prop)) nestedReads += 1;
				return Reflect.get(target, prop, receiver);
			},
		});
	let chain: unknown = 0;
	for (let level = 0; level < 10; level += 1) {
		const levelItems: unknown[] = Array.from({ length: 10_000 }, () => 0);
		levelItems[0] = chain;
		chain = wrapArray(levelItems);
	}
	const nestedCandidate = { ...unsignedBase, params: { rows: chain } };
	expect(UnsignedEnvelope.safeParse(nestedCandidate).success).toBe(false);
	expect(nestedReads).toBeLessThanOrEqual(65_536);

	// An array Proxy whose `length` changes between reads must have `length` read once and
	// produce a bounded snapshot on the success path without a second traversal of the Proxy.
	let growingLengthReads = 0;
	let growingElementReads = 0;
	const growingArray = new Proxy([0], {
		get(target, prop, receiver) {
			if (prop === "length") {
				growingLengthReads += 1;
				return growingLengthReads === 1 ? 1 : 100_000;
			}
			if (typeof prop === "string" && /^\d+$/.test(prop)) growingElementReads += 1;
			return Reflect.get(target, prop, receiver);
		},
	});
	const parsedGrowing = UnsignedEnvelope.safeParse({
		...unsignedBase,
		params: { rows: growingArray },
	});
	expect(parsedGrowing.success).toBe(true);
	if (parsedGrowing.success) expect(parsedGrowing.data.params).toEqual({ rows: [0] });
	expect(growingLengthReads).toBe(1);
	expect(growingElementReads).toBe(1);

	let shrinkingLengthReads = 0;
	let shrinkingElementReads = 0;
	const shrinkingArray = new Proxy([0], {
		get(target, prop, receiver) {
			if (prop === "length") {
				shrinkingLengthReads += 1;
				return shrinkingLengthReads === 1 ? 100_000 : 1;
			}
			if (typeof prop === "string" && /^\d+$/.test(prop)) shrinkingElementReads += 1;
			return Reflect.get(target, prop, receiver);
		},
	});
	expect(
		UnsignedEnvelope.safeParse({ ...unsignedBase, params: { rows: shrinkingArray } }).success,
	).toBe(false);
	expect(shrinkingLengthReads).toBe(1);
	expect(shrinkingElementReads).toBe(0);

	// Throwing property getters and Proxy traps must produce a validation failure rather than throw.
	const throwingGetter = {
		get x(): string {
			throw new Error("getter exploded");
		},
	};
	expect(UnsignedEnvelope.safeParse({ ...unsignedBase, params: throwingGetter }).success).toBe(
		false,
	);
	const throwingTrap = new Proxy(
		{},
		{
			ownKeys() {
				throw new Error("ownKeys exploded");
			},
		},
	);
	expect(UnsignedEnvelope.safeParse({ ...unsignedBase, params: throwingTrap }).success).toBe(false);
});

test("decision batches validate event scope, closed codes and the UTF-8 byte limit", () => {
	const event = createDecisionEvent({
		tenantId: "acme",
		surface: "core",
		operation: "doc:read",
		evaluatedAt: 123,
		guarantee: "best-effort",
		actor: { type: "user", id: "alice" },
		resource: { type: "doc", id: "one" },
		outcome: "allowed",
		code: "ALLOWED",
	});
	const frame = {
		type: "decision.batch",
		v: 1,
		batchId: "batch",
		tenantId: "acme",
		events: [event],
		droppedSinceLastBatch: 0,
	};
	expect(DecisionBatch.safeParse(frame).success).toBe(true);
	expect(DecisionBatch.safeParse({ ...frame, events: [] }).success).toBe(false);
	expect(DecisionBatch.safeParse({ ...frame, tenantId: "elsewhere" }).success).toBe(false);
	for (const change of [
		{ code: "SCOPE_BUSY" },
		{ actor: { ...event.actor, secret: "hidden" } },
		{ allowlistedAttributes: { note: "界".repeat(2800) } },
	]) {
		expect(DecisionEventWire.safeParse({ ...event, ...change }).success).toBe(false);
	}
});
