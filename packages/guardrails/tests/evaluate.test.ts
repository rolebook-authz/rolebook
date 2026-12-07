import { describe, expect, test } from "bun:test";
import { readField } from "../src/evaluate.js";
import {
	type ApprovalGrant,
	createGuardedAuthorizer,
	createGuardrails,
	type GuardedCheckEvent,
	type GuardrailPolicy,
} from "../src/index.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	loadedGrant,
	org,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

const subject = { ...alice, attributes: { mfa: true, groups: ["ops", "sre"] } };

function guarded(policies: GuardrailPolicy[], context: Record<string, unknown> = {}) {
	return createGuardedAuthorizer(authorizer, createGuardrails(set(...policies))).bind({
		subject,
		principals: [platform],
		assignments: [assignment(alice)],
		context,
	});
}

const grant = (patch: Partial<ApprovalGrant> = {}): ApprovalGrant =>
	loadedGrant({
		requestId: "apr_1",
		policyId: "prod-deploys",
		subject: alice,
		permission: "service:deploy",
		resource: { type: "service", id: "billing-api" },
		ancestors: [{ type: "environment", id: "production" }, org],
		approvedBy: bob,
		expiresAt: "2999-01-01T00:00:00.000Z",
		readAt: "2026-01-01T00:00:00.000Z",
		...patch,
	});

