import { describe, expect, test } from "bun:test";
import { definePolicy, type DecisionCode, type ResourceRef } from "@rolebook/core";
import {
	combinePartyDecisions,
	DELEGATED_PROFILES,
	DELEGATION_LIMITS,
	delegatePartyOutcome,
	profileMode,
	subjectPartyOutcome,
	type DelegationGrantRecord,
	type DelegationTuple,
} from "../src/delegated-authority-types.js";
import {
	boundsWithin,
	captureDelegatedDispatch,
	checkLeafSelection,
	concreteField,
	concretePermission,
	createDelegationGrantModel,
	DELEGATION_TUPLE_CAPTURE_NODES,
	delegatedIntentDigest,
	delegatedLookupKey,
	grantCoversTuple,
	structuralFault,
	withinManagedTargetLimit,
	validateChain,
} from "../src/delegated-grants.js";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		folder: { parent: "workspace", actions: ["read", "update"], recursive: true },
		document: { parent: "folder", actions: ["read", "update", "delete", "move"] },
		note: { actions: ["read"] },
	},
	roles: {
		editor: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "document:update" }],
		},
	},
});

const RW = { resourceWide: true, exact: [] };
const op = (permission: string, profile = "managed.update", fields: unknown = RW) => ({
	profile,
	permission,
	fields,
});
const model = createDelegationGrantModel({
	delegableOperations: [
		{ profile: "managed.update", permission: "document:update" },
		{ profile: "managed.delete", permission: "document:delete" },
		{ profile: "managed.move", permission: "document:move" },
		{ profile: "managed.update", permission: "folder:update" },
		{ profile: "check", permission: "document:update" },
	],
});
const alice: ResourceRef = { type: "user", id: "alice" };
const bob: ResourceRef = { type: "user", id: "bob" };
const carol: ResourceRef = { type: "agent", id: "carol" };
const dave: ResourceRef = { type: "agent", id: "dave" };
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const doc = { type: "document", id: "d1" };
const folder = { type: "folder", id: "f1" };

const bounds = (overrides: Record<string, unknown> = {}) => ({
	operations: [
		op("document:update"),
		op("document:delete", "managed.delete"),
		op("document:update", "check"),
	],
	modes: ["write", "check"],
	anchors: [{ resource: folder, incarnationId: "inc-f1", appliesTo: "descendants" }],
	notBefore: T0,
	expiresAt: T0 + 10 * HOUR,
	...overrides,
});

function root(hops: 0 | 1 = 1, b = bounds()): DelegationGrantRecord {
	const result = model.issueRoot({
		tenantId: "t1",
		actor: alice,
		request: { delegate: bob, audience: "aud-1", bounds: b, maxOnwardHops: hops },
		policy,
		now: T0,
	});
	if (!result.ok) throw new Error(result.reason);
	return result.grant;
}

function child(parent: DelegationGrantRecord, b = bounds(), top = parent): DelegationGrantRecord {
	const result = model.issueChild({
		tenantId: "t1",
		actor: parent.delegate,
		root: top,
		parent,
		request: { delegate: carol, bounds: b },
		policy,
		now: T0 + 1,
	});
	if (!result.ok) throw new Error(result.reason);
	return result.grant;
}

const tuple = (overrides: Partial<DelegationTuple> = {}): DelegationTuple => ({
	permission: "document:update",
	resource: doc,
	incarnationId: "inc-d1",
	ancestry: [
		{ type: "folder", id: "f1", incarnationId: "inc-f1" },
		{ type: "workspace", id: "w1", incarnationId: "inc-w1" },
	],
	...overrides,
});

describe("closed vocabularies and Core-code mapping", () => {
	const codes: DecisionCode[] = [
		"ALLOWED",
		"NOT_GRANTED",
		"EXPLICIT_DENY",
		"INVALID_REQUEST",
		"INVALID_SUBJECT",
		"INVALID_ASSIGNMENT",
		"UNKNOWN_ROLE",
		"RESOURCE_MISMATCH",
	];
	test("delegates can only continue, refuse or be unavailable; all eight codes are mapped", () => {
		expect(codes.map(delegatePartyOutcome)).toEqual([
			"continue",
			"continue",
			"REFUSED",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
		]);
		expect(delegatePartyOutcome("toString")).toBe("UNAVAILABLE");
		expect(delegatePartyOutcome(undefined)).toBe("UNAVAILABLE");
	});
	test("only the represented subject's ALLOWED permits", () => {
		expect(codes.map(subjectPartyOutcome)).toEqual([
			"ALLOWED",
			"REFUSED",
			"REFUSED",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
			"UNAVAILABLE",
		]);
		expect(subjectPartyOutcome("__proto__")).toBe("UNAVAILABLE");
	});
	test("delegate allow never substitutes for a subject allow; delegate deny always refuses", () => {
		expect(combinePartyDecisions(["ALLOWED", "ALLOWED"], "NOT_GRANTED", 2)).toBe("REFUSED");
		expect(combinePartyDecisions(["NOT_GRANTED"], "ALLOWED", 1)).toBe("ALLOWED");
		expect(combinePartyDecisions(["EXPLICIT_DENY"], "ALLOWED", 1)).toBe("REFUSED");
		expect(combinePartyDecisions(["ALLOWED", "EXPLICIT_DENY"], "ALLOWED", 2)).toBe("REFUSED");
		expect(combinePartyDecisions(["UNKNOWN_ROLE", "EXPLICIT_DENY"], "ALLOWED", 2)).toBe(
			"UNAVAILABLE",
		);
	});
	test("a missing or extra delegate decision is unavailable, never an allow", () => {
		expect(combinePartyDecisions([], "ALLOWED", 1)).toBe("UNAVAILABLE");
		expect(combinePartyDecisions([], "ALLOWED", 0)).toBe("UNAVAILABLE");
		expect(combinePartyDecisions(["ALLOWED"], "ALLOWED", 2)).toBe("UNAVAILABLE");
		expect(combinePartyDecisions(["ALLOWED", "ALLOWED"], "ALLOWED", 1)).toBe("UNAVAILABLE");
		expect(combinePartyDecisions(["ALLOWED", "ALLOWED", "ALLOWED"], "ALLOWED", 3)).toBe(
			"UNAVAILABLE",
		);
		expect(combinePartyDecisions(["ALLOWED"], "ALLOWED", 1.5)).toBe("UNAVAILABLE");
		expect(combinePartyDecisions("ALLOWED" as never, "ALLOWED", 1)).toBe("UNAVAILABLE");
	});
	test("profiles map to a closed use", () => {
		expect(DELEGATED_PROFILES.map(profileMode)).toEqual([
			"check",
			"write",
			"write",
			"write",
			"write",
			"write",
		]);
	});
	test("grammar helpers reject wildcards and patterns", () => {
		expect(concretePermission("document:update")).toBe(true);
		expect(concretePermission("document:*")).toBe(false);
		expect(concretePermission("a:b:c")).toBe(false);
		expect(concretePermission(1)).toBe(false);
		expect(concreteField("meta.title")).toBe(true);
		expect(concreteField("meta.*")).toBe(false);
		expect(concreteField(5)).toBe(false);
	});
});

