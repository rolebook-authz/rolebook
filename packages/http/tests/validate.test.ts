import { expect, test } from "bun:test";
import {
	isValidResult,
	matchesSchema,
	parseStrictJson,
	REQUEST_SCHEMA_NAMES,
	RESULT_SCHEMA_NAMES,
	SHARING_OPERATIONS,
	reviveResult,
	decodeRequestBody,
	serializeResult,
	type SharingOperation,
	WIRE_MUTATION_FAILURE_CODES,
} from "../src/index.js";
import cases from "./fixtures/delegated-wire.json";

const ref = { type: "project", id: "project_1" };
const user = { type: "user", id: "owner" };
const at = "2025-01-01T00:00:00.000Z";
const EXPLAIN_WIRE = (await Bun.file(
	new URL("./fixtures/explain-wire.json", import.meta.url),
).json()) as { readonly explained: Readonly<Record<string, unknown>> };

const VALID: Record<SharingOperation, readonly unknown[]> = {
	"sharing.delegated.check": cases.check.responses,
	"sharing.delegated.issueRoot": cases.issueRoot.responses,
	"sharing.delegated.issueChild": cases.issueChild.responses,
	"sharing.delegated.narrow": cases.narrow.responses,
	"sharing.delegated.revoke": cases.revoke.responses,
	"sharing.delegated.listGrants": cases.listGrants.responses,
	"sharing.delegated.resolveOutcome": cases.resolveOutcome.responses,
	"sharing.authorize": [
		{ allowed: true, code: "ALLOWED" },
		{ allowed: false, code: "NOT_FOUND_OR_DENIED" },
		{ allowed: false, code: "FORBIDDEN" },
	],
	"sharing.permissions": [
		{
			ok: true,
			code: "EVALUATED",
			permissions: {
				resource: ref,
				sharingRevision: "3",
				allowed: { read: true, write: false },
				decisions: { read: { allowed: true }, write: { allowed: false } },
			},
		},
		{ ok: false, code: "NOT_FOUND_OR_DENIED" },
	],
	"sharing.describeInheritedAccess": [{ ok: false, code: "NOT_FOUND_OR_DENIED" }],
	"sharing.describeAccessDetails": [
		{
			ok: true,
			code: "DESCRIBED",
			access: {
				direct: {
					resource: ref,
					sharingRevision: "2",
					owner: { subject: user, createdAt: at, createdBy: user },
					members: [
						{ subject: user, role: "editor", createdAt: at, createdBy: user },
						{
							subject: user,
							role: "legacy",
							roleUnavailable: true,
							createdAt: at,
							createdBy: user,
							expiresAt: at,
						},
					],
					invitations: [
						{
							id: "inv_1",
							recipient: { type: "email", email: "a@example.test" },
							role: "legacy",
							roleUnavailable: true,
							expiresAt: at,
							createdAt: at,
							createdBy: user,
						},
					],
				},
				inherited: [
					{
						from: { type: "folder", id: "folder_1" },
						depth: 1,
						subject: user,
						role: "editor",
						expiresAt: at,
					},
				],
			},
		},
		{
			ok: true,
			code: "DESCRIBED",
			access: {
				direct: {
					resource: ref,
					sharingRevision: "2",
					owner: { subject: user, createdAt: at, createdBy: user },
					members: [],
				},
				inherited: [],
			},
		},
		{ ok: false, code: "NOT_FOUND_OR_DENIED" },
	],
	"sharing.describeAccess": [
		{
			ok: true,
			code: "DESCRIBED",
			access: {
				resource: ref,
				sharingRevision: "2",
				owner: { subject: user, createdAt: at, createdBy: user },
				members: [
					{ subject: user, role: "editor", createdAt: at, createdBy: user },
					{ subject: user, role: "viewer", createdAt: at, createdBy: user, expiresAt: at },
				],
				invitations: [
					{
						id: "inv_1",
						recipient: { type: "email", email: "a@example.test" },
						role: "viewer",
						expiresAt: at,
						membershipExpiresAt: at,
						createdAt: at,
						createdBy: user,
					},
					{
						id: "inv_2",
						recipient: { type: "subject", subject: user },
						role: "viewer",
						expiresAt: "2025-01-01T01:00:00+01:00",
						createdAt: at,
						createdBy: user,
					},
				],
			},
		},
		{ ok: false, code: "NOT_FOUND_OR_DENIED" },
	],
	"sharing.listAccessible": [
		{ resources: [{ resource: ref }], nextCursor: "c", exhausted: false },
		{ resources: [], exhausted: true },
	],
	"sharing.auditHistory": [
		{
			ok: true,
			code: "LISTED",
			page: {
				resource: ref,
				events: [
					{
						id: "e1",
						tenantId: "t",
						resourceType: "project",
						resourceId: "project_1",
						actor: user,
						action: "member.granted",
						subject: user,
						occurredAt: at,
					},
				],
				exhausted: true,
			},
		},
		{ ok: false, code: "NOT_FOUND_OR_DENIED" },
	],
	"sharing.execute": [
		{ ok: true, code: "APPLIED", sharingRevision: "4" },
		{ ok: true, code: "APPLIED", sharingRevision: "4", invitation: { id: "i", token: "secret" } },
		{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "4" },
		{ ok: false, code: "CONFLICT" },
		{ ok: false, code: "GOVERNANCE_REQUIRED" },
	],
	"sharing.explain": Object.values(EXPLAIN_WIRE.explained),
	"sharing.executeIfUnchanged": [
		{ ok: true, code: "APPLIED", sharingRevision: "5" },
		{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "5" },
		{ ok: false, code: "SHARING_REVISION_CHANGED" },
	],
};

