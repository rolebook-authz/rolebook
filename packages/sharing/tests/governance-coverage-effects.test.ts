/**
 * Pure effect and effective-policy outcomes. The facade tests never call these helpers directly.
 * Request rows come from the foundation factory. Fingerprints and audit ids come from the same
 * command and audit checks the adapter uses.
 */
import { expect, test } from "bun:test";
import { canonicalValueJson, definePolicy } from "@rolebook/core";
import { commandFingerprintPayload, validAuditEventId } from "../src/commands.js";
import { fingerprint } from "../src/fingerprint.js";
import { governanceEffectRequest } from "../src/governance-effect.js";
import { compileGovernanceEffectivePolicy } from "../src/governance-effective-policy.js";
import {
	createGovernanceFoundationRequest,
	governanceFoundationExecutionKey,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationPayload,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-types.js";
import {
	CUSTOM_POLICY_ROLE_PREFIX,
	type ExpectedPolicy,
	type StoredCustomRole,
	type TenantCustomRoles,
} from "../src/policy-store.js";
import { MAX_AUDIT_EVENT_ID_LENGTH, type ApplyMutationRequest } from "../src/types.js";

const TENANT = "t1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const ALICE: GovernanceFoundationRef = { type: "user", id: "alice" };
const CAROL = { type: "user", id: "carol" };
const BOB: GovernanceFoundationRef = { type: "user", id: "bob" };
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const NOW = 1_700_000_000_000;
const VERSION = "inc-1";
const SHARING_REVISION = "9";
const INVALID_INSTANT = 8_640_000_000_000_001;

const policyDocument = {
	version: "contract-v1",
	resources: {
		project: { actions: ["read", "comment", "update"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
};

const memberRoles = { editor: "project_editor", viewer: "project_viewer" };

function resource() {
	return { type: "project", id: "p1", incarnation: VERSION };
}

function open(requestId: string, payload: unknown): GovernanceFoundationRequest {
	const created = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: governanceFoundationExecutionKey(TENANT, requestId),
		requester: { ...ALICE },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 1,
		deadline: 10_000,
		restoreEpoch: "epoch-1",
	});
	if (!created.ok) throw new Error(`fixture request refused: ${created.disposition}`);
	return created.request;
}

function grant(requestId: string, expiresAt: number | null = null) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		role: "editor",
		expiresAt,
		prior: { kind: "absent" },
	});
}

function change(requestId: string, expiresAt: number | null) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "changeRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		role: "editor",
		expiresAt,
		prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: 5_000 },
	});
}

function revoke(requestId: string) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "revokeMember",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: null },
	});
}

function transfer(
	requestId: string,
	formerOwner: { mode: "none" } | { mode: "role"; role: string },
) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		formerOwner,
		prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
	});
}

function effectFor(
	request: GovernanceFoundationRequest,
	patch: {
		readonly actor?: { readonly type: string; readonly id: string };
		readonly occurredAt?: number;
		readonly checkedSubjects?: readonly { readonly type: string; readonly id: string }[];
		readonly expectedPolicy?: ExpectedPolicy;
	} = {},
): ApplyMutationRequest | undefined {
	return governanceEffectRequest({
		request,
		actor: patch.actor ?? CAROL,
		expectedResourceVersion: VERSION,
		expectedSharingRevision: SHARING_REVISION,
		occurredAt: patch.occurredAt ?? NOW,
		...(patch.checkedSubjects === undefined ? {} : { checkedSubjects: patch.checkedSubjects }),
		...(patch.expectedPolicy === undefined ? {} : { expectedPolicy: patch.expectedPolicy }),
	});
}

function requireEffect(value: ApplyMutationRequest | undefined): ApplyMutationRequest {
	if (!value) throw new Error("effect was omitted");
	return value;
}

function executionKey(request: GovernanceFoundationRequest): string {
	if (!request.execution) throw new Error("execution missing");
	return request.execution.executionKey;
}

function catalog(roles: TenantCustomRoles["roles"]): TenantCustomRoles {
	return { revision: "2", roles };
}

