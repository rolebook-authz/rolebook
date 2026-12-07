import { describe, expect, test } from "bun:test";
import {
	type ApprovalRequest,
	type ApprovalStore,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
	createMemoryDecisionLog,
	defineGuardrails,
	type GuardrailPolicy,
	GuardrailsError,
	recordFrom,
} from "../src/index.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	carol,
	loadedGrant,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

const read = { permission: "service:read", resource: service("x") } as const;
const guarded = createGuardedAuthorizer(authorizer, createGuardrails(set()));

function blockAll(except: NonNullable<GuardrailPolicy["except"]>): GuardrailPolicy {
	return {
		id: "p",
		name: "p",
		status: "enforced",
		when: [{ field: "resource.type", operator: "exists" }],
		effect: { type: "block" },
		except,
	};
}

describe("the wrapper never allows what core alone refuses", () => {
	const extra = Object.assign([platform], { extra: 1 });
	const hidden: unknown[] = [];
	Object.defineProperty(hidden, 0, { value: platform, enumerable: false });
	test.each([
		[
			"an unknown binding key",
			{ subject: alice, assignments: [assignment(alice)], onBehalfOf: bob },
		],
		[
			"explicitly undefined attributes",
			{ subject: { ...alice, attributes: undefined }, assignments: [assignment(alice)] },
		],
		[
			"principals with an extra property",
			{ subject: alice, principals: extra, assignments: [assignment(alice)] },
		],
		[
			"a non-enumerable principal",
			{ subject: alice, principals: hidden, assignments: [assignment(alice)] },
		],
		[
			"a subject with an unknown key",
			{ subject: { ...alice, name: "Alice" }, assignments: [assignment(alice)] },
		],
	])("%s", (_name, input) => {
		const alone = authorizer.bind(input as never).check(read);
		const wrapped = guarded.bind(input as never).check(read);
		expect(alone.allowed).toBe(false);
		expect(wrapped.allowed).toBe(false);
	});

	test("an unknown request key", () => {
		const request = { ...read, extra: 1 } as never;
		const binding = { subject: alice, assignments: [assignment(alice)] };
		expect(authorizer.bind(binding).check(request).allowed).toBe(false);
		expect(guarded.bind(binding).check(request).allowed).toBe(false);
	});

	test("well-formed input is allowed exactly as core allows it", () => {
		const binding = {
			subject: { ...alice, attributes: { mfa: true } },
			principals: [platform],
			assignments: [assignment(alice)],
			context: { region: "eu" },
		};
		expect(authorizer.bind(binding).check({ ...read, field: "name" }).allowed).toBe(true);
		expect(guarded.bind(binding).check({ ...read, field: "name" }).allowed).toBe(true);
	});
});

describe("omitted binding facts are unknown", () => {
	test("an exception on an omitted context does not apply", () => {
		const auth = createGuardedAuthorizer(
			authorizer,
			createGuardrails(
				set(
					blockAll([
						{ id: "e", enabled: true, when: [{ field: "context.hold", operator: "notExists" }] },
					]),
				),
			),
		);
		expect(auth.bind({ subject: alice, assignments: [assignment(alice)] }).check(read).code).toBe(
			"BLOCKED",
		);
		expect(
			auth.bind({ subject: alice, assignments: [assignment(alice)], context: {} }).check(read).code,
		).toBe("ALLOWED");
	});

	test("records of such checks replay them as unknown", async () => {
		const log = createMemoryDecisionLog();
		createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			tenantId: "tenant",
			onDecision: (event) => log.append(recordFrom(event, { id: "1" })),
		})
			.bind({ subject: alice, assignments: [assignment(alice)] })
			.check(read);
		const [record] = await log.read({
			tenantId: "tenant",
			since: new Date(0),
			until: new Date(8.64e15),
			limit: 1,
		});
		expect(record?.dropped).toEqual([
			"subjectAttributes",
			"resourceAttributes",
			"context",
			"principals",
		]);
	});
});

