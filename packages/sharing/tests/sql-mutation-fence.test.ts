/**
 * The SQL adapters' shared mutation fence order and answers, the policy-fence refusal, and the
 * governed effect's captured command and enrolled run.
 */
import { expect, test } from "bun:test";
import type { EnrolledMutationIO } from "../src/hierarchy-mutation-runner.js";
import { missingEmailInvitationFenceMessage } from "../src/refs.js";
import {
	fenceSharingMutation,
	governedEffectCommand,
	governedEnrolledEffect,
	policyFenceRefusal,
	type SharingMutationFences,
} from "../src/sql-mutation-fence.js";
import type { ApplyMutationRequest, TransactionalAuthorizationFact } from "../src/types.js";

const ADMIN = { type: "user", id: "admin" };
const VIEWER = { type: "user", id: "viewer" };
const FACT: TransactionalAuthorizationFact = {
	type: "workspace-role",
	tenantId: "t1",
	subject: ADMIN,
	values: { memberId: "m1", role: "admin" },
};
const GRAPH_FACT: TransactionalAuthorizationFact = { ...FACT, type: "graph" };

function request(overrides: Partial<ApplyMutationRequest> = {}): ApplyMutationRequest {
	return {
		tenantId: "t1",
		resourceId: "p1",
		expectedResourceVersion: "v1",
		expectedSharingRevision: "4",
		actor: ADMIN,
		requiredEligibleSubjects: [ADMIN, VIEWER],
		requiredAuthorizationFacts: [FACT],
		mutation: { kind: "grantRole", subject: VIEWER, role: "viewer" },
		audit: {
			id: "a1",
			tenantId: "t1",
			resourceType: "project",
			resourceId: "p1",
			actor: ADMIN,
			action: "member.granted",
			occurredAt: new Date(0),
			idempotencyKey: "k1",
		},
		idempotencyKey: "k1",
		idempotencyFingerprint: "f1",
		...overrides,
	};
}

function fences(overrides: Partial<SharingMutationFences> = {}) {
	const calls: string[] = [];
	const warned: (readonly TransactionalAuthorizationFact[])[] = [];
	const value: SharingMutationFences = {
		groupSubjectTypes: new Set(["team"]),
		lockEligibleSubjects: async (input) => {
			calls.push(`eligible:${input.subjects.length}:${input.ownerCandidates?.length ?? "-"}`);
			return true;
		},
		revalidateAuthorizationFacts: async (facts) => {
			calls.push(`facts:${facts.map((fact) => fact.type).join(",")}`);
			return true;
		},
		lockInvitationRecipient: async (verification) => {
			calls.push(`recipient:${verification.invitationId}`);
			return true;
		},
		isGraphFact: (fact) => fact.type === "graph",
		warnMissingFactFence: (facts) => warned.push(facts),
		beforeFacts: async () => {
			calls.push("before");
		},
		...overrides,
	};
	return { value, calls, warned };
}

test("fences run in order: eligibility, graph locks, non-graph facts, then the recipient", async () => {
	const fenced = fences();
	await expect(
		fenceSharingMutation(request({ requiredAuthorizationFacts: [FACT, GRAPH_FACT] }), fenced.value),
	).resolves.toBeUndefined();
	expect(fenced.calls).toEqual(["eligible:2:-", "before", "facts:workspace-role"]);

	const consume = fences();
	await expect(
		fenceSharingMutation(
			request({
				requiredAuthorizationFacts: [],
				mutation: {
					kind: "consumeInvitation",
					invitationId: "i1",
					tokenDigest: "d1",
					recipient: { type: "email", email: "v@example.test" },
					subject: VIEWER,
					consumedAt: new Date(0),
				},
			}),
			consume.value,
		),
	).resolves.toBeUndefined();
	expect(consume.calls).toEqual(["eligible:2:-", "before", "recipient:i1"]);
});

test("a group never owns, and a transfer names its recipient as the owner candidate", async () => {
	const group = fences();
	await expect(
		fenceSharingMutation(
			request({ mutation: { kind: "transferOwnership", to: { type: "team", id: "design" } } }),
			group.value,
		),
	).resolves.toEqual({ status: "invalid", reason: "group_owner" });
	expect(group.calls).toEqual([]);
	const transfer = fences();
	await fenceSharingMutation(
		request({ mutation: { kind: "transferOwnership", to: VIEWER } }),
		transfer.value,
	);
	expect(transfer.calls[0]).toBe("eligible:2:1");
});