function compile(document: unknown, roles: TenantCustomRoles["roles"] = []) {
	return compileGovernanceEffectivePolicy({
		document: JSON.stringify(document),
		generation: "9",
		resourceType: "project",
		memberRoles,
		tenantRoles: catalog(roles),
	});
}

function requirePolicy<T>(value: T | "unavailable"): T {
	if (value === "unavailable") throw new Error("policy was unavailable");
	return value;
}

function rolesOf(policy: { readonly roles: object }): Readonly<Record<string, unknown>> {
	return policy.roles as unknown as Readonly<Record<string, unknown>>;
}

function storedRole(overrides: Partial<StoredCustomRole> = {}): StoredCustomRole {
	const at = new Date(1_000);
	return {
		tenantId: TENANT,
		resourceType: "project",
		name: "custom:reviewer",
		template: "viewer",
		rules: canonicalValueJson([{ effect: "deny", permission: "project:read" }]),
		definedAtRevision: "1",
		createdAt: at,
		createdBy: { ...ALICE },
		updatedAt: at,
		updatedBy: { ...ALICE },
		...overrides,
	};
}

test("a grant effect binds the caller and execution key, and keeps a null expiry off the mutation", () => {
	const request = grant("req-grant");
	expect(validAuditEventId(request.requestId)).toBe(true);
	const key = executionKey(request);
	const bound = requireEffect(effectFor(request));
	const command = {
		kind: "grantRole" as const,
		resource: { type: "project", id: "p1" },
		subject: { type: "user", id: "bob" },
		role: "editor",
		idempotencyKey: key,
	};
	expect(bound.tenantId).toBe(TENANT);
	expect(bound.resourceId).toBe("p1");
	expect(bound.expectedResourceVersion).toBe(VERSION);
	expect(bound.expectedSharingRevision).toBe(SHARING_REVISION);
	expect(bound.actor).toBe(CAROL);
	expect(bound.actor).not.toEqual(request.requester);
	expect(bound.idempotencyKey).toBe(key);
	expect(bound.idempotencyKey).not.toBe(request.requestId);
	const digest = fingerprint(
		commandFingerprintPayload({ tenantId: TENANT, actor: { ...CAROL } }, command),
	);
	if (typeof digest !== "string" || digest.length === 0) throw new Error("fingerprint was omitted");
	expect(bound.idempotencyFingerprint).toBe(digest);
	expect(bound.idempotencyFingerprint).not.toBe(
		fingerprint(commandFingerprintPayload({ tenantId: TENANT, actor: ALICE }, command)),
	);
	expect(bound.mutation).toEqual({
		kind: "grantRole",
		subject: { type: "user", id: "bob" },
		role: "editor",
	});
	expect(Object.hasOwn(bound.mutation, "expiresAt")).toBe(false);
	expect(Object.hasOwn(bound.mutation, "prior")).toBe(false);
	expect(bound.audit).toEqual({
		id: key,
		tenantId: TENANT,
		resourceType: "project",
		resourceId: "p1",
		actor: CAROL,
		action: "member.granted",
		subject: { type: "user", id: "bob" },
		occurredAt: new Date(NOW),
		idempotencyKey: key,
	});
	expect(Object.hasOwn(bound.audit, "lineageWitness")).toBe(false);
	expect(Object.hasOwn(bound, "expectedPolicy")).toBe(false);
	expect(bound.requiredEligibleSubjects).toEqual([CAROL, { type: "user", id: "bob" }]);

	const dated = requireEffect(effectFor(grant("req-grant-dated", NOW + 5_000)));
	expect(dated.mutation).toEqual({
		kind: "grantRole",
		subject: { type: "user", id: "bob" },
		role: "editor",
		expiresAt: new Date(NOW + 5_000),
	});
});