test("every library command failure code is a valid result of both command operations", () => {
	// The versioned-instance refusals were once missing from the schema, so a client threw
	// UNEXPECTED_RESPONSE at a refusal the server had sent correctly.
	for (const code of [
		"POLICY_GENERATION_CHANGED",
		"TENANT_ROLES_CHANGED",
		"POLICY_UNAVAILABLE",
		"SHARING_REVISION_CHANGED",
	] as const)
		expect(WIRE_MUTATION_FAILURE_CODES).toContain(code);
	expect(new Set(WIRE_MUTATION_FAILURE_CODES).size).toBe(WIRE_MUTATION_FAILURE_CODES.length);
	for (const code of WIRE_MUTATION_FAILURE_CODES) {
		expect(isValidResult("sharing.execute", { ok: false, code })).toBe(true);
		expect(isValidResult("sharing.executeIfUnchanged", { ok: false, code })).toBe(true);
	}
});

test("leave has no subject on either command endpoint", () => {
	const command = { kind: "leave", resource: ref, idempotencyKey: "leave-1" };
	expect(matchesSchema("ExecuteRequest", { command })).toBe(true);
	expect(
		matchesSchema("ExecuteIfUnchangedRequest", { command, expectedSharingRevision: "4" }),
	).toBe(true);
	expect(matchesSchema("ExecuteRequest", { command: { ...command, subject: user } })).toBe(false);
});

test("the conditional request carries exactly one precondition beside its command", () => {
	const command = { kind: "revokeMember", resource: ref, subject: user, idempotencyKey: "k" };
	expect(
		matchesSchema("ExecuteIfUnchangedRequest", { command, expectedSharingRevision: "4" }),
	).toBe(true);
	for (const body of [
		{ command },
		{ command, expectedSharingRevision: "" },
		{ command, expectedSharingRevision: 4 },
		{ command, expectedSharingRevision: "x".repeat(129) },
		{ command: { ...command, expectedSharingRevision: "4" }, expectedSharingRevision: "4" },
		{ command, expectedSharingRevision: "4", extra: 1 },
	])
		expect(matchesSchema("ExecuteIfUnchangedRequest", body)).toBe(false);
	// The ordinary command has no precondition field.
	expect(
		matchesSchema("ExecuteRequest", { command: { ...command, expectedSharingRevision: "4" } }),
	).toBe(false);
});

