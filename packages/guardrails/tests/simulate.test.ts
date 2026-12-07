import { describe, expect, test } from "bun:test";
import {
	type ApprovalRequest,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryDecisionLog,
	type DecisionRecord,
	type GuardrailPolicy,
	recordFrom,
	simulateGuardrail,
} from "../src/index.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

async function traffic() {
	const log = createMemoryDecisionLog(100);
	let id = 0;
	let now = new Date("2026-11-01T00:00:00.000Z");
	const auth = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
		clock: () => now,
		tenantId: "tenant",
		onDecision: (event) =>
			log.append(recordFrom(event, { id: `d${++id}`, keep: { resourceAttributes: true } })),
	});
	const alicePlatform = auth.bind({
		subject: { ...alice, attributes: { mfa: true } },
		principals: [platform],
		assignments: [assignment(alice)],
	});
	const bobReader = auth.bind({ subject: bob, assignments: [assignment(bob, "reader")] });
	for (let day = 0; day < 4; day += 1) {
		alicePlatform.check({ permission: "service:deploy", resource: service("production") });
		alicePlatform.check({ permission: "service:deploy", resource: service("staging") });
		bobReader.check({ permission: "service:deploy", resource: service("production") });
		now = new Date(now.getTime() + 86_400_000);
	}
	return log;
}

const window = {
	since: new Date("2026-11-01T00:00:00.000Z"),
	until: new Date("2026-11-08T00:00:00.000Z"),
};

describe("simulateGuardrail", () => {
	test("counts the allowed checks a draft would change", async () => {
		const log = await traffic();
		const records = await log.read({ tenantId: "tenant", ...window, limit: 1000 });
		expect(records).toHaveLength(12);
		const impact = simulateGuardrail({ ...prodDeploys, status: "draft" }, records, {
			...window,
			sampleLimit: 3,
		});
		expect(impact).toMatchObject({
			policyId: "prod-deploys",
			scanned: 12,
			considered: 8,
			matched: 4,
			byEffect: { requireApproval: 4, block: 0, notify: 0, exception: 0 },
			uncertain: 0,
			distinctSubjects: 1,
			matchesPerDay: 0.6,
			truncated: false,
		});
		expect(impact).not.toHaveProperty("medianApprovalWaitSeconds");
		expect(impact.samples.map((entry) => entry.recordId)).toEqual(["d10", "d7", "d4"]);
		expect(impact.samples[0]).toMatchObject({
			subject: alice,
			permission: "service:deploy",
			resource: { type: "service", id: "billing-api" },
			effect: "requireApproval",
		});
	});

	test("reports exceptions, uncertain matches and the approval wait", async () => {
		const records: DecisionRecord[] = (
			await (await traffic()).read({ tenantId: "tenant", ...window, limit: 1000 })
		).map((record, index) => {
			if (index !== 0) return record;
			// The bindings supplied no context, so the records drop it; give the first one a context.
			const { dropped: _dropped, ...kept } = record;
			return { ...kept, context: { incident: "sev1" } };
		});
		const history: ApprovalRequest[] = [
			{
				id: "a",
				tenant: "",
				key: "k",
				terms: "t",
				policyId: "prod-deploys",
				status: "approved",
				subject: alice,
				permission: "service:deploy",
				resource: { type: "service", id: "billing-api" },
				ancestors: [],
				approvers: [bob],
				createdAt: "2026-11-01T00:00:00.000Z",
				expiresAt: "2026-11-01T00:15:00.000Z",
				grantTtlSeconds: 900,
				resolution: { by: bob, at: "2026-11-01T00:04:00.000Z" },
			},
		];
		const impact = simulateGuardrail(prodDeploys, records, { ...window, history, truncated: true });
		expect(impact.byEffect).toMatchObject({ exception: 1, requireApproval: 3 });
		expect(impact.medianApprovalWaitSeconds).toBe(240);
		expect(impact.truncated).toBe(true);

		const missing: GuardrailPolicy = {
			id: "rows",
			name: "rows",
			status: "draft",
			when: [{ field: "resource.attributes.rows", operator: "greaterThan", values: [5] }],
			effect: { type: "block" },
		};
		const uncertain = simulateGuardrail(missing, records, { ...window, history });
		expect(uncertain).toMatchObject({ matched: 8, uncertain: 8, byEffect: { block: 8 } });
		expect(uncertain).not.toHaveProperty("medianApprovalWaitSeconds");
		expect(
			simulateGuardrail(prodDeploys, [], { since: window.since, until: window.since })
				.matchesPerDay,
		).toBe(0);
	});
});