test("change, revoke, and transfer effects keep their command and leave the prior witness out", () => {
	const changed = change("req-change", NOW + 9_000);
	expect(changed.payload.command).toBe("changeRole");
	if (changed.payload.command !== "changeRole") throw new Error("change payload missing");
	expect(changed.payload.prior).toEqual({
		kind: "membership",
		membershipId: "m1",
		role: "viewer",
		expiresAt: 5_000,
	});
	const changedEffect = requireEffect(effectFor(changed));
	expect(changedEffect.mutation).toEqual({
		kind: "changeRole",
		subject: { type: "user", id: "bob" },
		role: "editor",
		expiresAt: new Date(NOW + 9_000),
	});
	expect(changedEffect.audit.action).toBe("member.role_changed");
	expect(Object.hasOwn(changedEffect.mutation, "prior")).toBe(false);

	const cleared = requireEffect(effectFor(change("req-change-clear", null)));
	expect(cleared.mutation).toEqual({
		kind: "changeRole",
		subject: { type: "user", id: "bob" },
		role: "editor",
		expiresAt: null,
	});

	const revoked = revoke("req-revoke");
	expect(revoked.payload.command).toBe("revokeMember");
	const revokedEffect = requireEffect(effectFor(revoked));
	expect(revokedEffect.mutation).toEqual({
		kind: "revokeMember",
		subject: { type: "user", id: "bob" },
	});
	expect(revokedEffect.audit.action).toBe("member.revoked");
	// A revoked member need not be eligible any more: only the applying actor is rechecked.
	expect(revokedEffect.requiredEligibleSubjects).toEqual([CAROL]);
	expect(Object.hasOwn(revokedEffect.mutation, "prior")).toBe(false);

	const moved = requireEffect(
		effectFor(transfer("req-transfer", { mode: "role", role: "editor" })),
	);
	expect(moved.mutation).toEqual({
		kind: "transferOwnership",
		to: { type: "user", id: "bob" },
		formerOwnerRole: "editor",
	});
	expect(moved.audit.action).toBe("ownership.transferred");
	expect(moved.audit.subject).toEqual({ type: "user", id: "bob" });
	expect(Object.hasOwn(moved.mutation, "prior")).toBe(false);

	const released = requireEffect(effectFor(transfer("req-transfer-none", { mode: "none" })));
	expect(released.mutation).toEqual({
		kind: "transferOwnership",
		to: { type: "user", id: "bob" },
	});
	expect(Object.hasOwn(released.mutation, "formerOwnerRole")).toBe(false);
});

test("a grant or change whose expiry is not after the effect instant is never built", () => {
	// Strictly after, as on the direct path: an expiry at the instant itself is already lapsed.
	for (const expiresAt of [5_000, NOW - 1, NOW]) {
		expect(effectFor(grant(`req-grant-lapsed-${expiresAt}`, expiresAt))).toBeUndefined();
		expect(effectFor(change(`req-change-lapsed-${expiresAt}`, expiresAt))).toBeUndefined();
	}
	// The same request builds once the effect instant precedes its expiry.
	const later = grant("req-grant-later", NOW + 1);
	expect(effectFor(later, { occurredAt: NOW + 1 })).toBeUndefined();
	expect(requireEffect(effectFor(later)).mutation).toMatchObject({ expiresAt: new Date(NOW + 1) });
	// A permanent membership and a revoke carry no expiry to lapse. A revoke's prior expiry is only
	// the witness of what is deleted.
	expect(effectFor(grant("req-grant-permanent", null))).toBeDefined();
	expect(effectFor(change("req-change-permanent", null))).toBeDefined();
	expect(effectFor(revoke("req-revoke-any"))).toBeDefined();
});

test("checked subjects collapse on one reference and stay distinct when only the type differs", () => {
	const request = grant("req-subjects");
	const team = { type: "team", id: "carol" };
	const bound = requireEffect(
		effectFor(request, {
			checkedSubjects: [BOB, team, { type: "user", id: "carol" }, BOB, team],
		}),
	);
	expect(bound.requiredEligibleSubjects).toEqual([CAROL, { type: "user", id: "bob" }, team]);

	const same = requireEffect(
		effectFor(request, {
			actor: BOB,
			checkedSubjects: [{ type: "user", id: "bob" }],
		}),
	);
	expect(same.requiredEligibleSubjects).toEqual([{ type: "user", id: "bob" }]);
	expect(same.audit.actor).toEqual(BOB);
	expect(same.idempotencyFingerprint).not.toBe(bound.idempotencyFingerprint);
});

