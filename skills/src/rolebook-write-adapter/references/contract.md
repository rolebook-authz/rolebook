# Run the adapter contract

`sharingAdapterContract()` returns named async cases. Register each with the app's test runner; the kit opens no database and needs no runner of its own. Each case calls the factory's `create` again, so every case starts from empty storage.

The fixture builds Rolebook Sharing over the adapter with the canonical contract policy and the exported contract subjects and tenants. The testkit README lists every rule; the ones that trip adapters most often:

1. `owner`, `editor`, `viewer`, and `invitee` are eligible in `tenant_a`. `outsider` and every subject in `tenant_b` are not. No principal has workspace assignments.
2. One clock is shared by the adapter and the sharing module and starts at `2025-01-01T00:00:00.000Z`. `setNow` moves it, and every adapter read must agree with the module that an expiry has passed.
3. The identity adapter resolves each contract subject with its exported `attributes.email`, and the adapter's recipient fence checks an email recipient against the same identity.
4. `revokeTenantEligibility` drops the subject from the state behind both the identity adapter and the adapter's eligibility fence.
5. `useNonBooleanFences` makes the eligibility fence, and the fact check, answer the string `"false"` from then on; `useNonBooleanFactRevalidation` does it for the fact check alone. Both change the callbacks the adapter already holds; never build a second adapter.
6. `seed` creates a private project owned by `owner` in `tenant_a`, with the memberships it is given and their expiry, and works again for an id whose earlier resource was deleted. Supply `seedInTenant` too.
7. If the adapter's delete seam checks that the application row is gone, supply `deleteApplicationResource`, which deletes that row inside the transaction it is given.
8. The listing cases read every page from one consistent snapshot, through the adapter's `runConsistentPage`. The fixture's identity below supplies page evidence. The adapter must offer `runConsistentPage`, and its eligibility fence needs a matching `readEligibleSubjects` that reads the same authority. An adapter without them fails the listing cases with `AccessListingUnavailableError` (`capability_missing` or `identity_evidence_missing`); that is the adapter's real listing behavior, so do not skip those cases.

The harness below stands for the app's own test code for its adapter. Write the real one with the user. If the adapter's eligibility fence locks rows of a member table rather than calling back, `revokeTenantEligibility` deletes that member row, and the toggles switch what the fence reads.

```ts file=authz/adapter-harness.ts
import type {
	InvitationRecipientFenceInput,
	SharingAdapter,
	SharingAuditEvent,
	SharingClock,
	TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import type { ResourceRef } from "@rolebook/core";

// Stands for the app's own test harness: an empty database per call, the adapter built over it
// with these fences and this clock, and helpers that write rows directly. Never copy it.
export interface AdapterFences {
	eligible(input: {
		readonly tenantId: string;
		readonly subjects: readonly ResourceRef[];
	}): boolean | Promise<boolean>;
	authorizationFacts(input: {
		readonly tenantId: string;
		readonly facts: readonly TransactionalAuthorizationFact[];
	}): boolean | Promise<boolean>;
	invitationRecipient(input: InvitationRecipientFenceInput): boolean | Promise<boolean>;
}

export interface AdapterHarness {
	readonly adapter: SharingAdapter;
	seedProject(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly owner: ResourceRef;
		readonly memberships: readonly {
			readonly subject: ResourceRef;
			readonly role: "editor" | "viewer";
			readonly expiresAt?: Date;
		}[];
	}): Promise<void>;
	readAudits(): Promise<readonly SharingAuditEvent[]>;
	deleteApplicationResource(resourceId: string, transaction: unknown): Promise<void>;
}

export declare function createAdapterHarness(input: {
	readonly clock: SharingClock;
	readonly fences: AdapterFences;
}): Promise<AdapterHarness>;
```