describe("decide", () => {
	test("allows what no policy matches", () => {
		const decision = guarded([prodDeploys]).check({
			permission: "service:deploy",
			resource: service("staging"),
		});
		expect(decision).toMatchObject({ allowed: true, code: "ALLOWED", enforced: [], notify: [] });
	});

	test("requires approval in production", () => {
		const decision = guarded([prodDeploys]).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(decision.allowed).toBe(false);
		expect(decision.code).toBe("APPROVAL_REQUIRED");
		expect(decision.reason).toContain("prod-deploys");
		expect(decision.approvals).toEqual([
			{
				policyId: "prod-deploys",
				revision: 7,
				approvers:
					prodDeploys.effect.type === "requireApproval" ? prodDeploys.effect.approvers : [],
				requestTtlSeconds: 900,
				grantTtlSeconds: 900,
			},
		]);
		expect(decision.decision.allowed).toBe(true);
	});

	test("an unexpired matching grant lets it through", () => {
		const decision = guarded([prodDeploys]).check(
			{ permission: "service:deploy", resource: service("production") },
			{ grants: [grant()] },
		);
		expect(decision).toMatchObject({ allowed: true, code: "APPROVED" });
		expect(decision.enforced[0]?.approvedBy).toEqual({ requestId: "apr_1", approver: bob });
	});

	test.each([
		["expired", { expiresAt: "2000-01-01T00:00:00.000Z" }],
		["other policy", { policyId: "other" }],
		["other permission", { permission: "service:delete" }],
		["other subject", { subject: bob }],
		["other resource", { resource: { type: "service", id: "docs" } }],
		[
			"other tenant",
			{
				ancestors: [
					{ type: "environment", id: "production" },
					{ type: "organization", id: "org_2" },
				],
			},
		],
		["shorter ancestry", { ancestors: [org] }],
		["field", { field: "title" }],
		["unreadable expiry", { expiresAt: "soon" }],
		["unreadable read time", { readAt: "earlier" }],
		[
			"read after it expired",
			{ expiresAt: "2026-01-01T00:00:00.000Z", readAt: "2026-01-02T00:00:00.000Z" },
		],
	])("a grant for an %s does not count", (_name, patch) => {
		const decision = guarded([prodDeploys]).check(
			{ permission: "service:deploy", resource: service("production") },
			{ grants: [grant(patch)] },
		);
		expect(decision.code).toBe("APPROVAL_REQUIRED");
	});

	test("an enabled exception allows and notifies", () => {
		const decision = guarded([prodDeploys], { incident: "sev1" }).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(decision).toMatchObject({ allowed: true, code: "ALLOWED", notify: ["#incidents"] });
		expect(decision.enforced[0]).toMatchObject({ effect: "exception", exceptionId: "sev1" });
	});

	test("a disabled exception is ignored", () => {
		const policy: GuardrailPolicy = {
			...prodDeploys,
			except: [
				{ id: "sev1", enabled: false, when: [{ field: "context.incident", operator: "exists" }] },
			],
		};
		const decision = guarded([policy], { incident: "sev1" }).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(decision.code).toBe("APPROVAL_REQUIRED");
	});

	test("an exception without a notify target notifies nobody", () => {
		const policy: GuardrailPolicy = {
			...prodDeploys,
			except: [
				{ id: "sev1", enabled: true, when: [{ field: "context.incident", operator: "exists" }] },
			],
		};
		const decision = guarded([policy], { incident: "sev1" }).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(decision).toMatchObject({ allowed: true, notify: [] });
	});

	test("a missing fact applies the policy but never an exception", () => {
		const policy: GuardrailPolicy = {
			id: "pii",
			name: "Block bulk PII export",
			status: "enforced",
			when: [{ field: "resource.attributes.rows", operator: "greaterThan", values: [500] }],
			effect: { type: "block", message: "Too many rows" },
			except: [
				{
					id: "dpo",
					enabled: true,
					when: [{ field: "subject.attributes.dpo", operator: "isAnyOf", values: [true] }],
				},
			],
		};
		const decision = guarded([policy]).check({
			permission: "service:read",
			resource: service("staging"),
		});
		expect(decision).toMatchObject({ allowed: false, code: "BLOCKED", message: "Too many rows" });
		expect(decision.enforced[0]).toMatchObject({ effect: "block", uncertain: true });
		const small = guarded([policy]).check({
			permission: "service:read",
			resource: service("staging", "x", { rows: 20 }),
		});
		expect(small.code).toBe("ALLOWED");
	});

	test("block wins over approval, and reports every enforced match", () => {
		const block: GuardrailPolicy = {
			id: "no-delete",
			name: "No deletes",
			status: "enforced",
			when: [{ field: "action", operator: "isAnyOf", values: ["deploy"] }],
			effect: { type: "block" },
		};
		const decision = guarded([prodDeploys, block]).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(decision.code).toBe("BLOCKED");
		expect(decision.message).toBeUndefined();
		expect(decision.enforced.map((entry) => entry.effect)).toEqual(["requireApproval", "block"]);
	});

	test("monitor mode reports without changing the decision; drafts are ignored", () => {
		const monitor: GuardrailPolicy = { ...prodDeploys, id: "watch", status: "monitor" };
		const watchBlock: GuardrailPolicy = {
			id: "watch-block",
			name: "Would block",
			status: "monitor",
			when: [{ field: "resource.type", operator: "isAnyOf", values: ["service"] }],
			effect: { type: "block" },
		};
		const watchNotify: GuardrailPolicy = {
			...watchBlock,
			id: "watch-notify",
			effect: { type: "notify", target: "#watch" },
		};
		const watchException: GuardrailPolicy = { ...prodDeploys, id: "watch-sev", status: "monitor" };
		const draft: GuardrailPolicy = { ...watchBlock, id: "draft", status: "draft" };
		const decision = guarded([monitor, watchBlock, watchNotify, watchException, draft], {
			incident: "sev1",
		}).check({ permission: "service:deploy", resource: service("production") });
		expect(decision).toMatchObject({ allowed: true, code: "ALLOWED", enforced: [], notify: [] });
		expect(decision.monitored.map((entry) => [entry.policyId, entry.effect])).toEqual([
			["watch", "exception"],
			["watch-block", "block"],
			["watch-notify", "notify"],
			["watch-sev", "exception"],
		]);
		const noIncident = guarded([monitor]).check({
			permission: "service:deploy",
			resource: service("production"),
		});
		expect(noIncident.monitored[0]?.effect).toBe("requireApproval");
		expect(noIncident.allowed).toBe(true);
	});

	test("notify effects allow and deduplicate targets", () => {
		const notify = (id: string): GuardrailPolicy => ({
			id,
			name: id,
			status: "enforced",
			when: [{ field: "subject.id", operator: "isAnyOf", values: ["alice"] }],
			effect: { type: "notify", target: "#audit" },
		});
		const decision = guarded([notify("a"), notify("b")]).check({
			permission: "service:read",
			resource: service("staging"),
		});
		expect(decision).toMatchObject({ allowed: true, notify: ["#audit"] });
	});

	test("core denials pass through untouched", () => {
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set(prodDeploys))).bind({
			subject: bob,
			assignments: [assignment(bob, "reader")],
		});
		const decision = bound.check({ permission: "service:deploy", resource: service("production") });
		expect(decision).toMatchObject({ allowed: false, code: "NOT_GRANTED", enforced: [] });
	});

	test("an evaluation fault fails closed", () => {
		const guardrails = createGuardrails(
			set({
				...prodDeploys,
				when: [{ field: "resource.type", operator: "isAnyOf", values: ["service"] }],
			}),
		);
		const decision = guardrails.decide({
			decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:deploy" },
			subject,
			resource: null as never,
		});
		expect(decision).toMatchObject({ allowed: false, code: "GUARDRAIL_ERROR" });
	});

	test("decide defaults principals, context, grants and clock", () => {
		const guardrails = createGuardrails(
			set({
				...prodDeploys,
				when: [{ field: "scope.environment", operator: "isAnyOf", values: ["production"] }],
			}),
		);
		const decision = guardrails.decide({
			decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:deploy" },
			subject: alice,
			resource: service("production"),
		});
		expect(decision.code).toBe("APPROVAL_REQUIRED");
	});

	test("policies without a revision omit it", () => {
		const { revision: _revision, ...unrevised } = prodDeploys;
		const decision = guarded([unrevised]).check(
			{ permission: "service:deploy", resource: service("production") },
			{ grants: [] },
		);
		expect(decision.approvals?.[0]).not.toHaveProperty("revision");
		expect(decision.enforced[0]).not.toHaveProperty("revision");
	});
});

