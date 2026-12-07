import { mock } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createMemorySharingAdapter,
	type InvitationRecipientFenceInput,
	type SharingClock,
	type TransactionalAuthorizationFact,
} from "@rolebook/sharing";

// Runs the skill's contract fixture, unchanged, over the in-memory reference adapter in place of
// the app's harness. Every contract case must pass, so the fixture the skill teaches is complete.
const snippets = `${import.meta.dir}/../.snippets/rolebook-write-adapter/authz`;

interface Fences {
	eligible(input: {
		readonly tenantId: string;
		readonly subjects: readonly ResourceRef[];
	}): boolean;
	authorizationFacts(input: {
		readonly tenantId: string;
		readonly facts: readonly TransactionalAuthorizationFact[];
	}): boolean;
	invitationRecipient(input: InvitationRecipientFenceInput): boolean;
}

async function createAdapterHarness(input: {
	readonly clock: SharingClock;
	readonly fences: Fences;
}) {
	const memory = createMemorySharingAdapter({
		clock: input.clock,
		fenceEligibleSubjects: (value) => input.fences.eligible(value),
		// The same eligibility authority as page evidence: only a literal true is eligible, so the
		// contract's non-boolean fence stays a refusal; nothing in it expires.
		readEligibleSubjects: (value) => ({
			eligible: input.fences.eligible(value) === true,
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: (value) => input.fences.authorizationFacts(value),
		fenceInvitationRecipient: (value) => input.fences.invitationRecipient(value),
	});
	return {
		adapter: memory,
		async seedProject(seed: {
			readonly tenantId: string;
			readonly resourceId: string;
			readonly owner: ResourceRef;
			readonly memberships: readonly {
				readonly subject: ResourceRef;
				readonly role: "editor" | "viewer";
				readonly expiresAt?: Date;
			}[];
		}) {
			memory.seed({
				tenantId: seed.tenantId,
				resourceId: seed.resourceId,
				resource: trustedResource({ type: "project", id: seed.resourceId }, [], {
					visibility: "private",
				}),
				owner: seed.owner,
				memberships: seed.memberships.map(({ subject, role, expiresAt }) => ({
					subject,
					role,
					...(expiresAt ? { expiresAt } : {}),
				})),
			});
		},
		readAudits: async () => memory.readAudit(),
		// The memory adapter has no application table, so there is no row to delete.
		deleteApplicationResource: async () => {},
	};
}

mock.module(`${snippets}/adapter-harness.ts`, () => ({ createAdapterHarness }));
await import(`${snippets}/adapter.contract.test.ts`);