```ts file=authz/adapter.contract.test.ts
import { test } from "bun:test";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	sharingAdapterContract,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "@rolebook/sharing-testkit";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import { createAdapterHarness } from "./adapter-harness";

const { primary: tenantA } = sharingAdapterContractTenants;
const { owner, outsider } = sharingAdapterContractSubjects;
const known = Object.values(sharingAdapterContractSubjects);
const same = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;
// A literal "false" string: the contract proves that only a literal true passes a fence.
const notABoolean = "false" as unknown as boolean;

// The canonical contract policy: the owner manages everything; editor and viewer only read.
const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_editor: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

const factory: SharingAdapterContractFactory = {
	async create() {
		let now = new Date("2025-01-01T00:00:00.000Z");
		const clock = { now: () => new Date(now) };
		const revoked: ResourceRef[] = [];
		// A fresh epoch per fixture: each one restarts `revoked`, so revisions repeat across fixtures.
		const epoch = `adapter-contract-fixture-${crypto.randomUUID()}`;
		let nonBooleanFences = false;
		let nonBooleanFacts = false;
		const eligible = (tenantId: string, subject: ResourceRef) =>
			tenantId === tenantA &&
			!revoked.some((entry) => same(entry, subject)) &&
			known.some((candidate) => same(candidate, subject) && candidate !== outsider);

		const harness = await createAdapterHarness({
			clock,
			fences: {
				eligible: ({ tenantId, subjects }) =>
					nonBooleanFences ? notABoolean : subjects.every((subject) => eligible(tenantId, subject)),
				// Facts stay unverifiable in this fixture, so a mutation that carries them is refused.
				authorizationFacts: () => (nonBooleanFences || nonBooleanFacts ? notABoolean : false),
				invitationRecipient: ({ tenantId, recipient, subject }) =>
					tenantId === tenantA &&
					(recipient.type === "subject"
						? same(recipient.subject, subject)
						: known.some(
								(candidate) =>
									same(candidate, subject) && candidate.attributes.email === recipient.email,
							)),
			},
		});

		const principalOf = ({ tenantId, subject }: { tenantId: string; subject: ResourceRef }) => ({
			eligible: eligible(tenantId, subject),
			subject: known.find((candidate) => same(candidate, subject)) ?? subject,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [],
		});
		const identity: TenantIdentityAdapter = {
			resolvePrincipal: async (input) => principalOf(input),
			// Listing pages need identity evidence. The fixture's identity is in-process state: the
			// memory adapter captures it synchronously; any other adapter brackets it. Every identity
			// change appends to `revoked`, so within this fixture's own epoch its length is a revision
			// that never repeats.
			capturePagePrincipal: (input) => ({ principal: principalOf(input), expiryDependencies: [] }),
			resolvePagePrincipal: async (input) => ({
				principal: principalOf(input),
				expiryDependencies: [],
				epoch,
				revision: String(revoked.length),
			}),
			matchesInvitationRecipient: async ({ principal, recipient }) =>
				recipient.type === "subject"
					? same(recipient.subject, principal.subject)
					: principal.subject.attributes?.email === recipient.email,
		};

		return {
			adapter: harness.adapter,
			sharing: createSharing<SharingResourceConfigurations>({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles: { editor: "project_editor", viewer: "project_viewer" },
							ownershipRole: "project_owner",
							actions: {
								read: "project:read",
								manage_members: "project:manage_members",
								manage_invitations: "project:manage_invitations",
								transfer_ownership: "project:transfer_ownership",
							},
							management: {
								members: "project:manage_members",
								invitations: "project:manage_invitations",
								ownership: "project:transfer_ownership",
							},
							adapter: harness.adapter,
						},
					},
				}),
				identity,
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				clock,
			}),
			readAudits: () => harness.readAudits(),
			now: () => clock.now(),
			setNow: (value) => {
				now = new Date(value);
			},
			revokeTenantEligibility: (subject) => {
				revoked.push(subject);
			},
			useNonBooleanFences: () => {
				nonBooleanFences = true;
			},
			useNonBooleanFactRevalidation: () => {
				nonBooleanFacts = true;
			},
			deleteApplicationResource: (resourceId, transaction) =>
				harness.deleteApplicationResource(resourceId, transaction),
			seedInTenant: (tenantId, id) =>
				harness.seedProject({ tenantId, resourceId: id, owner, memberships: [] }),
			seed: (id = "project_1", memberships = []) =>
				harness.seedProject({ tenantId: tenantA, resourceId: id, owner, memberships }),
		};
	},
};

for (const contract of sharingAdapterContract(factory)) {
	test(contract.name, contract.run);
}
```

Run the file with the app's test runner. Each case is named for the guarantee it checks. With Vitest or Jest, change only the import line.
