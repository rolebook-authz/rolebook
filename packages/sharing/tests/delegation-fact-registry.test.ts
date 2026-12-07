import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type PolicyCondition,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	createDelegationFactRegistry,
	sessionFactFree,
	type DelegationFactRegistryEntry,
} from "../src/delegation-fact-registry.js";

const registry = createDelegationFactRegistry({
	version: "registry-v1",
	entries: [
		{ prefix: "subject.identity", class: "identity" },
		{ prefix: "subject.session", class: "session" },
		{ prefix: "context.durable.region", class: "durableContext", loader: "tenant-region" },
		{ prefix: "context.session", class: "session" },
		{ prefix: "context.request", class: "requestDerived" },
	],
});

function policyWith(where: PolicyCondition, effect: "allow" | "deny" = "allow"): RolebookPolicy {
	return definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			document: { parent: "workspace", actions: ["read", "update"] },
		},
		roles: {
			base: { scope: "workspace", rules: [{ effect, permission: "document:update", where }] },
			editor: {
				scope: "workspace",
				inherits: ["base"],
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			unrelated: {
				scope: "workspace",
				rules: [
					{
						effect: "allow",
						permission: "workspace:read",
						where: { fact: "context.session.ip", operator: "exists" },
					},
				],
			},
		},
	});
}

const gate = (
	where: PolicyCondition,
	effect: "allow" | "deny" = "allow",
	permission = "document:update",
) => sessionFactFree(policyWith(where, effect), [{ permission }], registry);