test("accepts every result shape the server sends", () => {
	for (const operation of SHARING_OPERATIONS) {
		for (const value of VALID[operation]) expect(isValidResult(operation, value)).toBe(true);
	}
});

test("rejects wrong types, missing fields, unknown fields and impossible values", () => {
	const invalid: [SharingOperation, unknown][] = [
		["sharing.authorize", { allowed: "false", code: "NOT_FOUND_OR_DENIED" }],
		["sharing.authorize", { allowed: "true", code: "ALLOWED" }],
		["sharing.authorize", { allowed: 1, code: "ALLOWED" }],
		["sharing.authorize", { allowed: true }],
		["sharing.authorize", { allowed: true, code: "FORBIDDEN" }],
		["sharing.authorize", { allowed: false, code: "ALLOWED" }],
		["sharing.authorize", { allowed: true, code: "ALLOWED", extra: 1 }],
		["sharing.authorize", null],
		["sharing.authorize", []],
		["sharing.authorize", "<html>"],
		["sharing.permissions", { ok: true, code: "EVALUATED" }],
		[
			"sharing.permissions",
			{
				ok: true,
				code: "EVALUATED",
				permissions: {
					resource: ref,
					sharingRevision: "1",
					allowed: { read: "yes" },
					decisions: {},
				},
			},
		],
		["sharing.describeAccess", { ok: true, code: "DESCRIBED", access: { members: "x" } }],
		["sharing.describeAccess", { ok: true, code: "DESCRIBED" }],
		["sharing.listAccessible", { resources: {}, exhausted: true }],
		[
			"sharing.listAccessible",
			{ resources: [{ resource: { type: "", id: "x" } }], exhausted: true },
		],
		[
			"sharing.listAccessible",
			{ resources: [{ resource: { type: "p", id: "x".repeat(129) } }], exhausted: true },
		],
		[
			"sharing.listAccessible",
			{ resources: [{ resource: { type: "p", id: "\ud800" } }], exhausted: true },
		],
		[
			"sharing.listAccessible",
			{ resources: [{ resource: { type: "p", id: "a\udc00" } }], exhausted: true },
		],
		["sharing.listAccessible", { resources: [], exhausted: true, nextCursor: 5 }],
		[
			"sharing.execute",
			{
				ok: true,
				code: "ALREADY_APPLIED",
				sharingRevision: "1",
				invitation: { id: "i", token: "t" },
			},
		],
		["sharing.execute", { ok: false, code: "SOMETHING_ELSE" }],
		["sharing.execute", { ok: true, code: "APPLIED" }],
	];
	for (const [operation, value] of invalid) expect(isValidResult(operation, value)).toBe(false);

	const event = (
		VALID["sharing.auditHistory"][0] as { page: { events: Record<string, unknown>[] } }
	).page.events[0];
	for (const occurredAt of ["2025-02-30T00:00:00.000Z", "2025-01-01", 0]) {
		expect(
			isValidResult("sharing.auditHistory", {
				ok: true,
				code: "LISTED",
				page: { resource: ref, events: [{ ...event, occurredAt }], exhausted: true },
			}),
		).toBe(false);
	}
	expect(
		isValidResult("sharing.auditHistory", {
			ok: true,
			code: "LISTED",
			page: { resource: ref, events: [{ ...event, action: "member.deleted" }], exhausted: true },
		}),
	).toBe(false);
	// A surrogate pair is well formed.
	expect(matchesSchema("Ref", { type: "p", id: "😀" })).toBe(true);
	// Keys inherited by every object do not count as declared properties.
	expect(matchesSchema("Ref", JSON.parse('{"type":"p","id":"x","constructor":1}'))).toBe(false);
	expect(matchesSchema("Ref", JSON.parse('{"type":"p","id":"x","__proto__":{}}'))).toBe(false);
	expect(matchesSchema("Ref", Object.assign(Object.create(null), ref))).toBe(false);
});