test("only a literal true passes each fence; changed facts ask for a fresh authorization", async () => {
	for (const answer of [false, "true", undefined, 1]) {
		const fenced = fences({ lockEligibleSubjects: async () => answer });
		await expect(fenceSharingMutation(request(), fenced.value)).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
		expect(fenced.calls).toEqual([]);
	}
	for (const answer of [false, undefined, "yes"]) {
		const fenced = fences({ revalidateAuthorizationFacts: async () => answer });
		await expect(fenceSharingMutation(request(), fenced.value)).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
	}
	const changed = fences({ revalidateAuthorizationFacts: async () => "conflict" });
	await expect(fenceSharingMutation(request(), changed.value)).resolves.toBe("conflict");
	const recipient = fences({ lockInvitationRecipient: async () => undefined });
	await expect(
		fenceSharingMutation(
			request({
				requiredAuthorizationFacts: [],
				mutation: {
					kind: "consumeInvitation",
					invitationId: "i1",
					tokenDigest: "d1",
					recipient: { type: "email", email: "v@example.test" },
					subject: VIEWER,
					consumedAt: new Date(0),
				},
			}),
			recipient.value,
		),
	).resolves.toEqual({ status: "invalid", reason: "invitation_recipient_mismatch" });
});

test("the SQL email diagnostic identifies the accepting adapter's setup even when a separate adapter issued the invitation", () => {
	const message = missingEmailInvitationFenceMessage("SQLite sharing adapter");
	expect(message).toContain("lockInvitationRecipient is not configured on this adapter");
	expect(message).toContain("adapter that accepts invitations");
	expect(message).toContain('requireCapabilities: ["emailInvitations"]');
});

test("a subject recipient is compared directly, without the recipient fence", async () => {
	const consume = (recipient: typeof VIEWER) =>
		request({
			requiredAuthorizationFacts: [],
			mutation: {
				kind: "consumeInvitation",
				invitationId: "i1",
				tokenDigest: "d1",
				recipient: { type: "subject", subject: recipient },
				subject: VIEWER,
				consumedAt: new Date(0),
			},
		});
	const same = fences();
	await expect(fenceSharingMutation(consume(VIEWER), same.value)).resolves.toBeUndefined();
	const other = fences();
	await expect(fenceSharingMutation(consume(ADMIN), other.value)).resolves.toEqual({
		status: "invalid",
		reason: "invitation_recipient_mismatch",
	});
	expect([...same.calls, ...other.calls].some((call) => call.startsWith("recipient"))).toBe(false);
});

test("facts without a fact fence warn and fail closed; graph-only facts need no fact fence", async () => {
	const missing = fences({ revalidateAuthorizationFacts: undefined });
	await expect(fenceSharingMutation(request(), missing.value)).resolves.toEqual({
		status: "invalid",
		reason: "identity_ineligible",
	});
	expect(missing.warned).toEqual([[FACT]]);
	const graphOnly = fences({ revalidateAuthorizationFacts: undefined });
	await expect(
		fenceSharingMutation(request({ requiredAuthorizationFacts: [GRAPH_FACT] }), graphOnly.value),
	).resolves.toBeUndefined();
	expect(graphOnly.warned).toEqual([]);
	const { beforeFacts: _beforeFacts, ...noBefore } = fences().value;
	await expect(fenceSharingMutation(request(), noBefore)).resolves.toBeUndefined();
});

test("policy fence answers other than true refuse with their reason or policy_unfenced", () => {
	expect(policyFenceRefusal(true)).toBeUndefined();
	expect(policyFenceRefusal("policy_generation_changed")).toEqual({
		status: "invalid",
		reason: "policy_generation_changed",
	});
	expect(policyFenceRefusal("tenant_roles_changed")).toEqual({
		status: "invalid",
		reason: "tenant_roles_changed",
	});
	for (const answer of [false, undefined, "other"]) {
		expect(policyFenceRefusal(answer)).toEqual({ status: "invalid", reason: "policy_unfenced" });
	}
});