describe("validation compiles the array it checked", () => {
	test("a proxy cannot pass the length check and then come back empty", () => {
		let reads = 0;
		const target = [{ field: "context.x", operator: "exists" }];
		const shrinking = new Proxy(target, {
			get(source, key, receiver) {
				if (key === "length") reads += 1;
				return Reflect.get(source, key, receiver);
			},
			getOwnPropertyDescriptor(source, key) {
				return key === "length"
					? { value: 0, writable: true, enumerable: false, configurable: false }
					: Reflect.getOwnPropertyDescriptor(source, key);
			},
			ownKeys: () => ["length"],
		});
		expect(() =>
			defineGuardrails(
				set({ ...prodDeploys, except: [{ id: "e", enabled: true, when: shrinking as never }] }),
			),
		).toThrow("needs at least 1 entry");
		expect(reads).toBe(0);
	});
});

describe("approvals", () => {
	function world(tenant = "acme", store = createMemoryApprovalStore()) {
		const guardrails = createGuardrails(set(prodDeploys));
		return {
			store,
			guardrails,
			approvals: createApprovals({
				store,
				guardrails,
				tenant,
			}),
			decision: createGuardedAuthorizer(authorizer, guardrails)
				.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
				.check({ permission: "service:deploy", resource: service("production") }),
		};
	}

	test("the actor is captured once: the identity authorized is the identity recorded", async () => {
		const { store, guardrails, approvals, decision } = world();
		const [request] = await approvals.request({ decision });
		const actor = { subject: carol, principals: [{ type: "team", id: "security-oncall" }] };
		const waiting: ApprovalStore = {
			...store,
			update: async (id, change) => {
				actor.subject = { type: "user", id: "mallory" };
				actor.principals = [];
				return store.update(id, change);
			},
		};
		const approved = await createApprovals({ store: waiting, guardrails, tenant: "acme" }).approve({
			requestId: (request as ApprovalRequest).id,
			actor,
		});
		expect(approved.resolution?.by).toEqual(carol);
	});

	test("authority and the grant lifetime come from the active policy, not the stored row", async () => {
		const { store, approvals, decision } = world();
		const [request] = await approvals.request({ decision });
		const id = (request as ApprovalRequest).id;
		await store.update(id, (row) => ({ ...row, approvers: [carol], grantTtlSeconds: 999_999 }));
		await expect(approvals.approve({ requestId: id, actor: { subject: carol } })).rejects.toThrow(
			"not an approver",
		);
		const approved = await approvals.approve({ requestId: id, actor: { subject: bob } });
		const lifetime =
			Date.parse(approved.resolution?.grantExpiresAt as string) -
			Date.parse(approved.resolution?.at as string);
		expect(lifetime).toBe(900_000);
	});

	test("every missing approval is checked before any request is written", async () => {
		const second: GuardrailPolicy = { ...prodDeploys, id: "second" };
		const guardrails = createGuardrails(set(prodDeploys, second));
		const store = createMemoryApprovalStore();
		const decision = createGuardedAuthorizer(authorizer, guardrails)
			.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
			.check({ permission: "service:deploy", resource: service("production") });
		expect(decision.approvals).toHaveLength(2);
		const rotated = createApprovals({
			store,
			tenant: "acme",
			guardrails: createGuardrails(set(prodDeploys, { ...second, revision: 99 })),
		});
		await expect(rotated.request({ decision })).rejects.toBeInstanceOf(GuardrailsError);
		expect(store.size).toBe(0);
	});

	test("tenants sharing a store never see each other's requests or grants", async () => {
		const store = createMemoryApprovalStore();
		const a = world("tenant-a", store);
		const b = world("tenant-b", store);
		const [requestA] = await a.approvals.request({ decision: a.decision });
		const [requestB] = await b.approvals.request({ decision: b.decision });
		expect(requestA?.id).not.toBe(requestB?.id);
		expect(requestA?.tenant).toBe("tenant-a");
		const idA = (requestA as ApprovalRequest).id;
		expect(await b.approvals.get(idA)).toBeUndefined();
		await expect(b.approvals.approve({ requestId: idA, actor: { subject: bob } })).rejects.toThrow(
			"no approval request",
		);
		await a.approvals.approve({ requestId: idA, actor: { subject: bob } });
		expect(await a.approvals.grantsFor(alice)).toHaveLength(1);
		expect(await b.approvals.grantsFor(alice)).toEqual([]);
		expect((await b.approvals.list()).map((row) => row.id)).toEqual([
			(requestB as ApprovalRequest).id,
		]);
	});
});