test("a shared execution key collides on the audit id and the fingerprint still distinguishes the command", () => {
	const key = governanceFoundationExecutionKey(TENANT, "req-shared");
	const granted = { ...grant("req-shared-grant"), execution: { executionKey: key, attempt: 0 } };
	const revoked = { ...revoke("req-shared-revoke"), execution: { executionKey: key, attempt: 0 } };
	const grantEffect = requireEffect(effectFor(granted));
	const revokeEffect = requireEffect(effectFor(revoked));
	expect(grantEffect.audit.id).toBe(key);
	expect(revokeEffect.audit.id).toBe(key);
	expect(grantEffect.idempotencyKey).toBe(revokeEffect.idempotencyKey);
	expect(grantEffect.audit.action).toBe("member.granted");
	expect(revokeEffect.audit.action).toBe("member.revoked");
	expect(grantEffect.idempotencyFingerprint).not.toBe(revokeEffect.idempotencyFingerprint);
	expect(grantEffect.mutation.kind).toBe("grantRole");
	expect(revokeEffect.mutation.kind).toBe("revokeMember");
});

test("an illegal clock, audit id, expiry, missing execution, or unknown command omits the effect", () => {
	const request = grant("req-illegal");
	expect(effectFor(request, { occurredAt: -1 })).toBeUndefined();
	expect(effectFor(request, { occurredAt: 1.5 })).toBeUndefined();
	expect(effectFor(request, { occurredAt: INVALID_INSTANT })).toBeUndefined();
	expect(effectFor({ ...request, execution: null })).toBeUndefined();

	const emptyId = { ...request, requestId: "" };
	const longId = { ...request, requestId: "a".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1) };
	expect(validAuditEventId(emptyId.requestId)).toBe(false);
	expect(validAuditEventId(longId.requestId)).toBe(false);
	expect(effectFor(emptyId)).toBeUndefined();
	expect(effectFor(longId)).toBeUndefined();
	const longExecution = {
		...request,
		execution: { executionKey: "a".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1), attempt: 0 },
	};
	expect(validAuditEventId(longExecution.requestId)).toBe(true);
	expect(validAuditEventId(longExecution.execution.executionKey)).toBe(false);
	expect(effectFor(longExecution)).toBeUndefined();
	expect(validAuditEventId(executionKey(request))).toBe(true);
	expect(requireEffect(effectFor(request)).audit.id).toBe(executionKey(request));

	const changed = change("req-change-illegal", 9_000);
	for (const expiresAt of [-1, 1.5, INVALID_INSTANT]) {
		expect(
			effectFor({
				...request,
				payload: { ...request.payload, expiresAt } as GovernanceFoundationPayload,
			}),
		).toBeUndefined();
		expect(
			effectFor({
				...changed,
				payload: { ...changed.payload, expiresAt } as GovernanceFoundationPayload,
			}),
		).toBeUndefined();
	}

	expect(
		effectFor({
			...request,
			payload: {
				...request.payload,
				command: "issueInvitation",
			} as unknown as GovernanceFoundationPayload,
		}),
	).toBeUndefined();
});