describe("registry construction", () => {
	test("classifies built-ins, registered prefixes and unknown paths", () => {
		expect(registry.classify("subject.id")).toEqual({ class: "identity" });
		expect(registry.classify("subject.type")).toEqual({ class: "identity" });
		expect(registry.classify("resource.ownerId")).toEqual({ class: "resource" });
		expect(registry.classify("resource.a.b")).toEqual({ class: "resource" });
		expect(registry.classify("subject.identity.department")).toEqual({ class: "identity" });
		expect(registry.classify("context.durable.region.code")).toEqual({
			class: "durableContext",
			loader: "tenant-region",
		});
		expect(registry.classify("subject.session.mfa")).toEqual({ class: "session" });
		expect(registry.classify("subject.mfa")).toBeUndefined();
		expect(registry.classify("context.durable")).toBeUndefined();
		expect(registry.classify("context.other")).toBeUndefined();
		expect(registry.classify("environment.x")).toBeUndefined();
		expect(registry.classify("subject")).toBeUndefined();
		expect(registry.classify("subject.a-$")).toBeUndefined();
		expect(registry.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(Object.isFrozen(registry)).toBe(true);
	});
	test("digest is order independent and version sensitive", () => {
		const entries: DelegationFactRegistryEntry[] = [
			{ prefix: "subject.identity", class: "identity" },
			{ prefix: "context.session", class: "session" },
		];
		const a = createDelegationFactRegistry({ version: "v1", entries });
		const b = createDelegationFactRegistry({ version: "v1", entries: [...entries].reverse() });
		const c = createDelegationFactRegistry({ version: "v2", entries });
		expect(a.digest).toBe(b.digest);
		expect(c.digest).not.toBe(a.digest);
	});
	test.each([
		[
			"overlap parent/child",
			[
				{ prefix: "subject.identity", class: "identity" },
				{ prefix: "subject.identity.x", class: "session" },
			],
		],
		[
			"overlap child/parent",
			[
				{ prefix: "context.a.b", class: "session" },
				{ prefix: "context.a", class: "session" },
			],
		],
		[
			"duplicate",
			[
				{ prefix: "context.a", class: "session" },
				{ prefix: "context.a", class: "requestDerived" },
			],
		],
		["built-in identity", [{ prefix: "subject.id", class: "session" }]],
		["built-in identity descendant", [{ prefix: "subject.type.x", class: "identity" }]],
		["resource root", [{ prefix: "resource.owner", class: "resource" }]],
		["resource class", [{ prefix: "context.x", class: "resource" }]],
		["durable without loader", [{ prefix: "context.d", class: "durableContext" }]],
		["loader on non-durable", [{ prefix: "context.d", class: "session", loader: "x" }]],
		["durable on subject", [{ prefix: "subject.d", class: "durableContext", loader: "x" }]],
		["identity on context", [{ prefix: "context.d", class: "identity" }]],
		["unknown class", [{ prefix: "context.d", class: "trusted" }]],
		["root only", [{ prefix: "context", class: "session" }]],
		["extra key", [{ prefix: "context.d", class: "session", note: "x" }]],
		["non-object", [null]],
	])("%s throws", (_label, entries) => {
		expect(() => createDelegationFactRegistry({ version: "v", entries: entries as never })).toThrow(
			TypeError,
		);
	});
	test("rejects malformed options", () => {
		expect(() => createDelegationFactRegistry(null as never)).toThrow(TypeError);
		expect(() => createDelegationFactRegistry({ version: "", entries: [] })).toThrow(TypeError);
		expect(() =>
			createDelegationFactRegistry({ version: "v", entries: new Array(129).fill({}) }),
		).toThrow(TypeError);
	});
});

describe("sessionFactFree", () => {
	const session = { fact: "subject.session.mfa", operator: "exists", value: false } as const;
	const requestCtx = { fact: "context.request.ip", operator: "exists", value: false } as const;
	test("admits identity, resource and durable-context paths and reports loaders", () => {
		const result = gate({
			all: [
				{ fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
				{ fact: "subject.identity.level", operator: "greaterThan", value: 2 },
				{ fact: "context.durable.region.code", operator: "equals", value: "eu" },
			],
		});
		expect(result).toEqual({
			ok: true,
			classes: ["durableContext", "identity", "resource"],
			loaders: ["tenant-region"],
		});
	});
	test.each([
		["exists:false", session],
		["not", { not: session }],
		["none", { none: [session] }],
		[
			"nested any/all",
			{
				any: [{ all: [{ fact: "resource.x", operator: "exists" }, { not: { none: [session] } }] }],
			},
		],
		[
			"fact-reference operand",
			{ fact: "resource.ownerId", operator: "equals", value: { fact: "subject.session.user" } },
		],
		["request-derived context", requestCtx],
		["unregistered subject attribute", { fact: "subject.mfa", operator: "equals", value: true }],
		["unregistered context", { fact: "context.tenantFlag", operator: "exists" }],
	] as [string, PolicyCondition][])(
		"rejects %s in allow and deny, through inheritance",
		(_label, where) => {
			for (const effect of ["allow", "deny"] as const) {
				// `editor` reaches `document:update` only through `base`; both roles are walked.
				const result = gate(where, effect);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.code).toBe("UNAVAILABLE");
			}
		},
	);
	test("walks the whole closure of a role that can match, including rules for other permissions", () => {
		// `document:read` reaches editor, whose inherited base rule reads a session path.
		expect(gate(session, "allow", "document:read").ok).toBe(false);
		// A permission that no role's closure can match walks nothing.
		expect(gate(session, "allow", "workspace:missing")).toEqual({
			ok: true,
			classes: [],
			loaders: [],
		});
		// `unrelated` reads a session path but only for workspace:read.
		expect(gate({ fact: "resource.x", operator: "exists" }, "allow", "document:update").ok).toBe(
			true,
		);
		expect(gate({ fact: "resource.x", operator: "exists" }, "allow", "workspace:read").ok).toBe(
			false,
		);
	});
	test("type wildcard rules are reachable", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["update"] } },
			roles: {
				r: {
					scope: "document",
					rules: [{ effect: "deny", permission: "document:*", where: session }],
				},
			},
		});
		expect(sessionFactFree(policy, [{ permission: "document:update" }], registry).ok).toBe(false);
	});
	test("unregistered registry, malformed tuples, corrupt role graph and odd shapes are unavailable", () => {
		const policy = policyWith({ fact: "resource.x", operator: "exists" });
		const forged = { ...registry };
		expect(sessionFactFree(policy, [{ permission: "document:update" }], forged)).toMatchObject({
			ok: false,
			reason: "registry",
		});
		expect(sessionFactFree(policy, [], registry)).toMatchObject({ ok: false, reason: "tuples" });
		expect(sessionFactFree(policy, [{ permission: "nope" }], registry)).toMatchObject({
			ok: false,
			reason: "tuples",
		});
		const brokenGraph = {
			resources: policy.resources,
			roles: { a: { scope: "workspace", inherits: ["ghost"], rules: [] } },
		} as unknown as RolebookPolicy;
		expect(
			sessionFactFree(brokenGraph, [{ permission: "document:update" }], registry),
		).toMatchObject({ ok: false, reason: "role_graph" });
		const odd = (where: unknown) =>
			sessionFactFree(
				{
					resources: policy.resources,
					roles: {
						a: {
							scope: "workspace",
							rules: [{ effect: "allow", permission: "document:update", where }],
						},
					},
				} as unknown as RolebookPolicy,
				[{ permission: "document:update" }],
				registry,
			);
		expect(odd({ weird: true })).toMatchObject({ ok: false, reason: "shape" });
		expect(odd({ all: "x" })).toMatchObject({ ok: false, reason: "shape" });
		expect(odd(7)).toMatchObject({ ok: false, reason: "shape" });
		let deep: unknown = { fact: "resource.x", operator: "exists" };
		for (let i = 0; i < 70; i += 1) deep = { not: deep };
		expect(odd(deep)).toMatchObject({ ok: false, reason: "shape" });
		const throwing = {
			resources: policy.resources,
			get roles(): never {
				throw new Error("boom");
			},
		} as unknown as RolebookPolicy;
		expect(sessionFactFree(throwing, [{ permission: "document:update" }], registry)).toMatchObject({
			ok: false,
			reason: "fault",
		});
	});
});

