import { describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	type ApprovalRequest,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
	type GuardedDecision,
	type PendingApproval,
	type GuardrailPolicy,
	type Guardrails,
	GuardrailsError,
	medianApprovalWaitSeconds,
} from "../src/index.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	carol,
	org,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

function setup(policies: GuardrailPolicy[] = [prodDeploys]) {
	let now = new Date("2026-11-05T10:00:00.000Z");
	let next = 0;
	let active: Guardrails = createGuardrails(set(...policies));
	const store = createMemoryApprovalStore({ clock: () => now });
	const approvals = createApprovals({
		store,
		guardrails: () => active,
		tenant: "acme",
		ids: () => `apr_${++next}`,
	});
	const bound = createGuardedAuthorizer(authorizer, () => active, {
		clock: () => now,
	}).bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] });
	const resource = service("production");
	const check = async (request: { field?: string; resource?: typeof resource } = {}) =>
		bound.check(
			{
				permission: "service:deploy",
				resource: request.resource ?? resource,
				...(request.field === undefined ? {} : { field: request.field }),
			},
			{ grants: await approvals.grantsFor(alice) },
		);
	return {
		store,
		approvals,
		check,
		resource,
		activate: (...next: GuardrailPolicy[]) => {
			active = createGuardrails(set(...next));
		},
		advance: (seconds: number) => {
			now = new Date(now.getTime() + seconds * 1000);
		},
	};
}

async function code(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(GuardrailsError);
		return (error as GuardrailsError).code;
	}
	throw new Error("expected a rejection");
}

const securityOncall = { type: "team", id: "security-oncall" };