describe("model configuration", () => {
	test("rejects malformed, empty, wildcard or duplicate delegable sets", () => {
		for (const options of [
			undefined,
			{},
			{ delegableOperations: [] },
			{ delegableOperations: ["document:update"] },
			{ delegableOperations: [{ profile: "managed.update", permission: "document:*" }] },
			{ delegableOperations: [{ profile: "admin", permission: "document:update" }] },
			{
				delegableOperations: [
					{ profile: "check", permission: "document:update" },
					{ profile: "check", permission: "document:update" },
				],
			},
			{ delegableOperations: [{ profile: "check", permission: "document:update" }], extra: true },
		])
			expect(() => createDelegationGrantModel(options as never)).toThrow(TypeError);
	});
	test("delegableOperations is a frozen array and cannot be mutated to widen the allowlist", () => {
		const m = createDelegationGrantModel({
			delegableOperations: [{ profile: "check", permission: "document:read" }],
		});
		expect(Array.isArray(m.delegableOperations)).toBe(true);
		expect(Object.isFrozen(m.delegableOperations)).toBe(true);
		expect(m.delegableOperations).toEqual(["check document:read"]);
		expect(m.isDelegable("check", "document:read")).toBe(true);
		expect(m.isDelegable("check", "document:delete")).toBe(false);
		expect(() => {
			(m.delegableOperations as string[]).push("check document:delete");
		}).toThrow(TypeError);
		expect(m.delegableOperations).toEqual(["check document:read"]);
		expect(m.isDelegable("check", "document:delete")).toBe(false);
		const widened = m.issueRoot({
			tenantId: "t1",
			actor: alice,
			policy,
			now: T0,
			request: {
				delegate: bob,
				audience: "aud-1",
				maxOnwardHops: 0,
				bounds: {
					operations: [{ profile: "check", permission: "document:delete", fields: RW }],
					modes: ["check"],
					anchors: [{ resource: doc, incarnationId: "inc-d1", appliesTo: "self" }],
					notBefore: T0,
					expiresAt: T0 + HOUR,
				},
			},
		});
		expect(widened.ok ? "" : `${widened.code}:${widened.reason}`).toBe(
			"REFUSED:operation_not_delegable",
		);
	});
});