describe("createGuardedAuthorizer", () => {
	test("an unreadable recorder tenant fails construction with a configuration error", () => {
		expect(() =>
			createGuardedAuthorizer(authorizer, createGuardrails(set(prodDeploys)), {
				get tenantId(): never {
					throw new Error("host failure");
				},
				onDecision() {},
			}),
		).toThrow("Invalid tenantId");
	});
	test("a throwing recorder error getter leaves the decision intact", () => {
		const guarded = createGuardedAuthorizer(authorizer, createGuardrails(set(prodDeploys)), {
			tenantId: "tenant",
			get onRecorderError(): never {
				throw new Error("unreadable");
			},
			onDecision() {
				throw new Error("recorder down");
			},
		});
		const decision = guarded
			.bind({ subject: alice, assignments: [assignment(alice)] })
			.check({ permission: "service:deploy", resource: service("production") });
		expect(decision.code).toBe("APPROVAL_REQUIRED");
		expect(guarded.errorCount).toBe(1);
	});
	test("reports each check and swallows recorder errors", () => {
		const events: GuardedCheckEvent[] = [];
		const faults: unknown[] = [];
		let active = createGuardrails(set(prodDeploys));
		const fixed = new Date("2026-11-05T10:00:00.000Z");
		const auth = createGuardedAuthorizer(authorizer, () => active, {
			clock: () => fixed,
			tenantId: "tenant",
			onRecorderError: async (error) => {
				faults.push(error);
				throw new Error("observer down");
			},
			onDecision: (event) => {
				events.push(event);
				throw new Error("recorder down");
			},
		});
		const bound = auth.bind({ subject: alice, principals: [], assignments: [assignment(alice)] });
		expect(
			bound.check({ permission: "service:deploy", resource: service("production") }).code,
		).toBe("ALLOWED");
		active = createGuardrails(
			set({
				...prodDeploys,
				when: [{ field: "scope.environment", operator: "isAnyOf", values: ["production"] }],
			}),
		);
		expect(
			bound.check({ permission: "service:deploy", resource: service("production") }).code,
		).toBe("APPROVAL_REQUIRED");
		expect(events).toHaveLength(2);
		expect(faults).toHaveLength(2);
		expect(auth.errorCount).toBe(2);
		expect(auth.droppedCount).toBe(2);
		expect(events[0]).toMatchObject({ at: fixed.toISOString(), principals: [] });
		// Not supplied to the binding, so unknown to the guardrails and absent from the event.
		expect(events[0]).not.toHaveProperty("context");
		const unknownTeams = auth.bind({ subject: alice, assignments: [assignment(alice)] });
		expect(
			unknownTeams.check({ permission: "service:deploy", resource: service("production") }).code,
		).toBe("APPROVAL_REQUIRED");
		expect(events[2]).not.toHaveProperty("principals");
	});

	test("defaults the clock", () => {
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set())).bind({
			subject: alice,
			assignments: [assignment(alice)],
		});
		expect(bound.check({ permission: "service:read", resource: service("staging") }).allowed).toBe(
			true,
		);
	});
});