describe("real-Core golden vectors (drift detectors, Core unchanged)", () => {
	const resource = trustedResource(
		{ type: "document", id: "d1" },
		[{ type: "workspace", id: "w1" }],
		{},
	);
	const decide = (where: PolicyCondition, effect: "allow" | "deny") => {
		const policy = definePolicy({
			resources: {
				workspace: { actions: ["read"] },
				document: { parent: "workspace", actions: ["update"] },
			},
			roles: {
				r: {
					scope: "workspace",
					rules:
						effect === "allow"
							? [{ effect: "allow", permission: "document:update", where }]
							: [
									{ effect: "allow", permission: "document:update" },
									{ effect: "deny", permission: "document:update", where },
								],
				},
			},
		});
		return createAuthorizer(policy)
			.bind({
				subject: { type: "user", id: "u1" },
				assignments: [
					{
						subject: { type: "user", id: "u1" },
						role: "r",
						scope: { resource: { type: "workspace", id: "w1" }, appliesTo: "descendants" },
					},
				],
			})
			.check({ permission: "document:update", resource }).code;
	};
	const missing = "subject.session.mfa" as const;
	test("exists:false on a missing session fact is TRUE: it grants and it triggers a deny", () => {
		expect(decide({ fact: missing, operator: "exists", value: false }, "allow")).toBe("ALLOWED");
		expect(decide({ fact: missing, operator: "exists", value: false }, "deny")).toBe(
			"EXPLICIT_DENY",
		);
	});
	test("negation preserves the known-true result of exists:false", () => {
		expect(decide({ not: { fact: missing, operator: "exists" } }, "allow")).toBe("ALLOWED");
		expect(decide({ none: [{ fact: missing, operator: "exists" }] }, "allow")).toBe("ALLOWED");
	});
	test("a missing ordinary fact is unknown: never grants, conservatively denies, negation stays unknown", () => {
		expect(decide({ fact: missing, operator: "equals", value: true }, "allow")).toBe("NOT_GRANTED");
		expect(decide({ fact: missing, operator: "equals", value: true }, "deny")).toBe(
			"EXPLICIT_DENY",
		);
		expect(decide({ not: { fact: missing, operator: "equals", value: true } }, "allow")).toBe(
			"NOT_GRANTED",
		);
		expect(decide({ none: [{ fact: missing, operator: "equals", value: true }] }, "allow")).toBe(
			"NOT_GRANTED",
		);
	});
	test("the gate rejects every one of those vectors", () => {
		for (const where of [
			{ fact: missing, operator: "exists", value: false },
			{ not: { fact: missing, operator: "exists" } },
			{ none: [{ fact: missing, operator: "exists" }] },
			{ fact: missing, operator: "equals", value: true },
		] as PolicyCondition[])
			for (const effect of ["allow", "deny"] as const) expect(gate(where, effect).ok).toBe(false);
	});
});

describe("registry entry capture", () => {
	test("inherited, accessor and proxied entries are refused", () => {
		const inherited = Object.create({ loader: "ctx" });
		Object.assign(inherited, { prefix: "context.durable", class: "durableContext" });
		let reads = 0;
		const accessor = {
			prefix: "context.durable",
			class: "durableContext",
			get loader() {
				reads += 1;
				return reads === 1 ? "ctx" : 42;
			},
		};
		for (const entry of [
			inherited,
			accessor,
			new Proxy({ prefix: "context.s", class: "session" }, {}),
		])
			expect(() => createDelegationFactRegistry({ version: "r", entries: [entry] })).toThrow(
				TypeError,
			);
		expect(reads).toBe(0);
	});
});

