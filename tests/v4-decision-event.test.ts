import { expect, test } from "bun:test";
import {
	createAuthorizer,
	createDecisionEvent,
	definePolicy,
	snapshotDecisionEvent,
	trustedResource,
	validDecisionCode,
	type DecisionTelemetryOptions,
	type DecisionEvent,
} from "../src";

const actor = { type: "user", id: "alice" };
const resource = { type: "doc", id: "one" };
const base = {
	surface: "core",
	tenantId: "acme",
	actor,
	resource,
	operation: "doc:read",
	evaluatedAt: 123,
	guarantee: "best-effort",
	code: "ALLOWED",
	outcome: "allowed",
} as const;

test("evidence snapshots validate closed surfaces, nested refs, redaction and byte bounds", () => {
	const attributes = { enabled: true, note: "abc", unknown: null, level: 2 };
	const event = createDecisionEvent({
		...base,
		surface: "sharing.checkDelegated",
		guarantee: "strict",
		subject: actor,
		field: "summary",
		policyVersion: "1",
		policyDigest: "digest",
		delegationChain: [{ grantId: "grant", incarnation: "inc", revision: 1 }],
		matched: { effect: "allow", role: "reader", ruleId: "read", via: actor },
		allowlistedAttributes: attributes,
	});
	attributes.note = "changed";
	expect(event.allowlistedAttributes?.note).toBe("abc");
	expect(Object.isFrozen(event.delegationChain?.[0])).toBe(true);
	expect(createDecisionEvent(base).decisionId).not.toBe(event.decisionId);
	expect(() =>
		snapshotDecisionEvent({
			...event,
			surface: "decision-service",
			guarantee: "best-effort",
			credentialId: "c",
		}),
	).toThrow();
});

test("event discriminators must be primitive strings", () => {
	const event = createDecisionEvent(base);
	for (const key of ["surface", "outcome", "code"] as const) {
		const invalid = { ...event, [key]: [event[key]] };
		expect(validDecisionCode(invalid.surface, invalid.outcome, invalid.code)).toBe(false);
		expect(() => snapshotDecisionEvent(invalid)).toThrow(TypeError);
	}
});

test("strict and service surfaces reject inconsistent evidence", () => {
	const e = createDecisionEvent(base);
	const service = {
		...e,
		surface: "decision-service",
		actor: { type: "service_actor", id: "svc" },
		credentialId: "cred",
		subject: actor,
	};
	expect(snapshotDecisionEvent(service).subject).toEqual(actor);
	expect(
		snapshotDecisionEvent({
			...e,
			surface: "sharing.execute",
			guarantee: "strict",
			code: "APPLIED",
		}).outcome,
	).toBe("allowed");
	for (const change of [
		{ code: "SCOPE_BUSY" },
		{ extra: "field" },
		{ resource: null },
		{ actor: { type: "user" } },
		{ operation: "x".repeat(258) },
		{ allowlistedAttributes: { utf8: "界".repeat(3000) } },
		{ delegationChain: [] },
		{ surface: "decision-service" },
		{ guarantee: "strict" },
		{ surface: "sharing.protectedWrite", code: "APPLIED" },
		{
			surface: "sharing.checkDelegated",
			delegationChain: [{ grantId: "one", incarnation: "inc", revision: 0 }],
		},
	])
		expect(() => snapshotDecisionEvent({ ...e, ...change })).toThrow();
});

test("independent actor and allowlist are host-owned, recorder faults leave decisions intact", async () => {
	const policy = definePolicy({
		resources: { doc: { actions: ["read"] } },
		roles: { reader: { scope: "doc", rules: [] } },
	});
	const request = { permission: "doc:read" as const, resource: trustedResource(resource) };
	const check = (options: DecisionTelemetryOptions) => {
		const auth = createAuthorizer(policy, { decisionTelemetry: options });
		const decision = auth.bind({ subject: actor, assignments: [] }).check(request);
		return { decision, metrics: auth.decisionTelemetryMetrics };
	};
	let saved: DecisionEvent | undefined;
	const config = {
		tenant: "acme",
		actor: () => ({ type: "service", id: "gateway" }),
		allowlistedAttributes: () => ({ region: "one" }),
		sink: {
			append: (e: DecisionEvent) => {
				saved = e;
			},
		},
	};
	const auth = createAuthorizer(policy, { decisionTelemetry: config });
	auth.bind({ subject: actor, assignments: [] }).explain(request);
	expect(saved).toBeUndefined();
	expect(auth.decisionTelemetryMetrics).toEqual({
		errorCount: 0,
		droppedCount: 0,
		unattributedDenialCount: 0,
	});
	expect(() =>
		createAuthorizer(policy, {
			decisionTelemetry: { ...config, allowlistedAttributes: true as never },
		}),
	).toThrow(TypeError);
	expect(check(config).decision.code).toBe("NOT_GRANTED");
	expect(saved).toMatchObject({
		actor: { id: "gateway" },
		subject: actor,
		allowlistedAttributes: { region: "one" },
	});
	for (const change of [
		{ tenant: () => "" },
		{ actor: () => ({ type: "", id: "" }) },
		{
			tenant: () => {
				throw Error("scope");
			},
		},
		{
			sink: {
				append: () => {
					throw Error("sink");
				},
			},
		},
		{ sink: { append: () => Promise.reject(Error("sink")) } },
	]) {
		const { decision, metrics } = check({ ...config, ...change });
		await Promise.resolve();
		expect(decision.code).toBe("NOT_GRANTED");
		expect(metrics?.errorCount).toBe(1);
		expect(metrics?.droppedCount).toBe(1);
	}
	expect(() => check({ ...config, tenant: "" })).toThrow();
	expect(() => check({ ...config, sink: null as never })).toThrow();
});