describe("root issuance", () => {
	test("issuer is the root subject, depth 0, revision 1, canonical sorted bounds", () => {
		const grant = root();
		expect(grant.issuer).toEqual(alice);
		expect(grant.rootSubject).toEqual(alice);
		expect(grant.rootId).toBe(grant.id);
		expect(grant.parentId).toBeNull();
		expect(grant.depth).toBe(0);
		expect(grant.revision).toBe(1);
		expect(grant.maxOnwardHops).toBe(1);
		expect(grant.bounds.operations.map((o) => `${o.profile} ${o.permission}`)).toEqual([
			"check document:update",
			"managed.delete document:delete",
			"managed.update document:update",
		]);
		expect(grant.bounds.modes).toEqual(["check", "write"]);
		expect(Object.isFrozen(grant) && Object.isFrozen(grant.bounds)).toBe(true);
		expect(grant.id).not.toBe(grant.incarnation);
	});
	const issue = (request: unknown, now = T0) =>
		model.issueRoot({ tenantId: "t1", actor: alice, request, policy, now });
	const ok = { delegate: bob, audience: "aud-1", bounds: bounds(), maxOnwardHops: 0 };
	test.each([
		["self delegation", { ...ok, delegate: alice }, "REFUSED", "parties_not_distinct"],
		["hop budget 2", { ...ok, maxOnwardHops: 2 }, "INVALID_REQUEST", "malformed_request"],
		["extra key", { ...ok, admin: true }, "INVALID_REQUEST", "malformed_request"],
		["missing audience", { ...ok, audience: "" }, "INVALID_REQUEST", "malformed_request"],
		[
			"wildcard op",
			{ ...ok, bounds: bounds({ operations: [op("document:*")] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"unknown profile",
			{ ...ok, bounds: bounds({ operations: [op("document:update", "admin")] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"undelegable op",
			{ ...ok, bounds: bounds({ operations: [op("document:read")] }) },
			"REFUSED",
			"operation_not_delegable",
		],
		[
			"same permission, unapproved profile",
			{ ...ok, bounds: bounds({ operations: [op("document:update", "protected.update")] }) },
			"REFUSED",
			"operation_not_delegable",
		],
		[
			"undeclared op",
			{ ...ok, bounds: bounds({ operations: [op("ghost:update")] }) },
			"REFUSED",
			"operation_not_delegable",
		],
		[
			"profile use not granted",
			{ ...ok, bounds: bounds({ modes: ["write"] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"unknown mode",
			{ ...ok, bounds: bounds({ modes: ["direct"] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"empty modes",
			{ ...ok, bounds: bounds({ modes: [] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"empty anchors",
			{ ...ok, bounds: bounds({ anchors: [] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"duplicate op",
			{
				...ok,
				bounds: bounds({
					operations: [
						op("document:update"),
						op("document:update", "managed.update", { resourceWide: false, exact: ["a"] }),
					],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"duplicate anchor",
			{ ...ok, bounds: bounds({ anchors: [bounds().anchors[0], bounds().anchors[0]] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"wildcard anchor",
			{
				...ok,
				bounds: bounds({
					anchors: [
						{ resource: { type: "document", id: "d1" }, incarnationId: "i", appliesTo: "all" },
					],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"anchor without incarnation",
			{ ...ok, bounds: bounds({ anchors: [{ resource: doc, appliesTo: "self" }] }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"self anchor of another type",
			{
				...ok,
				bounds: bounds({ anchors: [{ resource: folder, incarnationId: "i", appliesTo: "self" }] }),
			},
			"REFUSED",
			"anchor_type",
		],
		[
			"descendants anchor on an unrelated type",
			{
				...ok,
				bounds: bounds({
					anchors: [
						{ resource: { type: "note", id: "n" }, incarnationId: "i", appliesTo: "descendants" },
					],
				}),
			},
			"REFUSED",
			"anchor_type",
		],
		[
			"unbound field mode",
			{
				...ok,
				bounds: bounds({ operations: [op("document:update", "managed.update", { mode: "any" })] }),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"missing field bound",
			{
				...ok,
				bounds: bounds({
					operations: [{ profile: "managed.update", permission: "document:update" }],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"field pattern",
			{
				...ok,
				bounds: bounds({
					operations: [
						op("document:update", "managed.update", { resourceWide: false, exact: ["meta.*"] }),
					],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"empty field bound",
			{
				...ok,
				bounds: bounds({
					operations: [op("document:update", "managed.update", { resourceWide: false, exact: [] })],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"duplicate field",
			{
				...ok,
				bounds: bounds({
					operations: [
						op("document:update", "managed.update", { resourceWide: false, exact: ["a", "a"] }),
					],
				}),
			},
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"inverted interval",
			{ ...ok, bounds: bounds({ notBefore: T0 + 1, expiresAt: T0 }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			"non-integer instant",
			{ ...ok, bounds: bounds({ expiresAt: T0 + 0.5 }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
		[
			// A sparse array cannot be captured at all, so the whole request is refused at capture.
			"sparse operations",
			{ ...ok, bounds: bounds({ operations: new Array(1) }) },
			"INVALID_REQUEST",
			"malformed_request",
		],
		[
			"legacy grant-wide fields key",
			{ ...ok, bounds: bounds({ fields: RW }) },
			"INVALID_REQUEST",
			"malformed_bounds",
		],
	])("%s", (_label, request, code, reason) => {
		const result = issue(request);
		expect(result.ok).toBe(false);
		if (!result.ok) expect([result.code, result.reason]).toEqual([code, reason]);
	});
	test("already-expired root refused; accessor-bearing request refused", () => {
		const expired = issue(ok, T0 + 10 * HOUR);
		expect(expired.ok ? undefined : expired.reason).toBe("already_expired");
		const sneaky = { ...ok };
		Object.defineProperty(sneaky, "delegate", { get: () => bob, enumerable: true });
		expect(issue(sneaky).ok).toBe(false);
		expect(model.issueRoot({ tenantId: "", actor: alice, request: ok, policy, now: T0 }).ok).toBe(
			false,
		);
	});
	test("recursive type may anchor descendants of its own type; field union canonical", () => {
		const result = issue({
			...ok,
			bounds: bounds({
				modes: ["write"],
				operations: [
					op("folder:update", "managed.update", { resourceWide: true, exact: ["title", "body"] }),
				],
				anchors: [{ resource: folder, incarnationId: "inc-f1", appliesTo: "descendants" }],
			}),
		});
		expect(result.ok && result.grant.bounds.operations[0]?.fields).toEqual({
			resourceWide: true,
			exact: ["body", "title"],
		});
	});
});

describe("onward issuance", () => {
	test("child issued by the parent delegate with equal bounds; no stored hop budget", () => {
		const parent = root(1);
		const grant = child(parent);
		expect(grant.issuer).toEqual(bob);
		expect(grant.rootId).toBe(parent.id);
		expect(grant.parentId).toBe(parent.id);
		expect(grant.depth).toBe(1);
		expect(grant.maxOnwardHops).toBeNull();
		expect(grant.audience).toBe(parent.audience);
		expect(grant.rootSubject).toEqual(alice);
	});
	const issue = (input: Partial<Parameters<typeof model.issueChild>[0]>) => {
		const parent = root(1);
		const result = model.issueChild({
			tenantId: "t1",
			actor: bob,
			root: parent,
			parent,
			request: { delegate: carol, bounds: bounds() },
			policy,
			now: T0 + 1,
			...input,
		});
		return result.ok ? "ok" : `${result.code}:${result.reason}`;
	};
	test("refusals", () => {
		expect(issue({ actor: alice })).toBe("REFUSED:not_issuer");
		expect(issue({ request: { delegate: alice, bounds: bounds() } })).toBe(
			"REFUSED:parties_not_distinct",
		);
		expect(issue({ request: { delegate: bob, bounds: bounds() } })).toBe(
			"REFUSED:parties_not_distinct",
		);
		expect(
			issue({
				request: {
					delegate: carol,
					bounds: bounds({ operations: [op("document:move", "managed.move")], modes: ["write"] }),
				},
			}),
		).toBe("REFUSED:widening");
		expect(
			issue({ request: { delegate: carol, bounds: bounds({ expiresAt: T0 + 11 * HOUR }) } }),
		).toBe("REFUSED:widening");
		expect(issue({ request: { delegate: carol, bounds: bounds({ notBefore: T0 - 1 }) } })).toBe(
			"REFUSED:widening",
		);
		expect(
			issue({
				request: {
					delegate: carol,
					bounds: bounds({
						operations: [
							op("document:update", "managed.update", { resourceWide: false, exact: ["a"] }),
						],
						modes: ["write"],
					}),
				},
			}),
		).toBe("REFUSED:widening");
		expect(issue({ now: T0 + 10 * HOUR })).toBe("REFUSED:outside_validity");
		expect(issue({ now: T0 - 1 })).toBe("REFUSED:outside_validity");
		expect(issue({ request: { delegate: carol, bounds: bounds(), extra: 1 } })).toBe(
			"INVALID_REQUEST:malformed_request",
		);
		expect(issue({ request: { delegate: carol, bounds: bounds({ expiresAt: T0 + 1 }) } })).toBe(
			"REFUSED:already_expired",
		);
		expect(issue({ request: { delegate: carol, bounds: bounds({ modes: ["direct"] }) } })).toBe(
			"INVALID_REQUEST:malformed_bounds",
		);
	});
	test("root with zero hops cannot have a child; revoked parent cannot issue", () => {
		const zero = root(0);
		const noHops = model.issueChild({
			tenantId: "t1",
			actor: bob,
			root: zero,
			parent: zero,
			request: { delegate: carol, bounds: bounds() },
			policy,
			now: T0 + 1,
		});
		expect(noHops.ok ? "" : noHops.reason).toBe("hops");
		const revoked = { ...root(1), revokedAt: T0 };
		const result = model.issueChild({
			tenantId: "t1",
			actor: bob,
			root: revoked,
			parent: revoked,
			request: { delegate: carol, bounds: bounds() },
			policy,
			now: T0 + 1,
		});
		expect(result.ok ? "" : result.reason).toBe("revoked");
	});
	test("depth-1 child cannot issue a grandchild", () => {
		const top = root(1);
		const first = child(top);
		const grandchild = model.issueChild({
			tenantId: "t1",
			actor: carol,
			root: top,
			parent: first,
			request: { delegate: dave, bounds: bounds() },
			policy,
			now: T0 + 2,
		});
		expect(grandchild.ok ? "" : `${grandchild.code}:${grandchild.reason}`).toBe("REFUSED:hops");
	});
	test("corrupt or foreign parent rows are unavailable, not refused", () => {
		const top = root(1);
		const foreign = model.issueChild({
			tenantId: "t2",
			actor: bob,
			root: top,
			parent: top,
			request: { delegate: carol, bounds: bounds() },
			policy,
			now: T0 + 1,
		});
		expect(foreign.ok ? "" : foreign.code).toBe("UNAVAILABLE");
		const dangling = { ...child(top), parentId: "elsewhere" };
		const result = model.issueChild({
			tenantId: "t1",
			actor: carol,
			root: top,
			parent: dangling,
			request: { delegate: dave, bounds: bounds() },
			policy,
			now: T0 + 2,
		});
		expect(result.ok ? "" : result.code).toBe("UNAVAILABLE");
	});
	test("a self restriction of a descendants anchor narrows; another resource does not", () => {
		const top = root(1);
		const narrower = bounds({
			modes: ["write"],
			operations: [op("folder:update")],
			anchors: [{ resource: folder, incarnationId: "inc-f1", appliesTo: "self" }],
		});
		const parent = root(
			1,
			bounds({ modes: ["write"], operations: [op("folder:update"), op("document:update")] }),
		);
		expect(child(parent, narrower).bounds.anchors[0]?.appliesTo).toBe("self");
		const other = model.issueChild({
			tenantId: "t1",
			actor: bob,
			root: top,
			parent: top,
			request: {
				delegate: carol,
				bounds: bounds({
					anchors: [
						{
							resource: { type: "folder", id: "f2" },
							incarnationId: "inc-f1",
							appliesTo: "descendants",
						},
					],
				}),
			},
			policy,
			now: T0 + 1,
		});
		expect(other.ok ? "" : other.reason).toBe("widening");
		const otherIncarnation = model.issueChild({
			tenantId: "t1",
			actor: bob,
			root: top,
			parent: top,
			request: {
				delegate: carol,
				bounds: bounds({
					anchors: [{ resource: folder, incarnationId: "inc-f1-old", appliesTo: "descendants" }],
				}),
			},
			policy,
			now: T0 + 1,
		});
		expect(otherIncarnation.ok ? "" : otherIncarnation.reason).toBe("widening");
	});
});

describe("bounds algebra", () => {
	test("equality is attenuation; every dimension must be a subset", () => {
		const parent = root().bounds;
		expect(boundsWithin(parent, parent)).toBe(true);
		const fieldsOf = (fields: unknown) =>
			root(
				0,
				bounds({ modes: ["write"], operations: [op("document:update", "managed.update", fields)] }),
			).bounds;
		const union = fieldsOf({ resourceWide: true, exact: ["a", "b"] });
		const exactOnly = fieldsOf({ resourceWide: false, exact: ["a"] });
		const wideOnly = fieldsOf({ resourceWide: true, exact: [] });
		expect(boundsWithin(exactOnly, union)).toBe(true);
		expect(boundsWithin(wideOnly, union)).toBe(true);
		expect(boundsWithin(union, exactOnly)).toBe(false);
		expect(boundsWithin(wideOnly, exactOnly)).toBe(false);
		expect(boundsWithin(exactOnly, wideOnly)).toBe(false);
		const checkOnly = root(
			0,
			bounds({ modes: ["check"], operations: [op("document:update", "check")] }),
		).bounds;
		expect(boundsWithin(checkOnly, parent)).toBe(true);
		expect(boundsWithin(parent, checkOnly)).toBe(false);
		// The same permission under another profile is not a subset.
		const asCheck = root(0, bounds({ operations: [op("document:update", "check")] })).bounds;
		const asWrite = root(
			0,
			bounds({ modes: ["write"], operations: [op("document:update")] }),
		).bounds;
		expect(boundsWithin(asCheck, asWrite)).toBe(false);
	});
});

describe("narrowing", () => {
	const plan = (
		chain: DelegationGrantRecord[],
		request: unknown,
		actor = alice,
		expectedRevision = 1,
	) => model.planNarrowing({ actor, chain, expectedRevision, request, policy, now: T0 + 2 });
	test("issuer or root subject may remove bounds and shorten expiry; revision increments", () => {
		const top = root(1);
		const result = plan([top], {
			bounds: bounds({
				modes: ["write"],
				operations: [op("document:update")],
				expiresAt: T0 + HOUR,
			}),
		});
		expect(
			result.ok && [
				result.grant.revision,
				result.grant.bounds.operations.length,
				result.revokeDepthAbove,
			],
		).toEqual([2, 1, undefined]);
		const sub = child(top);
		expect(
			plan(
				[top, sub],
				{ bounds: bounds({ modes: ["write"], operations: [op("document:update")] }) },
				bob,
			).ok,
		).toBe(true);
		expect(
			plan(
				[top, sub],
				{ bounds: bounds({ modes: ["write"], operations: [op("document:update")] }) },
				alice,
			).ok,
		).toBe(true);
		const byDelegate = plan(
			[top, sub],
			{ bounds: bounds({ modes: ["write"], operations: [op("document:update")] }) },
			carol,
		);
		expect(byDelegate.ok ? "" : byDelegate.reason).toBe("not_issuer");
	});
	test("lowering the root hop budget plans descendant revocation", () => {
		const result = plan([root(1)], { maxOnwardHops: 0 });
		expect(result.ok && [result.grant.maxOnwardHops, result.revokeDepthAbove]).toEqual([0, 0]);
	});
	test.each([
		[
			"widening",
			{
				bounds: bounds({
					operations: [...bounds().operations, op("document:move", "managed.move")],
				}),
			},
			"widening",
		],
		["longer expiry", { bounds: bounds({ expiresAt: T0 + 11 * HOUR }) }, "widening"],
		["raising hops", { maxOnwardHops: 2 }, "hops"],
		["no change", { bounds: bounds() }, "no_change"],
		["empty", {}, "malformed_request"],
		["fixed field", { delegate: carol }, "malformed_request"],
		["bad bounds", { bounds: { operations: [] } }, "malformed_bounds"],
	])("%s refused", (_label, request, reason) => {
		const result = plan([root(1)], request);
		expect(result.ok ? "" : result.reason).toBe(reason);
	});
	test("child hop budget is not narrowable; stale revision conflicts; revoked refused; corrupt unavailable", () => {
		const top = root(1);
		const sub = child(top);
		const hops = plan([top, sub], { maxOnwardHops: 0 }, bob);
		expect(hops.ok ? "" : hops.reason).toBe("hops");
		const stale = plan([top], { maxOnwardHops: 0 }, alice, 7);
		expect(stale.ok ? "" : stale.code).toBe("CONFLICT");
		const revoked = plan([{ ...top, revokedAt: T0 }], { maxOnwardHops: 0 });
		expect(revoked.ok ? "" : revoked.reason).toBe("revoked");
		const corrupt = plan([{ ...top, depth: 1 as 0 }], { maxOnwardHops: 0 });
		expect(corrupt.ok ? "" : corrupt.code).toBe("UNAVAILABLE");
		expect(plan([], { maxOnwardHops: 0 }).ok).toBe(false);
	});
	test("revocation authority: root subject or issuer only", () => {
		const top = root(1);
		const sub = child(top);
		expect(model.mayRevoke(alice, [top])).toBe(true);
		expect(model.mayRevoke(bob, [top])).toBe(false);
		expect(model.mayRevoke(bob, [top, sub])).toBe(true);
		expect(model.mayRevoke(alice, [top, sub])).toBe(true);
		expect(model.mayRevoke(carol, [top, sub])).toBe(false);
		expect(model.mayRevoke(alice, [])).toBe(false);
		expect(model.mayRevoke({ type: "user" } as ResourceRef, [top])).toBe(false);
	});
});

describe("resolver stages 2-3", () => {
	const dispatch = (overrides: Record<string, unknown> = {}) =>
		captureDelegatedDispatch({
			mode: "delegated",
			representedSubject: alice,
			actor: carol,
			grantId: "",
			audience: "aud-1",
			...overrides,
		});
	test("dispatch capture refuses malformed selectors; no direct fallback", () => {
		expect(dispatch({ grantId: "g" })?.mode).toBe("delegated");
		expect(dispatch()).toBeUndefined();
		expect(dispatch({ grantId: "g", mode: "direct" })).toBeUndefined();
		expect(dispatch({ grantId: "g", extra: 1 })).toBeUndefined();
		expect(dispatch({ grantId: "g", actor: { type: "agent" } })).toBeUndefined();
		expect(captureDelegatedDispatch(null)).toBeUndefined();
	});
	test("leaf selection refuses identically for unknown, actor, subject, audience, mode and profile", () => {
		const writeOnly = bounds({ modes: ["write"], operations: [op("document:update")] });
		const top = root(1, writeOnly);
		const leaf = child(top, writeOnly);
		const d = dispatch({ grantId: leaf.id });
		if (!d) throw new Error("dispatch");
		const reason = (r: ReturnType<typeof checkLeafSelection>) =>
			r.ok ? "ok" : `${r.code}:${r.reason}`;
		expect(reason(checkLeafSelection(leaf, d, carol, "managed.update", "aud-1"))).toBe("ok");
		expect(reason(checkLeafSelection(undefined, d, carol, "managed.update", "aud-1"))).toBe(
			"REFUSED:unknown",
		);
		expect(reason(checkLeafSelection(top, d, carol, "managed.update", "aud-1"))).toBe(
			"REFUSED:unknown",
		);
		expect(reason(checkLeafSelection(leaf, d, dave, "managed.update", "aud-1"))).toBe(
			"REFUSED:actor",
		);
		expect(
			reason(checkLeafSelection(leaf, { ...d, actor: dave }, dave, "managed.update", "aud-1")),
		).toBe("REFUSED:actor");
		expect(
			reason(
				checkLeafSelection(
					leaf,
					{ ...d, representedSubject: bob },
					carol,
					"managed.update",
					"aud-1",
				),
			),
		).toBe("REFUSED:subject");
		// Caller's claimed audience mismatches the trusted receiving audience.
		expect(
			reason(
				checkLeafSelection(leaf, { ...d, audience: "aud-2" }, carol, "managed.update", "aud-1"),
			),
		).toBe("REFUSED:audience");
		// I-4: Replaying an unchanged valid request at another service (receivingAudience = "aud-2")
		// is refused even though dispatch.audience === leaf.audience === "aud-1".
		expect(reason(checkLeafSelection(leaf, d, carol, "managed.update", "aud-2"))).toBe(
			"REFUSED:audience",
		);
		// Missing/invalid trusted receiving audience fails closed.
		expect(reason(checkLeafSelection(leaf, d, carol, "managed.update", ""))).toBe(
			"REFUSED:audience",
		);
		expect(reason(checkLeafSelection(leaf, d, carol, "check", "aud-1"))).toBe("REFUSED:mode");
		expect(reason(checkLeafSelection(leaf, d, carol, "admin" as never, "aud-1"))).toBe(
			"REFUSED:profile",
		);
		expect(reason(checkLeafSelection(leaf, d, carol, "managed.delete", "aud-1"))).toBe(
			"REFUSED:profile",
		);
	});
	test("valid chain yields an ordered witness with the earliest expiry", () => {
		const top = root(1);
		const leaf = child(top, bounds({ expiresAt: T0 + 2 * HOUR }));
		const result = validateChain({
			tenantId: "t1",
			delegableOperations: model.delegableOperations,
			receivingAudience: "aud-1",
			chain: [top, leaf],
			profile: "managed.update",
			tuples: [tuple()],
			now: T0 + 5,
		});
		expect(result.ok && result.witness.chain.map((w) => w.id)).toEqual([top.id, leaf.id]);
		expect(result.ok && result.witness.chainExpiresAt).toBe(T0 + 2 * HOUR);
		const wrongAudience = validateChain({
			tenantId: "t1",
			delegableOperations: model.delegableOperations,
			receivingAudience: "aud-2",
			chain: [top, leaf],
			profile: "managed.update",
			tuples: [tuple()],
			now: T0 + 5,
		});
		expect(wrongAudience.ok ? "ok" : `${wrongAudience.code}:${wrongAudience.reason}`).toBe(
			"REFUSED:audience",
		);
	});
	const outcome = (
		chain: DelegationGrantRecord[],
		overrides: Partial<Parameters<typeof validateChain>[0]> = {},
	) => {
		const r = validateChain({
			tenantId: "t1",
			delegableOperations: model.delegableOperations,
			receivingAudience: "aud-1",
			chain,
			profile: "managed.update",
			tuples: [tuple()],
			now: T0 + 5,
			...overrides,
		});
		return r.ok ? "ok" : `${r.code}:${r.reason}`;
	};
	test("revocation, time and hop budget refuse", () => {
		const top = root(1);
		const leaf = child(top);
		expect(outcome([top, { ...leaf, revokedAt: T0 }])).toBe("REFUSED:revoked");
		expect(outcome([{ ...top, revokedAt: T0 }, leaf])).toBe("REFUSED:revoked");
		expect(outcome([top, leaf], { now: T0 + 10 * HOUR })).toBe("REFUSED:time");
		expect(outcome([top, leaf], { now: T0 - 1 })).toBe("REFUSED:time");
		expect(outcome([{ ...top, maxOnwardHops: 0 }, leaf])).toBe("REFUSED:hops");
		expect(outcome([top, leaf], { profile: "check", tuples: [tuple()] })).toBe("ok");
		const writeOnly = root(1, bounds({ modes: ["write"], operations: [op("document:update")] }));
		expect(outcome([writeOnly], { profile: "check" })).toBe("REFUSED:mode");
		expect(outcome([top], { profile: "admin" as never })).toBe("REFUSED:malformed_tuples");
	});
	test("parent narrowed after issuance invalidates the wider child", () => {
		const top = root(1);
		const leaf = child(top);
		const plan = model.planNarrowing({
			actor: alice,
			chain: [top],
			expectedRevision: 1,
			request: {
				bounds: bounds({ modes: ["write"], operations: [op("document:delete", "managed.delete")] }),
			},
			policy,
			now: T0 + 3,
		});
		if (!plan.ok) throw new Error("plan");
		expect(
			outcome([plan.grant, leaf], {
				profile: "managed.delete",
				tuples: [tuple({ permission: "document:delete" })],
			}),
		).toBe("REFUSED:widening");
	});
	test("tuple coverage: operation, field mode, anchors and incarnations", () => {
		const top = root(0);
		// A tuple outside the factory's closed delegable set refuses before any grant is consulted.
		expect(outcome([top], { tuples: [tuple({ permission: "document:move" })] })).toBe(
			"REFUSED:operation_not_delegable",
		);
		expect(
			outcome([top], {
				tuples: [
					tuple({
						permission: "folder:update",
						resource: folder,
						incarnationId: "inc-f1",
						ancestry: [],
					}),
				],
			}),
		).toBe("REFUSED:bounds");
		expect(outcome([top], { tuples: [tuple({ field: "title" })] })).toBe("REFUSED:bounds");
		expect(
			outcome([top], {
				tuples: [tuple({ ancestry: [{ type: "folder", id: "f1", incarnationId: "inc-old" }] })],
			}),
		).toBe("REFUSED:bounds");
		expect(outcome([top], { tuples: [tuple({ ancestry: [] })] })).toBe("REFUSED:bounds");
		expect(
			outcome([top], {
				profile: "managed.delete",
				tuples: [tuple({ permission: "document:delete" })],
			}),
		).toBe("ok");
		// Permission text granted under one profile never covers another profile.
		expect(outcome([top], { profile: "managed.delete", tuples: [tuple()] })).toBe(
			"REFUSED:operation_not_delegable",
		);
		expect(outcome([top], { profile: "protected.update", tuples: [tuple()] })).toBe(
			"REFUSED:operation_not_delegable",
		);
		expect(grantCoversTuple(top, "managed.delete", tuple())).toBe(false);
		expect(grantCoversTuple(top, "protected.update", tuple())).toBe(false);
		// Delegable under the factory and the grant's mode, but not granted under that profile.
		const updateOnly = root(0, bounds({ operations: [op("document:update")] }));
		expect(outcome([updateOnly], { profile: "check" })).toBe("REFUSED:bounds");
		expect(outcome([top], { delegableOperations: new Set<string>() })).toBe(
			"REFUSED:operation_not_delegable",
		);
		expect(outcome([top], { tuples: [] })).toBe("REFUSED:malformed_tuples");
		expect(outcome([top], { tuples: [{ ...tuple(), extra: 1 } as DelegationTuple] })).toBe(
			"REFUSED:malformed_tuples",
		);
		expect(outcome([top], { now: Number.NaN })).toBe("REFUSED:malformed_tuples");
		const exact = root(
			0,
			bounds({
				modes: ["write"],
				operations: [
					op("document:update", "managed.update", { resourceWide: false, exact: ["title"] }),
				],
				anchors: [{ resource: doc, incarnationId: "inc-d1", appliesTo: "self" }],
			}),
		);
		const covers = (t: DelegationTuple) => grantCoversTuple(exact, "managed.update", t);
		expect(covers(tuple({ field: "title" }))).toBe(true);
		expect(covers(tuple({ field: "body" }))).toBe(false);
		expect(covers(tuple())).toBe(false);
		expect(covers(tuple({ field: "title", incarnationId: "inc-d1-recreated" }))).toBe(false);
		expect(covers(tuple({ field: "title", resource: { type: "folder", id: "d1" } }))).toBe(false);
		const union = root(
			0,
			bounds({
				modes: ["write"],
				operations: [
					op("document:update", "managed.update", { resourceWide: true, exact: ["title"] }),
				],
			}),
		);
		expect(grantCoversTuple(union, "managed.update", tuple())).toBe(true);
		expect(grantCoversTuple(union, "managed.update", tuple({ field: "title" }))).toBe(true);
		expect(grantCoversTuple(union, "managed.update", tuple({ field: "body" }))).toBe(false);
	});
	test("structural corruption is unavailable before any refusal", () => {
		const top = root(1);
		const leaf = child(top);
		const corrupt: [string, DelegationGrantRecord[]][] = [
			["length", []],
			["length", [top, leaf, leaf]],
			["root", [{ ...top, parentId: "x" }]],
			["root", [{ ...top, issuer: bob }]],
			["root", [{ ...top, maxOnwardHops: null }]],
			["relation", [top, { ...leaf, tenantId: "t2" }]],
			["relation", [top, { ...leaf, audience: "other" }]],
			["relation", [top, { ...leaf, rootSubject: bob }]],
			["relation", [top, { ...leaf, revision: 0 }]],
			["link", [top, { ...leaf, parentId: "other" }]],
			["link", [top, { ...leaf, maxOnwardHops: 1 }]],
			["link", [top, { ...leaf, issuer: alice }]],
			["parties", [top, { ...leaf, delegate: alice }]],
			["parties", [top, { ...leaf, delegate: bob }]],
		];
		for (const [reason, chain] of corrupt) {
			expect(structuralFault(chain, "t1")).toBe(reason);
			expect(outcome(chain.map((g) => ({ ...g, revokedAt: T0 })))).toBe(`UNAVAILABLE:${reason}`);
		}
	});
});

describe("stable outcome identity", () => {
	const key = (overrides: Partial<Parameters<typeof delegatedLookupKey>[0]> = {}) =>
		delegatedLookupKey({
			tenantId: "t1",
			idempotencyKey: "k1",
			actor: carol,
			representedSubject: alice,
			profile: "managed.update",
			...overrides,
		});
	test("binds tenant, key, actor, subject and profile only", () => {
		const base = key();
		expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(key()).toBe(base);
		for (const changed of [
			key({ tenantId: "t2" }),
			key({ idempotencyKey: "k2" }),
			key({ actor: dave }),
			key({ representedSubject: bob }),
			key({ profile: "managed.delete" }),
		])
			expect(changed).not.toBe(base);
		expect(() => key({ profile: "admin" as never })).toThrow(TypeError);
		expect(() => key({ idempotencyKey: "" })).toThrow(TypeError);
	});
	test("intent digest is key-order independent, payload sensitive and grant independent", () => {
		const a = delegatedIntentDigest({
			profile: "managed.update",
			intent: { resource: doc, payload: { a: 1, b: 2 } },
		});
		const b = delegatedIntentDigest({
			profile: "managed.update",
			intent: { payload: { b: 2, a: 1 }, resource: doc },
		});
		expect(a).toBe(b);
		expect(
			delegatedIntentDigest({
				profile: "managed.update",
				intent: { resource: doc, payload: { a: 2, b: 2 } },
			}),
		).not.toBe(a);
		expect(
			delegatedIntentDigest({
				profile: "managed.delete",
				intent: { resource: doc, payload: { a: 1, b: 2 } },
			}),
		).not.toBe(a);
		expect(() => delegatedIntentDigest({ profile: "x" as never, intent: {} })).toThrow(TypeError);
	});
});

describe("one-shot capture of untrusted request values (invariant 9)", () => {
	const okRequest = () => ({
		delegate: bob,
		audience: "aud-1",
		bounds: bounds(),
		maxOnwardHops: 1,
	});
	const reasonOf = (r: { ok: boolean; code?: string; reason?: string }) =>
		r.ok ? "ok" : `${r.code}:${r.reason}`;

	test("counterexample: a proxy delegate that flips to the actor cannot mint a self-grant", () => {
		let reads = 0;
		const target = { type: "user", id: "bob" };
		const flipping = new Proxy(target, {
			get(object, key) {
				reads += 1;
				return key === "id" && reads > 4 ? "alice" : Reflect.get(object, key);
			},
			getOwnPropertyDescriptor(object, key) {
				reads += 1;
				const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
				return descriptor && key === "id" && reads > 4
					? { ...descriptor, value: "alice" }
					: descriptor;
			},
		});
		const result = model.issueRoot({
			tenantId: "t1",
			actor: alice,
			request: { ...okRequest(), delegate: flipping },
			policy,
			now: T0,
		});
		expect(reasonOf(result)).toBe("INVALID_REQUEST:malformed_request");
	});

	test("getters, throwing traps, symbols and inherited keys are refused as INVALID_REQUEST, never thrown", () => {
		const throwing = new Proxy(okRequest(), {
			ownKeys() {
				throw new Error("hostile trap");
			},
		});
		let getterReads = 0;
		const getter = {
			...okRequest(),
			get audience() {
				getterReads += 1;
				return "aud-1";
			},
		};
		const inherited = Object.assign(Object.create({ delegate: bob }), {
			audience: "aud-1",
			bounds: bounds(),
			maxOnwardHops: 1,
		});
		const symbolKeyed = { ...okRequest(), [Symbol("x")]: 1 };
		for (const request of [throwing, getter, inherited, symbolKeyed]) {
			let result: ReturnType<typeof model.issueRoot> | undefined;
			expect(() => {
				result = model.issueRoot({ tenantId: "t1", actor: alice, request, policy, now: T0 });
			}).not.toThrow();
			expect(reasonOf(result as never)).toBe("INVALID_REQUEST:malformed_request");
		}
		expect(getterReads).toBe(0);
		// Hostile bounds through the direct capture entry point.
		const hostileBounds = new Proxy(bounds(), {
			getOwnPropertyDescriptor() {
				throw new Error("trap");
			},
		});
		expect(reasonOf(model.captureBounds(hostileBounds, policy))).toBe(
			"INVALID_REQUEST:malformed_bounds",
		);
		expect(reasonOf(model.captureBounds(bounds({ operations: new Array(1) }), policy))).toBe(
			"INVALID_REQUEST:malformed_bounds",
		);
	});

	test("child issuance and narrowing capture once; a hostile actor value is refused", () => {
		const top = root(1);
		const flippingActor = new Proxy({ type: "user", id: "bob" }, {});
		const childResult = model.issueChild({
			tenantId: "t1",
			actor: flippingActor,
			root: top,
			parent: top,
			request: { delegate: carol, bounds: bounds() },
			policy,
			now: T0 + 1,
		});
		expect(reasonOf(childResult)).toBe("INVALID_REQUEST:malformed_request");
		const narrowed = model.planNarrowing({
			actor: alice,
			chain: [top],
			expectedRevision: 1,
			request: new Proxy({ maxOnwardHops: 0 }, {}),
			policy,
			now: T0 + 1,
		});
		expect(reasonOf(narrowed)).toBe("INVALID_REQUEST:malformed_request");
		expect(model.mayRevoke(new Proxy(alice, {}), [top])).toBe(false);
		// The captured record never aliases the caller's objects.
		const delegate = { type: "user", id: "bob" };
		const request = { ...okRequest(), delegate };
		const issued = model.issueRoot({ tenantId: "t1", actor: alice, request, policy, now: T0 });
		delegate.id = "alice";
		expect(issued.ok && issued.grant.delegate).toEqual({ type: "user", id: "bob" });
	});

	test("tuples and lookup identity are captured; hostile tuples refuse, never throw", () => {
		const top = root(0);
		const hostile = new Proxy([tuple()], {});
		expect(
			validateChain({
				tenantId: "t1",
				delegableOperations: model.delegableOperations,
				receivingAudience: "aud-1",
				chain: [top],
				profile: "managed.update",
				tuples: hostile,
				now: T0 + 5,
			}),
		).toMatchObject({ ok: false, code: "REFUSED", reason: "malformed_tuples" });
		expect(() =>
			delegatedLookupKey(
				new Proxy(
					{
						tenantId: "t1",
						idempotencyKey: "k",
						actor: alice,
						representedSubject: bob,
						profile: "check",
					},
					{},
				) as never,
			),
		).toThrow(TypeError);
		expect(() =>
			delegatedIntentDigest({ profile: "check", intent: { a: new Proxy({}, {}) } }),
		).toThrow(TypeError);
	});
});

describe("C1: the full declared tuple domain (256 tuples x 16 ancestors, optional field) is captured", () => {
	/** A maximal valid tuple: 15 nested folders under the workspace, so ancestry length is 16. */
	const maxTuple = (
		index: number,
		ancestors: number = DELEGATION_LIMITS.maxAncestry,
	): DelegationTuple => ({
		permission: "document:update",
		resource: { type: "document", id: `d${index}` },
		incarnationId: `inc-d${index}`,
		field: "title",
		ancestry: Array.from({ length: ancestors }, (_, depth) =>
			depth === ancestors - 1
				? { type: "workspace", id: "w1", incarnationId: "inc-w1" }
				: depth === ancestors - 2
					? { type: "folder", id: "f1", incarnationId: "inc-f1" }
					: { type: "folder", id: `f-${index}-${depth}`, incarnationId: `inc-f-${index}-${depth}` },
		),
	});
	const grant = () =>
		root(
			0,
			bounds({
				modes: ["write"],
				operations: [
					op("document:update", "managed.update", { resourceWide: true, exact: ["title"] }),
				],
			}),
		);
	const validate = (tuples: readonly DelegationTuple[]) => {
		const r = validateChain({
			tenantId: "t1",
			delegableOperations: model.delegableOperations,
			receivingAudience: "aud-1",
			chain: [grant()],
			profile: "managed.update",
			tuples,
			now: T0 + 5,
		});
		return r.ok ? "ok" : `${r.code}:${r.reason}`;
	};
	test("managed batches count targets separately from their concrete fields", () => {
		expect(
			withinManagedTargetLimit(
				"managed.updates",
				Array.from({ length: 256 }, (_, i) => maxTuple(i % 32)),
			),
		).toBe(true);
		expect(
			withinManagedTargetLimit(
				"managed.updates",
				Array.from({ length: 33 }, (_, i) => maxTuple(i)),
			),
		).toBe(false);
	});
	test("the documented cap equals the exact maximal valid node count", () => {
		expect(DELEGATION_LIMITS.maxTuples).toBe(256);
		expect(DELEGATION_LIMITS.maxAncestry).toBe(16);
		expect(DELEGATION_TUPLE_CAPTURE_NODES).toBe(18_433);
	});
	test("exactly 256 tuples at ancestry 16 with fields are valid and covered", () => {
		const tuples = Array.from({ length: 256 }, (_, i) => maxTuple(i));
		expect(validate(tuples)).toBe("ok");
		// Also without the optional field (resource-wide part of the union bound).
		expect(validate(tuples.map(({ field: _field, ...rest }) => rest))).toBe("ok");
	});
	test("one over either declared limit is refused, never captured past the cap", () => {
		expect(validate(Array.from({ length: 257 }, (_, i) => maxTuple(i)))).toBe(
			"REFUSED:malformed_tuples",
		);
		expect(validate([maxTuple(0, 17)])).toBe("REFUSED:malformed_tuples");
		// A hostile batch that is node-heavy within the tuple count stays bounded by the cap.
		const heavy = Array.from({ length: 256 }, (_, i) => ({
			...maxTuple(i),
			extra: Array.from({ length: 64 }, () => "x"),
		}));
		expect(validate(heavy as unknown as DelegationTuple[])).toBe("REFUSED:malformed_tuples");
	});
});