test("checks request bodies against the request schemas", () => {
	expect(REQUEST_SCHEMA_NAMES["sharing.execute"]).toBe("ExecuteRequest");
	expect(RESULT_SCHEMA_NAMES["sharing.execute"]).toBe("ExecuteResult");
	expect(matchesSchema("ListAccessibleRequest", { type: "p", action: "read", limit: 1 })).toBe(
		true,
	);
	for (const limit of [0, 101, 1.5, "1"]) {
		expect(matchesSchema("ListAccessibleRequest", { type: "p", action: "read", limit })).toBe(
			false,
		);
	}
	const change = {
		kind: "changeRole",
		resource: ref,
		subject: user,
		role: "r",
		idempotencyKey: "k",
	};
	expect(matchesSchema("ExecuteRequest", { command: change })).toBe(true);
	expect(matchesSchema("ExecuteRequest", { command: { ...change, expiresAt: null } })).toBe(true);
	expect(matchesSchema("ExecuteRequest", { command: { ...change, expiresAt: at } })).toBe(true);
	expect(matchesSchema("ExecuteRequest", { command: { ...change, expiresAt: 5 } })).toBe(false);
	expect(matchesSchema("ExecuteRequest", { command: { ...change, kind: "nope" } })).toBe(false);
	expect(matchesSchema("Error", { error: { code: "CSRF", message: "x" } })).toBe(true);
	expect(matchesSchema("Error", { error: { code: "CSRF", message: "x", issues: [{}] } })).toBe(
		false,
	);
	expect(matchesSchema("Error", { error: { code: "TEAPOT", message: "x" } })).toBe(false);
});

test("parses JSON strictly", () => {
	expect(parseStrictJson('{"allowed":true,"code":"ALLOWED"}')).toEqual({
		ok: true,
		value: { allowed: true, code: "ALLOWED" },
	});
	expect(parseStrictJson(' [ {"a" : "x\\"y", "b": ["a", "a"]}, {"a": 1} ] ')).toEqual({
		ok: true,
		value: [{ a: 'x"y', b: ["a", "a"] }, { a: 1 }],
	});
	for (const text of [
		"",
		"<html>",
		"{",
		"{} {}",
		'{"allowed":false,"allowed":true,"code":"ALLOWED"}',
		'{"a":{"x":1,"x" :2}}',
		'{"\\u0061":1,"a":2}',
		`${"[".repeat(65)}0${"]".repeat(65)}`,
	]) {
		expect(parseStrictJson(text)).toEqual({ ok: false });
	}
	expect(parseStrictJson(`${"[".repeat(64)}0${"]".repeat(64)}`).ok).toBe(true);
});

test("delegated pages copy every party and nested request data never executes accessors", () => {
	const page = cases.listGrants.responses[0];
	const revived = reviveResult("sharing.delegated.listGrants", page) as typeof page;
	expect(revived).toEqual(page);
	for (const key of ["issuer", "representedSubject", "delegate"] as const) {
		expect(revived?.grants[0]?.[key]).not.toBe(page?.grants[0]?.[key]);
	}
	const invalid = {
		get grantId() {
			throw new Error("unsafe getter");
		},
	};
	expect(decodeRequestBody("sharing.delegated.revoke", invalid)).toMatchObject({ ok: false });
	for (const entry of Object.entries(cases)) {
		const operation = `sharing.delegated.${entry[0]}` as SharingOperation;
		expect(decodeRequestBody(operation, entry[1].request)).toEqual({
			ok: true,
			input: entry[1].request,
		});
		expect(serializeResult(operation, entry[1].responses[0], {})).toEqual(entry[1].responses[0]);
	}
});