describe("faults keep core's answer and never escape", () => {
	test("a failing provider or clock keeps a core denial's own code", () => {
		const failing = createGuardedAuthorizer(authorizer, () => {
			throw new Error("down");
		}).bind({ subject: bob, assignments: [] });
		expect(failing.check(read).code).toBe("NOT_GRANTED");
		const badClock = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			clock: () => {
				throw new Error("no time");
			},
		});
		expect(badClock.bind({ subject: bob, assignments: [] }).check(read).code).toBe("NOT_GRANTED");
		expect(
			badClock.bind({ subject: alice, assignments: [assignment(alice)] }).check(read).code,
		).toBe("GUARDRAIL_ERROR");
	});

	test("options are read once, when the authorizer is built", () => {
		let reads = 0;
		const options = {
			tenantId: "tenant",
			get onDecision() {
				reads += 1;
				return () => undefined;
			},
		};
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set()), options).bind({
			subject: alice,
			assignments: [assignment(alice)],
		});
		bound.check(read);
		bound.check(read);
		expect(reads).toBe(1);
	});

	test("an invalid now and a contradictory decision fail closed", () => {
		const guardrails = createGuardrails(set());
		const base = { subject: alice, principals: [], resource: service("x"), context: {} };
		expect(
			guardrails.decide({
				...base,
				decision: { allowed: true, code: "ALLOWED", reason: "", permission: "service:read" },
				now: new Date(Number.NaN),
			}).code,
		).toBe("GUARDRAIL_ERROR");
		expect(
			guardrails.decide({
				...base,
				decision: { allowed: false, code: "ALLOWED", reason: "", permission: "service:read" },
			}).code,
		).toBe("GUARDRAIL_ERROR");
	});

	test("a core bind or check that throws denies the check", () => {
		const throwingCheck = {
			bind: () => ({
				check: () => {
					throw new Error("boom");
				},
			}),
		} as never;
		expect(
			createGuardedAuthorizer(throwingCheck, createGuardrails(set()))
				.bind({ subject: alice, assignments: [] })
				.check(read).code,
		).toBe("GUARDRAIL_ERROR");
		const throwingBind = {
			bind: () => {
				throw new Error("boom");
			},
		} as never;
		expect(
			createGuardedAuthorizer(throwingBind, createGuardrails(set()))
				.bind({ subject: alice, assignments: [] })
				.check(read).code,
		).toBe("GUARDRAIL_ERROR");
	});
});

describe("grants and records", () => {
	test("a malformed grant is skipped, never coerced", () => {
		const guardrails = createGuardrails(set({ ...prodDeploys, id: "undefined" }));
		const good = loadedGrant({
			requestId: "r",
			policyId: "undefined",
			subject: alice,
			permission: "service:deploy",
			resource: { type: "service", id: "billing-api" },
			ancestors: service("production").ancestors,
			approvedBy: bob,
			expiresAt: "2999-01-01T00:00:00.000Z",
			readAt: "2026-01-01T00:00:00.000Z",
		});
		const { policyId: _policyId, ...noPolicy } = good;
		const input = {
			decision: {
				allowed: true,
				code: "ALLOWED" as const,
				reason: "",
				permission: "service:deploy",
			},
			subject: alice,
			principals: [platform],
			resource: service("production"),
			context: {},
		};
		for (const grant of [
			noPolicy,
			{ ...good, extra: 1 },
			{ ...good, field: 3 },
			{ ...good, ancestors: "x" },
		])
			expect(guardrails.decide({ ...input, grants: [grant as never] }).code).toBe(
				"APPROVAL_REQUIRED",
			);
		expect(guardrails.decide({ ...input, grants: [good, { ...good, field: "image" }] }).code).toBe(
			"APPROVED",
		);
	});

	test("a context at core's depth limit is still recorded", async () => {
		let deep: unknown = 1;
		for (let level = 0; level < 15; level++) deep = { d: deep };
		const binding = {
			subject: alice,
			assignments: [assignment(alice)],
			context: { v: deep } as never,
		};
		expect(authorizer.bind(binding).check(read).allowed).toBe(true);
		const log = createMemoryDecisionLog();
		createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			tenantId: "tenant",
			onDecision: (event) => log.append(recordFrom(event, { id: "1" })),
		})
			.bind(binding)
			.check(read);
		expect(log.size).toBe(1);
	});
});