describe("readField", () => {
	const facts = {
		subject,
		principals: [platform],
		permission: "service:deploy",
		resource: {
			ref: { type: "service", id: "s1" },
			ancestors: [{ type: "environment", id: "production" }, org],
			attributes: {
				tags: ["a", 1, true],
				nested: [["x"]],
				obj: { a: 1 },
				inf: Number.POSITIVE_INFINITY,
				none: null,
				empty: [],
			},
		},
		context: { region: "eu-west-1" },
	};

	const values = (list: unknown[]) => ({ known: true, present: list.length > 0, values: list });
	const opaque = { known: true, present: true };
	const absent = { known: true, present: false };
	test.each([
		["permission", values(["service:deploy"])],
		["action", values(["deploy"])],
		["resource.type", values(["service"])],
		["resource.id", values(["s1"])],
		["subject.type", values(["user"])],
		["subject.id", values(["alice"])],
		["principal", values(["team:platform"])],
		["scope.environment", values(["production"])],
		["scope.service", values(["s1"])],
		["scope.region", values([])],
		["resource.attributes.tags", { known: true, present: true, values: ["a", 1, true] }],
		["resource.attributes.empty", { known: true, present: true, values: [] }],
		["resource.attributes.nested", opaque],
		["resource.attributes.obj", opaque],
		["resource.attributes.inf", opaque],
		["resource.attributes.none", opaque],
		["resource.attributes.missing", absent],
		["subject.attributes.groups", values(["ops", "sre"])],
		["context.region", values(["eu-west-1"])],
	])("%s", (field, expected) => {
		expect(readField(field, facts)).toEqual(expected as never);
	});

	test("an action needs a colon, attributes need a plain object, and dropped bags are unknown", () => {
		expect(readField("action", { ...facts, permission: "bare" })).toEqual({ known: false });
		expect(
			readField("subject.attributes.mfa", {
				...facts,
				subject: { ...alice, attributes: [] as never },
			}),
		).toEqual({ known: false });
		expect(readField("subject.attributes.mfa", { ...facts, subject: alice })).toEqual(absent);
		const dropped = {
			...facts,
			unavailable: ["subjectAttributes", "resourceAttributes", "context", "principals"] as const,
		};
		for (const field of [
			"subject.attributes.groups",
			"resource.attributes.tags",
			"context.region",
			"principal",
		])
			expect(readField(field, dropped)).toEqual({ known: false });
	});
});

