import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	concealing,
	concealments,
	refusesInvalidMutationDates,
} from "../../sharing-testkit/runner/mutation-dates.js";
import {
	type AdapterMutation,
	type ApplyMutationRequest,
	createMemorySharingAdapter,
	type SharingAuditEvent,
	type SharingInvitation,
} from "../src/index.js";
import { captureMutationDates } from "../src/mutation-dates.js";

const owner = { type: "user", id: "owner" };
const key = { tenantId: "tenant", resourceId: "p1" };

function seeded() {
	const adapter = createMemorySharingAdapter();
	adapter.seed({ ...key, resource: trustedResource({ type: "project", id: "p1" }), owner });
	return adapter;
}

test("the memory store refuses a mutation date that is not a valid Date", async () => {
	const adapter = seeded();
	const access = await adapter.readAccess({ ...key, requiredEligibleSubjects: [owner] });
	await refusesInvalidMutationDates({
		adapter,
		...key,
		resourceVersion: access?.resourceVersion ?? "",
		owner,
	});
});

test("the memory store refuses a deletion date that is not a valid Date", async () => {
	const adapter = seeded();
	const remove = (occurredAt: unknown) =>
		adapter.resourceDeleted({
			...key,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: occurredAt as Date,
		});
	for (const value of ["2026-01-01T00:00:00Z", 0, null, undefined, new Date(Number.NaN)])
		await expect(remove(value)).rejects.toThrow(new RangeError("Expected a valid Date"));
	expect(await remove(new Date())).toBe("applied");
});

/** Every field each type has: `Required` makes a new field an error here until it is listed. */
const at = new Date("2026-01-01T00:00:00.000Z");
const recipient = { type: "subject", subject: { type: "user", id: "guest" } } as const;
const invitation: Required<SharingInvitation> = {
	id: "invitation",
	recipient,
	role: "viewer",
	tokenDigest: "digest",
	expiresAt: at,
	createdAt: at,
	createdBy: owner,
	consumedAt: at,
	consumedBy: owner,
	revokedAt: at,
	revokedBy: owner,
	membershipExpiresAt: at,
};
const mutations: {
	readonly [K in AdapterMutation["kind"]]: Required<Extract<AdapterMutation, { kind: K }>>;
} = {
	grantRole: { kind: "grantRole", subject: owner, role: "viewer", expiresAt: at },
	changeRole: { kind: "changeRole", subject: owner, role: "viewer", expiresAt: null },
	revokeMember: { kind: "revokeMember", subject: owner },
	transferOwnership: { kind: "transferOwnership", to: owner, formerOwnerRole: "editor" },
	issueInvitation: { kind: "issueInvitation", invitation },
	consumeInvitation: {
		kind: "consumeInvitation",
		invitationId: "invitation",
		tokenDigest: "digest",
		recipient,
		subject: owner,
		consumedAt: at,
	},
	revokeInvitation: {
		kind: "revokeInvitation",
		invitationId: "invitation",
		revokedAt: at,
		revokedBy: owner,
	},
};
const audit: Required<SharingAuditEvent> = {
	source: "source",
	planDigest: "plan",
	id: "audit",
	tenantId: "tenant",
	resourceType: "project",
	resourceId: "p1",
	actor: owner,
	action: "member.granted",
	subject: owner,
	invitationId: "invitation",
	fromTenantId: "from",
	toTenantId: "to",
	occurredAt: at,
	idempotencyKey: "key",
	lineageDirect: "direct",
	lineageWitness: "witness",
};

for (const mutation of Object.values(mutations))
	test(`every field of a ${mutation.kind} request is captured with one read`, () => {
		const request: Required<ApplyMutationRequest> = {
			...key,
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: owner,
			requiredEligibleSubjects: [owner],
			requiredAuthorizationFacts: [
				{ type: "fact", tenantId: "tenant", subject: owner, values: { role: "admin" } },
			],
			mutation,
			audit,
			idempotencyKey: "key",
			idempotencyFingerprint: "fingerprint",
			expectedPolicy: { generation: "1", tenantRolesRevision: "2" },
			policyVersion: "version",
			reliedAuthorityExpiries: [1],
		};
		expect(captureMutationDates(request)).toStrictEqual(request);
		for (const how of concealments)
			expect(captureMutationDates(concealing(how)(request))).toStrictEqual(request);
	});

test("an absent optional field stays absent", () => {
	const { kind, subject, role } = mutations.changeRole;
	const copy = captureMutationDates({
		mutation: { kind, subject, role, expiresAt: undefined },
		audit: { ...audit, subject: undefined },
		requiredAuthorizationFacts: undefined,
		policyVersion: undefined,
	} as never);
	expect(Object.keys(copy).sort()).toEqual(["audit", "mutation"]);
	expect(Object.keys(copy.mutation)).toEqual(["kind", "subject", "role"]);
	expect(copy.audit).not.toHaveProperty("subject");
});