describe("decision log", () => {
	test("is a bounded ring buffer with half-open windows", async () => {
		const log = createMemoryDecisionLog(2);
		const record = (id: string, at: string) =>
			({ tenantId: "tenant", id, at }) as unknown as DecisionRecord;
		log.append(record("a", "2026-11-01T00:00:00.000Z"));
		log.append(record("b", "2026-11-02T00:00:00.000Z"));
		log.append(record("c", "2026-11-03T00:00:00.000Z"));
		expect(log.size).toBe(2);
		expect(log.droppedCount).toBe(1);
		const read = await log.read({
			tenantId: "tenant",
			since: new Date("2026-11-02T00:00:00.000Z"),
			until: new Date("2026-11-03T00:00:00.000Z"),
			limit: 10,
		});
		expect(read.map((entry) => entry.id)).toEqual(["b"]);
		expect(
			(await log.read({ tenantId: "tenant", ...window, limit: 1 })).map((entry) => entry.id),
		).toEqual(["b"]);
		expect(() => createMemoryDecisionLog(0)).toThrow(RangeError);
		expect(createMemoryDecisionLog().size).toBe(0);
	});

	test("recordFrom can drop attributes", () => {
		const event = {
			tenantId: "tenant",
			at: "2026-11-01T00:00:00.000Z",
			subject: { ...alice, attributes: { email: "a@example.com" } },
			principals: [],
			permission: "service:read",
			resource: service("staging", "x", { secret: 1 }),
			context: { ip: "1.2.3.4" },
			decision: createGuardrails(set()).decide({
				decision: { allowed: true, code: "ALLOWED", reason: "ok", permission: "service:read" },
				subject: alice,
				resource: service("staging"),
			}),
		};
		const kept = recordFrom(event, {
			id: "1",
			keep: { subjectAttributes: true, resourceAttributes: true, context: true },
		});
		expect(kept.subject.attributes).toEqual({ email: "a@example.com" });
		const dropped = recordFrom(event, {
			id: "2",
			keep: { subjectAttributes: false, resourceAttributes: false, context: false },
		});
		expect(dropped.subject).toEqual(alice);
		expect(dropped.resource.attributes).toEqual({});
		expect(dropped.context).toEqual({});
		expect(dropped.dropped).toEqual(["subjectAttributes", "resourceAttributes", "context"]);
		expect(kept).not.toHaveProperty("dropped");
		expect(recordFrom({ ...event, field: "title" }, { id: "5" }).field).toBe("title");
		expect(recordFrom({ ...event, subject: alice }, { id: "3" }).subject).toEqual(alice);
		const matched = recordFrom(
			{
				...event,
				decision: {
					...event.decision,
					enforced: [{ policyId: "a", effect: "block", uncertain: false }],
					monitored: [{ policyId: "b", effect: "notify", uncertain: false }],
				},
			},
			{ id: "4" },
		);
		expect([matched.enforced, matched.monitored]).toEqual([["a"], ["b"]]);
	});
});

test("tenant boundaries reject legacy records and isolate reads", async () => {
	const log = createMemoryDecisionLog();
	expect(() => log.append({ id: "old" } as never)).toThrow();
	await expect(
		log.read({ since: new Date(0), until: new Date(), limit: 1 } as never),
	).rejects.toThrow();
	log.append({ tenantId: "tenant", id: "one", at: new Date(0).toISOString() } as DecisionRecord);
	expect(
		await log.read({ tenantId: "other", since: new Date(0), until: new Date(), limit: 1 }),
	).toEqual([]);
});