describe("G1: built-in identity facts are exact leaves", () => {
	test("subject.type / subject.id are identity; any longer path is unregistered", () => {
		expect(registry.classify("subject.type")).toEqual({ class: "identity" });
		expect(registry.classify("subject.id")).toEqual({ class: "identity" });
		for (const path of [
			"subject.type.x",
			"subject.id.x",
			"subject.type.a.b",
			"subject.id.anything",
		])
			expect(registry.classify(path)).toBeUndefined();
		// Registered subject.identity.* stays prefix-based.
		expect(registry.classify("subject.identity.tier.level")).toEqual({ class: "identity" });
	});
	test("the gate refuses longer built-in paths in allow and deny under exists:false, not, none", () => {
		for (const fact of ["subject.type.x", "subject.id.x"] as const)
			for (const where of [
				{ fact, operator: "exists", value: false },
				{ not: { fact, operator: "exists" } },
				{ none: [{ fact, operator: "exists" }] },
			] as PolicyCondition[])
				for (const effect of ["allow", "deny"] as const)
					expect(gate(where, effect)).toEqual({
						ok: false,
						code: "UNAVAILABLE",
						reason: "unregistered",
					});
		// Exact leaves remain admissible identity.
		expect(gate({ fact: "subject.type", operator: "equals", value: "user" })).toEqual({
			ok: true,
			classes: ["identity"],
			loaders: [],
		});
		expect(gate({ fact: "subject.id", operator: "exists" }, "deny")).toMatchObject({ ok: true });
	});
	test("malformed mixed node shapes fail closed (defense in depth)", () => {
		const session = { fact: "subject.session.mfa", operator: "exists", value: false };
		const raw = (where: unknown) =>
			sessionFactFree(
				{
					resources: {
						workspace: { actions: ["read"] },
						document: { parent: "workspace", actions: ["update"] },
					},
					roles: {
						r: {
							scope: "workspace",
							rules: [{ effect: "allow", permission: "document:update", where }],
						},
					},
				} as unknown as RolebookPolicy,
				[{ permission: "document:update" }],
				registry,
			);
		for (const where of [
			{ fact: "subject.id", operator: "exists", all: [session] },
			{ all: [], any: [session] },
			{ not: session, extra: 1 },
			{ fact: "subject.id" },
			{ fact: "subject.id", operator: "exists", extra: true },
		])
			expect(raw(where)).toEqual({ ok: false, code: "UNAVAILABLE", reason: "shape" });
	});
});

describe("G1 real-Core golden vectors: longer built-in paths are missing, so exists:false is TRUE", () => {
	const resource = trustedResource(
		{ type: "document", id: "d1" },
		[{ type: "workspace", id: "w1" }],
		{},
	);
	const decide = (where: PolicyCondition, effect: "allow" | "deny") => {
		const policy = definePolicy({
			resources: {
				workspace: { actions: ["read"] },
				document: { parent: "workspace", actions: ["update"] },
			},
			roles: {
				r: {
					scope: "workspace",
					rules:
						effect === "allow"
							? [{ effect: "allow", permission: "document:update", where }]
							: [
									{ effect: "allow", permission: "document:update" },
									{ effect: "deny", permission: "document:update", where },
								],
				},
			},
		});
		const code = createAuthorizer(policy)
			.bind({
				subject: { type: "user", id: "u1" },
				assignments: [
					{
						subject: { type: "user", id: "u1" },
						role: "r",
						scope: { resource: { type: "workspace", id: "w1" }, appliesTo: "descendants" },
					},
				],
			})
			.check({ permission: "document:update", resource }).code;
		return { code, gate: sessionFactFree(policy, [{ permission: "document:update" }], registry) };
	};
	for (const fact of ["subject.type.x", "subject.id.x"] as const)
		test(`${fact}: Core grants/denies on exists:false and the gate refuses first`, () => {
			const allow = decide({ fact, operator: "exists", value: false }, "allow");
			expect(allow.code).toBe("ALLOWED");
			expect(allow.gate).toEqual({ ok: false, code: "UNAVAILABLE", reason: "unregistered" });
			const deny = decide({ fact, operator: "exists", value: false }, "deny");
			expect(deny.code).toBe("EXPLICIT_DENY");
			expect(deny.gate).toEqual({ ok: false, code: "UNAVAILABLE", reason: "unregistered" });
		});
	test("exact leaves: real values exist, so exists:false is false (positive vector)", () => {
		const allow = decide({ fact: "subject.type", operator: "exists", value: false }, "allow");
		expect(allow.code).toBe("NOT_GRANTED");
		expect(allow.gate).toMatchObject({ ok: true, classes: ["identity"] });
		expect(decide({ fact: "subject.id", operator: "equals", value: "u1" }, "allow").code).toBe(
			"ALLOWED",
		);
	});
});