test("governed effects capture the four sharing commands with epoch expiries", () => {
	const resource = { type: "project", id: "p1" };
	expect(governedEffectCommand("project", request())).toEqual({
		kind: "grantRole",
		resource,
		subject: VIEWER,
		role: "viewer",
		idempotencyKey: "k1",
	});
	expect(
		governedEffectCommand(
			"project",
			request({
				mutation: { kind: "grantRole", subject: VIEWER, role: "viewer", expiresAt: new Date(5) },
			}),
		),
	).toMatchObject({ expiresAt: 5 });
	for (const [expiresAt, captured] of [
		[undefined, {}],
		[null, { expiresAt: null }],
		[new Date(7), { expiresAt: 7 }],
	] as const) {
		expect(
			governedEffectCommand(
				"project",
				request({
					mutation: {
						kind: "changeRole",
						subject: VIEWER,
						role: "editor",
						...(expiresAt === undefined ? {} : { expiresAt }),
					},
				}),
			),
		).toEqual({
			kind: "changeRole",
			resource,
			subject: VIEWER,
			role: "editor",
			idempotencyKey: "k1",
			...captured,
		});
	}
	expect(
		governedEffectCommand(
			"project",
			request({ mutation: { kind: "revokeMember", subject: VIEWER } }),
		),
	).toEqual({ kind: "revokeMember", resource, subject: VIEWER, idempotencyKey: "k1" });
	expect(
		governedEffectCommand(
			"project",
			request({ mutation: { kind: "transferOwnership", to: VIEWER, formerOwnerRole: "editor" } }),
		),
	).toEqual({
		kind: "transferOwnership",
		resource,
		to: VIEWER,
		idempotencyKey: "k1",
		formerOwnerRole: "editor",
	});
	expect(
		governedEffectCommand(
			"project",
			request({ mutation: { kind: "transferOwnership", to: VIEWER } }),
		),
	).not.toHaveProperty("formerOwnerRole");
	expect(() =>
		governedEffectCommand(
			"project",
			request({
				mutation: {
					kind: "revokeInvitation",
					invitationId: "i",
					revokedAt: new Date(0),
					revokedBy: ADMIN,
				},
			}),
		),
	).toThrow("Governed effect command is not one of the four sharing commands");
});

test("the enrolled governed run fences every checked subject and reports the applied answer", async () => {
	const input = request({ reliedAuthorityExpiries: [1_000] });
	const applied: unknown[] = [];
	const io = (projected: readonly string[], answer: unknown) =>
		({
			locked: { owner: ADMIN, invitation: undefined },
			fenceSeeds: async () =>
				new Map(projected.map((id) => [JSON.stringify(["user", id]), {} as never])),
			apply: async (_request: unknown, proof: unknown) => {
				applied.push(proof);
				return answer;
			},
		}) as unknown as EnrolledMutationIO;
	const effect = governedEnrolledEffect(input);
	expect(effect.result()).toEqual({ status: "not_found" });
	await expect(
		effect.run(
			io(["admin", "viewer"], { status: "applied", sharingRevision: "5", policyVersion: "p" }),
		),
	).resolves.toEqual({ ok: true, code: "APPLIED", sharingRevision: "5", policyVersion: "p" });
	expect(effect.result()).toEqual({ status: "applied", sharingRevision: "5", policyVersion: "p" });
	expect(applied).toEqual([
		{ principals: [ADMIN, VIEWER], expiries: ["1970-01-01T00:00:01.000Z"] },
	]);
	const replay = governedEnrolledEffect(request());
	await expect(
		replay.run(io(["admin", "viewer"], { status: "already_applied", sharingRevision: "5" })),
	).resolves.toEqual({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "5" });
	expect(applied.at(-1)).toEqual({ principals: [ADMIN, VIEWER], expiries: [] });
	const refused = governedEnrolledEffect(request());
	await expect(refused.run(io(["admin", "viewer"], { status: "conflict" }))).resolves.toEqual({
		ok: false,
		code: "NOT_FOUND_OR_DENIED",
	});
	expect(refused.result()).toEqual({ status: "conflict" });
	const unprojected = governedEnrolledEffect(request());
	await expect(unprojected.run(io(["admin"], { status: "applied" }))).rejects.toMatchObject({
		reason: "identity_unavailable",
	});
});