describe("operators", () => {
	function decide(condition: GuardrailPolicy["when"][number], context: Record<string, unknown>) {
		const guardrails = createGuardrails(
			set({ id: "p", name: "p", status: "enforced", when: [condition], effect: { type: "block" } }),
		);
		return guardrails.decide({
			decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:read" },
			subject: alice,
			resource: service("staging"),
			context,
		}).code;
	}

	test.each([
		[{ field: "context.v", operator: "exists" }, { v: "x" }, "BLOCKED"],
		[{ field: "context.v", operator: "exists" }, { v: [] }, "BLOCKED"],
		[{ field: "context.v", operator: "exists" }, { v: { hold: "legal" } }, "BLOCKED"],
		[{ field: "context.v", operator: "exists" }, {}, "ALLOWED"],
		[{ field: "context.v", operator: "notExists" }, {}, "BLOCKED"],
		[{ field: "context.v", operator: "notExists" }, { v: 1 }, "ALLOWED"],
		[{ field: "context.v", operator: "isNoneOf", values: ["x"] }, { v: "y" }, "BLOCKED"],
		[{ field: "context.v", operator: "isNoneOf", values: ["x"] }, { v: "x" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["eu-*"] }, { v: "eu-west-1" }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["eu-*"] }, { v: "us-east-1" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["a.b"] }, { v: "axb" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["*"] }, { v: 5 }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["*"] }, { v: [5, "x"] }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["x"] }, { v: ["y", 5] }, "BLOCKED"],
		[{ field: "context.v", operator: "notMatches", values: ["x"] }, { v: ["y"] }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["a*b*c"] }, { v: "abc" }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["a*b*c"] }, { v: "acb" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["ab*ba"] }, { v: "aba" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["a**b"] }, { v: "ab" }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["*x*"] }, { v: "x" }, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["a*c"] }, { v: "ab" }, "ALLOWED"],
		[{ field: "context.v", operator: "matches", values: ["x"] }, { v: "x" }, "BLOCKED"],
		[{ field: "context.v", operator: "isAnyOf", values: [1] }, { v: "1" }, "BLOCKED"],
		[{ field: "context.v", operator: "isNoneOf", values: [1] }, { v: "1" }, "BLOCKED"],
		[{ field: "context.v", operator: "isAnyOf", values: [1] }, { v: 2 }, "ALLOWED"],
		[{ field: "context.v", operator: "isAnyOf", values: [1] }, { v: [2, 1] }, "BLOCKED"],
		[{ field: "context.v", operator: "isAnyOf", values: ["x"] }, { v: null }, "BLOCKED"],
		[{ field: "scope.region", operator: "isAnyOf", values: ["eu"] }, {}, "ALLOWED"],
		[{ field: "scope.region", operator: "isNoneOf", values: ["eu"] }, {}, "BLOCKED"],
		[{ field: "context.v", operator: "matches", values: ["*"] }, {}, "BLOCKED"],
		[
			{ field: "context.v", operator: "notMatches", values: ["eu-*"] },
			{ v: "us-east-1" },
			"BLOCKED",
		],
		[{ field: "context.v", operator: "lessThan", values: [10] }, { v: 5 }, "BLOCKED"],
		[{ field: "context.v", operator: "lessThan", values: [10] }, { v: 15 }, "ALLOWED"],
		[{ field: "context.v", operator: "greaterThan", values: [10] }, { v: 15 }, "BLOCKED"],
		[{ field: "context.v", operator: "greaterThan", values: [10] }, { v: "15" }, "BLOCKED"],
		[{ field: "context.v", operator: "greaterThan", values: [10] }, { v: [1, 2] }, "BLOCKED"],
		[{ field: "context.v", operator: "isAnyOf", values: ["x"] }, {}, "BLOCKED"],
	])("%p with %p is %s", (condition, context, expected) => {
		expect(decide(condition as never, context)).toBe(expected as never);
	});
});