test("an illegal prior witness stays out of the bound grant", () => {
	const request = grant("req-prior");
	const key = executionKey(request);
	const planted = {
		...request,
		payload: {
			...request.payload,
			prior: { kind: "membership", membershipId: "", role: "viewer", expiresAt: "nope" },
		} as unknown as GovernanceFoundationPayload,
	};
	const bound = requireEffect(effectFor(planted));
	const command = {
		kind: "grantRole" as const,
		resource: { type: "project", id: "p1" },
		subject: { type: "user", id: "bob" },
		role: "editor",
		idempotencyKey: key,
	};
	expect(bound.mutation).toEqual({
		kind: "grantRole",
		subject: { type: "user", id: "bob" },
		role: "editor",
	});
	const digest = fingerprint(
		commandFingerprintPayload({ tenantId: TENANT, actor: { ...CAROL } }, command),
	);
	if (typeof digest !== "string" || digest.length === 0) throw new Error("fingerprint was omitted");
	expect(bound.idempotencyFingerprint).toBe(digest);
	expect(Object.hasOwn(bound.mutation, "prior")).toBe(false);
	expect(Object.hasOwn(bound.audit, "lineageWitness")).toBe(false);
});

test("an expected policy is copied onto the effect only when the caller supplies one", () => {
	const request = grant("req-policy");
	const expectedPolicy: ExpectedPolicy = { generation: "4", tenantRolesRevision: "2" };
	const bound = requireEffect(effectFor(request, { expectedPolicy }));
	expect(bound.expectedPolicy).toEqual(expectedPolicy);
	const plain = requireEffect(effectFor(request));
	expect(Object.hasOwn(plain, "expectedPolicy")).toBe(false);
});

test("an empty tenant catalog compiles the base policy and its member roles", () => {
	const compiled = requirePolicy(compile(policyDocument));
	const base = definePolicy(policyDocument as never);
	expect(compiled.policy.version).toBe("contract-v1");
	expect(rolesOf(compiled.policy).project_viewer).toEqual(rolesOf(base).project_viewer);
	expect(rolesOf(compiled.policy).project_editor).toEqual(rolesOf(base).project_editor);
	expect(compiled.memberRoles).toEqual(memberRoles);
});

test("a document that is not a policy, or a catalog that cannot be read, is unavailable", () => {
	expect(
		compileGovernanceEffectivePolicy({
			document: "{",
			generation: "9",
			resourceType: "project",
			memberRoles,
			tenantRoles: catalog([]),
		}),
	).toBe("unavailable");
	expect(compile(null)).toBe("unavailable");
	expect(compile([])).toBe("unavailable");
	expect(compile({ version: "contract-v1" })).toBe("unavailable");
	const unreadable: TenantCustomRoles = {
		revision: "2",
		get roles(): TenantCustomRoles["roles"] {
			throw new Error("roles unreadable");
		},
	};
	expect(
		compileGovernanceEffectivePolicy({
			document: JSON.stringify(policyDocument),
			generation: "9",
			resourceType: "project",
			memberRoles,
			tenantRoles: unreadable,
		}),
	).toBe("unavailable");
});

test("a compiling tenant role overrides the member-role map and an unusable role is omitted", () => {
	const base = requirePolicy(compile(policyDocument));
	const compiled = requirePolicy(compile(policyDocument, [storedRole()]));
	expect(compiled.memberRoles.editor).toBe("project_editor");
	expect(compiled.memberRoles.viewer).toBe("project_viewer");
	const policyRole = compiled.memberRoles["custom:reviewer"];
	if (typeof policyRole !== "string") throw new Error("custom role was omitted");
	expect(policyRole.startsWith(CUSTOM_POLICY_ROLE_PREFIX)).toBe(true);
	expect(Object.hasOwn(rolesOf(base.policy), policyRole)).toBe(false);
	expect(Object.hasOwn(rolesOf(compiled.policy), policyRole)).toBe(true);
	expect(JSON.stringify(rolesOf(compiled.policy)[policyRole])).toContain("project:read");

	const omitted = [
		storedRole({ rules: "{" }),
		storedRole({ resourceType: "document" }),
		storedRole({ deletedAt: new Date(2_000) }),
		{ resourceType: "project", name: "custom:reviewer", undecodable: true as const },
	];
	for (const role of omitted) {
		const without = requirePolicy(compile(policyDocument, [role]));
		expect(without.memberRoles).toEqual(memberRoles);
		expect(Object.keys(rolesOf(without.policy))).toEqual(Object.keys(rolesOf(base.policy)));
	}
});