describe("approvals", () => {
	test("request, approve, then the same check passes until the grant expires", async () => {
		const { approvals, check, advance, store } = setup();
		const first = await check();
		expect(first.code).toBe("APPROVAL_REQUIRED");
		expect(first.operation).toEqual({
			subject: alice,
			permission: "service:deploy",
			resource: { type: "service", id: "billing-api" },
			ancestors: [{ type: "environment", id: "production" }, org],
		});
		const [request] = await approvals.request({ decision: first, reason: "ship the fix" });
		expect(request).toMatchObject({
			id: "apr_1",
			status: "pending",
			revision: 7,
			reason: "ship the fix",
			subject: alice,
			permission: "service:deploy",
			ancestors: [{ type: "environment", id: "production" }, org],
			expiresAt: "2026-11-05T10:15:00.000Z",
		});
		expect(request?.key).toMatch(/^sha256:/);
		expect(request?.terms).toMatch(/^sha256:/);
		const again = await approvals.request({ decision: first });
		expect(again[0]?.id).toBe("apr_1");
		expect(store.size).toBe(1);

		advance(240);
		const approved = await approvals.approve({
			requestId: "apr_1",
			actor: { subject: carol, principals: [securityOncall] },
			comment: "ok",
		});
		expect(approved.resolution).toEqual({
			by: carol,
			at: "2026-11-05T10:04:00.000Z",
			comment: "ok",
			grantExpiresAt: "2026-11-05T10:19:00.000Z",
		});
		const grants = await approvals.grantsFor(alice);
		expect(grants).toEqual([
			{
				requestId: "apr_1",
				policyId: "prod-deploys",
				subject: alice,
				permission: "service:deploy",
				resource: { type: "service", id: "billing-api" },
				ancestors: [{ type: "environment", id: "production" }, org],
				approvedBy: carol,
				expiresAt: "2026-11-05T10:19:00.000Z",
				readAt: "2026-11-05T10:04:00.000Z",
			},
		]);
		expect((await check()).code).toBe("APPROVED");
		advance(15 * 60);
		expect((await check()).code).toBe("APPROVAL_REQUIRED");
		expect(medianApprovalWaitSeconds(await approvals.list())).toBe(240);
	});

	test("a grant covers its field and tenant only", async () => {
		const { approvals, check } = setup();
		const [request] = await approvals.request({ decision: await check({ field: "image" }) });
		expect(request?.field).toBe("image");
		await approvals.approve({ requestId: "apr_1", actor: { subject: bob } });
		expect((await check({ field: "image" })).code).toBe("APPROVED");
		expect((await check({ field: "replicas" })).code).toBe("APPROVAL_REQUIRED");
		expect((await check()).code).toBe("APPROVAL_REQUIRED");
		const otherTenant = trustedResource({ type: "service", id: "billing-api" }, [
			{ type: "environment", id: "production" },
			{ type: "organization", id: "org_2" },
		]);
		// The same user, policy and resource ID in another organization: core allows it there.
		const elsewhere = createGuardrails(set(prodDeploys)).decide({
			decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:deploy" },
			subject: alice,
			principals: [platform],
			field: "image",
			resource: otherTenant,
			context: {},
			grants: await approvals.grantsFor(alice),
		});
		expect(elsewhere.code).toBe("APPROVAL_REQUIRED");
		const [second] = await approvals.request({ decision: elsewhere });
		expect(second?.id).toBe("apr_2");
		expect(second?.key).not.toBe(request?.key);
	});

	test("approvers are checked, and requesters cannot approve themselves", async () => {
		const { approvals, check } = setup();
		const [request] = await approvals.request({ decision: await check() });
		const id = (request as ApprovalRequest).id;
		expect(approvals.canApprove(request as ApprovalRequest, { subject: bob })).toBe(true);
		expect(await code(approvals.approve({ requestId: id, actor: { subject: carol } }))).toBe(
			"NOT_AN_APPROVER",
		);
		expect(
			await code(
				approvals.approve({ requestId: id, actor: { subject: alice, principals: [bob] } }),
			),
		).toBe("SELF_APPROVAL");
		expect(await code(approvals.approve({ requestId: "missing", actor: { subject: bob } }))).toBe(
			"APPROVAL_NOT_FOUND",
		);
		const rejected = await approvals.reject({ requestId: id, actor: { subject: bob } });
		expect(rejected.status).toBe("rejected");
		expect(rejected.resolution).not.toHaveProperty("grantExpiresAt");
		expect(await code(approvals.approve({ requestId: id, actor: { subject: bob } }))).toBe(
			"APPROVAL_NOT_PENDING",
		);
		expect((await check()).code).toBe("APPROVAL_REQUIRED");
	});

	test("requests expire lazily, expire in the store's update, and can be listed by status", async () => {
		const { approvals, check, advance, store } = setup();
		await approvals.request({ decision: await check() });
		advance(900);
		expect((await approvals.get("apr_1"))?.status).toBe("expired");
		expect(await approvals.get("nope")).toBeUndefined();
		expect(await approvals.list({ status: "pending" })).toEqual([]);
		expect((await approvals.list({ status: "expired" })).map((row) => row.id)).toEqual(["apr_1"]);
		expect(await code(approvals.approve({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"APPROVAL_EXPIRED",
		);
		const [fresh] = await approvals.request({ decision: await check() });
		expect(fresh?.id).toBe("apr_2");
		// Opening the new request persisted the old one's expiry.
		expect((await store.get("apr_1"))?.status).toBe("expired");
		expect((await approvals.list({ status: "pending" })).map((row) => row.id)).toEqual(["apr_2"]);
		expect(await approvals.list({ policyId: "other" })).toEqual([]);
		expect(await approvals.list({ limit: 0 })).toEqual([]);
	});

	test("deadlines and grant times use the store's time, read under its lock", async () => {
		let storeNow = new Date("2026-11-05T10:00:00.000Z");
		const store = createMemoryApprovalStore({ clock: () => storeNow });
		const guardrails = createGuardrails(set(prodDeploys));
		// No node clock takes part: every read and change uses the store's time.
		const slowNode = createApprovals({ store, guardrails, tenant: "acme", ids: () => "apr_1" });
		const decision = createGuardedAuthorizer(authorizer, guardrails)
			.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
			.check({ permission: "service:deploy", resource: service("production") });
		storeNow = new Date("2026-11-05T10:01:00.000Z");
		const [opened] = await slowNode.request({ decision });
		// The request is created at the store's time, under its lock.
		expect(opened).toMatchObject({
			createdAt: "2026-11-05T10:01:00.000Z",
			expiresAt: "2026-11-05T10:16:00.000Z",
		});
		storeNow = new Date("2026-11-05T10:16:01.000Z");
		// A read agrees with the change that follows it.
		expect((await slowNode.get("apr_1"))?.status).toBe("expired");
		expect(await code(slowNode.approve({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"APPROVAL_EXPIRED",
		);
		expect((await store.get("apr_1"))?.status).toBe("pending");
	});

	test("an unreadable deadline is expired, and an unreadable grant expiry grants nothing", async () => {
		const { approvals, check, store } = setup();
		const [request] = await approvals.request({ decision: await check() });
		await store.update("apr_1", (row) => ({ ...row, expiresAt: "soon" }));
		expect((await approvals.get("apr_1"))?.status).toBe("expired");
		expect(await code(approvals.approve({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"APPROVAL_EXPIRED",
		);
		await store.update("apr_1", () => ({
			...(request as ApprovalRequest),
			status: "approved",
			resolution: { by: bob, at: "2026-11-05T10:00:00.000Z", grantExpiresAt: "later" },
		}));
		expect(await approvals.grantsFor(alice)).toEqual([]);
		await store.update("apr_1", () => ({
			...(request as ApprovalRequest),
			status: "approved",
			resolution: { by: bob, at: "2026-11-05T10:00:00.000Z" },
		}));
		expect(await approvals.grantsFor(alice)).toEqual([]);
	});

	test("matching requests roll back earlier replacements on a conflict, including an expired row", async () => {
		const second = { ...prodDeploys, id: "second" };
		const { approvals, check, store, advance } = setup([prodDeploys, second]);
		const decision = await check();
		const match = approvals.requestMatching;
		if (!match) throw new Error("expected an atomic queue");
		if (!decision.approvals) throw new Error("expected missing approvals");
		const [first] = await approvals.request({
			decision: { ...decision, approvals: decision.approvals.slice(0, 1) },
			reason: "old",
		});
		advance(500);
		const [other] = await approvals.request({
			decision: { ...decision, approvals: decision.approvals.slice(1) },
			reason: "other",
		});
		if (!first || !other) throw new Error("expected two requests");
		advance(500);
		expect(await match({ decision, reason: "new" })).toBeUndefined();
		expect(store.size).toBe(2);
		expect(await store.get(first.id)).toEqual(first);
		expect(await store.get(other.id)).toEqual(other);
		const opened = await match({ decision, reason: "other" });
		expect(opened?.map((row) => row.policyId)).toEqual(["prod-deploys", "second"]);
		expect(opened?.[1]).toEqual(other);
		expect((await store.get(first.id))?.status).toBe("expired");
		expect(await match({ decision, reason: "other" })).toEqual(opened);
		expect(Object.isFrozen(opened)).toBe(true);
	});

	test("a batch with duplicate keys or a failed insert writes nothing and propagates the error", async () => {
		const second = { ...prodDeploys, id: "second" };
		const { store, check } = setup([prodDeploys, second]);
		const decision = await check();
		const guardrails = createGuardrails(set(prodDeploys, second));
		const match = createApprovals({
			store,
			guardrails,
			tenant: "acme",
			ids: () => "same",
		}).requestMatching;
		if (!match) throw new Error("expected an atomic queue");
		await expect(match({ decision, reason: "one call" })).rejects.toThrow("already exists");
		const [first] = decision.approvals ?? [];
		if (!first) throw new Error("expected a missing approval");
		await expect(
			match({ decision: { ...decision, approvals: [first, first] }, reason: "same policy" }),
		).rejects.toThrow("duplicate request key");
		expect(store.size).toBe(0);
		const { openMany: _, ...legacy } = store;
		expect(
			createApprovals({ store: legacy, guardrails, tenant: "acme" }).requestMatching,
		).toBeUndefined();
	});

	test("concurrent requests for one operation share one pending request", async () => {
		const { approvals, check, store } = setup();
		const decision = await check();
		const opened = await Promise.all([
			approvals.request({ decision }),
			approvals.request({ decision }),
			approvals.request({ decision }),
		]);
		expect(new Set(opened.map(([row]) => row?.id))).toEqual(new Set(["apr_1"]));
		expect(store.size).toBe(1);
	});

	test("an edited policy makes old decisions and pending requests stale", async () => {
		const { approvals, check, activate } = setup();
		const decision = await check();
		await approvals.request({ decision });
		const tightened: GuardrailPolicy = {
			...prodDeploys,
			revision: 8,
			effect: {
				type: "requireApproval",
				approvers: [securityOncall],
				requestTtlSeconds: 900,
				grantTtlSeconds: 300,
			},
		};
		activate(tightened);
		expect(await code(approvals.request({ decision }))).toBe("APPROVAL_STALE");
		// The removed approver cannot issue a new grant under the old, longer terms.
		expect(await code(approvals.approve({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"APPROVAL_STALE",
		);
		expect(
			await code(
				approvals.approve({
					requestId: "apr_1",
					actor: { subject: carol, principals: [securityOncall] },
				}),
			),
		).toBe("APPROVAL_STALE");
		// A stale request cannot be answered at all, so a removed approver cannot reject it either.
		expect(await code(approvals.reject({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"APPROVAL_STALE",
		);
		expect((await approvals.cancel({ requestId: "apr_1", actor: { subject: alice } })).status).toBe(
			"cancelled",
		);
		const [fresh] = await approvals.request({ decision: await check() });
		expect(fresh).toMatchObject({
			id: "apr_2",
			revision: 8,
			approvers: [securityOncall],
			grantTtlSeconds: 300,
		});
		activate();
		expect(await code(approvals.request({ decision }))).toBe("APPROVAL_STALE");
		expect(
			await code(
				approvals.approve({
					requestId: "apr_2",
					actor: { subject: carol, principals: [securityOncall] },
				}),
			),
		).toBe("APPROVAL_STALE");
	});

	test("a forged decision cannot name its own approvers or TTLs", async () => {
		const { approvals, check } = setup();
		const real = await check();
		const forged: GuardedDecision = {
			...real,
			approvals: [
				{
					policyId: "prod-deploys",
					revision: 7,
					approvers: [carol],
					requestTtlSeconds: 900,
					grantTtlSeconds: 60 * 60 * 24 * 365,
				},
			],
		};
		expect(await code(approvals.request({ decision: forged }))).toBe("APPROVAL_STALE");
		const unknown: GuardedDecision = {
			...real,
			approvals: [{ ...(real.approvals?.[0] as PendingApproval), policyId: "nope" }],
		};
		expect(await code(approvals.request({ decision: unknown }))).toBe("APPROVAL_STALE");
	});

	test("only the requester cancels, once", async () => {
		const { approvals, check } = setup();
		await approvals.request({ decision: await check() });
		expect(await code(approvals.cancel({ requestId: "apr_1", actor: { subject: bob } }))).toBe(
			"NOT_THE_REQUESTER",
		);
		const cancelled = await approvals.cancel({ requestId: "apr_1", actor: { subject: alice } });
		expect(cancelled.status).toBe("cancelled");
		expect(await code(approvals.cancel({ requestId: "apr_1", actor: { subject: alice } }))).toBe(
			"APPROVAL_NOT_PENDING",
		);
		expect(await code(approvals.cancel({ requestId: "nope", actor: { subject: alice } }))).toBe(
			"APPROVAL_NOT_FOUND",
		);
	});

	test("a decision without missing approvals cannot open a request", async () => {
		const { approvals, check } = setup();
		const allowed = createGuardrails(set()).decide({
			decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:read" },
			subject: alice,
			resource: service("staging"),
		});
		expect(await code(approvals.request({ decision: allowed }))).toBe("NOTHING_TO_APPROVE");
		const { operation: _operation, ...noOperation } = await check();
		expect(await code(approvals.request({ decision: noOperation }))).toBe("NOTHING_TO_APPROVE");
	});

	test("grants are filtered by expiry before the limit", async () => {
		const { approvals, check, store, advance } = setup();
		const [request] = await approvals.request({ decision: await check() });
		await approvals.approve({ requestId: "apr_1", actor: { subject: bob } });
		const base = request as ApprovalRequest;
		for (let index = 0; index < 600; index++)
			await store.open(
				`old_${index}`,
				() => ({
					...base,
					id: `old_${index}`,
					key: `old_${index}`,
					status: "approved",
					resolution: {
						by: bob,
						at: "2026-11-01T00:00:00.000Z",
						grantExpiresAt: "2026-11-01T00:01:00.000Z",
					},
				}),
				() => false,
			);
		expect((await approvals.grantsFor(alice)).map((grant) => grant.requestId)).toEqual(["apr_1"]);
		advance(60);
		expect((await check()).code).toBe("APPROVED");
	});

	test("the memory store refuses a duplicate ID without writing, and reports a missing row", async () => {
		const { approvals, check, store, advance } = setup();
		const [request] = await approvals.request({ decision: await check() });
		const row = request as ApprovalRequest;
		advance(901);
		// The existing pending row is past its deadline, but a colliding insert must not expire it.
		await expect(
			store.open(
				row.key,
				() => row,
				() => false,
			),
		).rejects.toThrow("already exists");
		expect((await store.get(row.id))?.status).toBe("pending");
		expect(await store.update("missing", (current) => current)).toBeUndefined();
		const defaults = createApprovals({
			store: createMemoryApprovalStore(),
			guardrails: createGuardrails(set(prodDeploys)),
			tenant: "acme",
		});
		expect(() =>
			createApprovals({ store, guardrails: createGuardrails(set()), tenant: "" }),
		).toThrow("non-empty tenant");
		const [opened] = await defaults.request({ decision: await check() });
		expect(opened?.id).toMatch(/^apr_[0-9a-f-]{36}$/);
		expect((await defaults.list()).length).toBe(1);
	});

	test("median wait", () => {
		const base = {
			tenant: "",
			key: "k",
			terms: "t",
			policyId: "p",
			subject: alice,
			permission: "x:y",
			resource: alice,
			ancestors: [],
			approvers: [bob],
			expiresAt: "2999-01-01T00:00:00.000Z",
			grantTtlSeconds: 60,
		};
		const at = (
			createdAt: string,
			resolvedAt: string,
			status: ApprovalRequest["status"] = "approved",
		) =>
			({
				...base,
				id: createdAt,
				status,
				createdAt,
				resolution: { by: bob, at: resolvedAt },
			}) as ApprovalRequest;
		expect(medianApprovalWaitSeconds([])).toBeUndefined();
		expect(
			medianApprovalWaitSeconds([
				at("2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z"),
				at("2026-01-01T00:00:00Z", "2026-01-01T00:03:00Z"),
				at("2026-01-01T00:00:00Z", "2026-01-01T00:09:00Z", "rejected"),
				at("2026-01-01T00:05:00Z", "2026-01-01T00:00:00Z"),
			]),
		).toBe(120);
	});

	test("an empty reason is stored as no reason", async () => {
		const { approvals, check, store } = setup();
		const [request] = await approvals.request({ decision: await check(), reason: "" });
		expect(request).toMatchObject({ id: "apr_1", status: "pending" });
		expect(Object.hasOwn(request as object, "reason")).toBe(false);
		const stored = await store.get("apr_1");
		expect(Object.hasOwn(stored as object, "reason")).toBe(false);
	});
});