test("wildcard intents and receipts require well-formed JSON data", () => {
	for (const value of [
		"\ud800",
		{ ["\udfff"]: true },
		[undefined],
		Number.NaN,
		new Date(),
		new Array(1),
	]) {
		expect(
			matchesSchema("DelegatedResolveOutcomeRequest", { attemptHandle: "x", intent: value }),
		).toBe(false);
		expect(matchesSchema("AttemptReceipt", { status: "receipt", receipt: value })).toBe(false);
	}
});

test("narrowing requires bounds, a hop limit, or both", () => {
	const target = { grantId: "g", expectedRevision: 1 };
	expect(matchesSchema("DelegatedNarrowRequest", target)).toBe(false);
	expect(matchesSchema("DelegatedNarrowRequest", { ...target, maxOnwardHops: 0 })).toBe(true);
});

function countParses<T>(run: () => T): { readonly result: T; readonly parses: number } {
	const original = JSON.parse;
	let parses = 0;
	JSON.parse = ((...args: Parameters<typeof original>) => {
		parses += 1;
		return original(...args);
	}) as typeof original;
	try {
		return { result: run(), parses };
	} finally {
		JSON.parse = original;
	}
}

test("strict parsing decodes a key again only when it holds an escape", () => {
	const rows = Array.from({ length: 1000 }, (_, id) => ({ id, type: "project", é: "\\", d: {} }));
	const plain = countParses(() => parseStrictJson(JSON.stringify(rows)));
	expect(plain).toEqual({ result: { ok: true, value: rows }, parses: 1 });

	// An escape in a value is not an escape in a key.
	expect(countParses(() => parseStrictJson('{"a":"\\u0061\\"","b":1}')).parses).toBe(1);
	// One key with an escape costs one decode, and the plain key after it costs none.
	const escaped = countParses(() => parseStrictJson('{"\\u0061":1,"b":2}'));
	expect(escaped).toEqual({ result: { ok: true, value: { a: 1, b: 2 } }, parses: 2 });
});

test("strict parsing compares decoded keys, however each is spelled", () => {
	for (const text of [
		'{"a":1,"a":2}',
		'{"a":1,"\\u0061":2}',
		'{"\\u0061":1,"a":2}',
		'{"\\u0061":1,"\\u0061":2}',
		'{"":1,"":2}',
		'{"a\\"b":1,"a\\u0022b":2}',
		'{"a\\\\":1,"a\\u005c":2}',
		'{"a/b":1,"a\\/b":2}',
		'{"__proto__":1,"__proto__":2}',
		'{"__proto__":1,"\\u005f_proto__":2}',
		'{"😀":1,"\\ud83d\\ude00":2}',
		'{"\\ud83d":1,"\\uD83D":2}',
		// A raw lone surrogate and the same one escaped.
		'{"\ud83d":1,"\\ud83d":2}',
		'[{"x":{"a":1,"b":{"a":1},"\\u0061":2}}]',
	]) {
		expect(parseStrictJson(text)).toEqual({ ok: false });
	}
	for (const text of [
		'{"a":1,"A":2,"\\u0062":3}',
		'{"a\\\\":1,"a":2}',
		'{"\\\\u0061":1,"a":2}',
		'{"a\\"":1,"a":2}',
		'{"__proto__":1,"constructor":2,"toString":3}',
		'{"\\ud83d":1,"\\ude00":2,"😀":3}',
		'{"a":{"\\u0061":1},"b":{"a":1}}',
	]) {
		expect(parseStrictJson(text)).toEqual({ ok: true, value: JSON.parse(text) });
	}
	const nested = (depth: number) => `${'{"a":'.repeat(depth)}0${"}".repeat(depth)}`;
	expect(parseStrictJson(nested(64)).ok).toBe(true);
	expect(parseStrictJson(nested(65)).ok).toBe(false);
});
