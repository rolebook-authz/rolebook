import { definePolicy, type ResourceRef, type Subject, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingClock,
	type SharingIdGenerator,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingAdapterContractMembership,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../src/index.js";

const { primary: tenantA } = sharingAdapterContractTenants;
const knownSubjects: readonly Subject[] = Object.values(sharingAdapterContractSubjects);
const { outsider } = sharingAdapterContractSubjects;

// These fixtures mirror packages/sharing/tests/memory-contract.test.ts, which runs the same contract
// for the memory adapter's own gate. Keep the two in step when a contract case needs new setup.

/** Authoritative eligibility shared by the identity preflight and the adapter's fence. */
class Eligibility {
	private readonly revoked = new Set<string>();

	isEligible(tenantId: string, subject: ResourceRef): boolean {
		if (tenantId !== tenantA) return false;
		if (this.revoked.has(`${subject.type}\u0000${subject.id}`)) return false;
		return knownSubjects.some(
			(candidate) =>
				candidate.type === subject.type && candidate.id === subject.id && candidate !== outsider,
		);
	}

	revoke(subject: ResourceRef): void {
		this.revoked.add(`${subject.type}\u0000${subject.id}`);
	}
}

/** The fixture's one clock, which `withAdapter` may move to build a misbehaving adapter. */
export interface ReferenceClock extends SharingClock {
	set(value: Date): void;
}

class Clock implements ReferenceClock {
	private value = new Date("2025-01-01T00:00:00.000Z");

	now(): Date {
		return new Date(this.value);
	}

	set(value: Date): void {
		this.value = new Date(value);
	}
}

class Ids implements SharingIdGenerator {
	private sequence = 0;

	next(): string {
		this.sequence += 1;
		return `reference_${this.sequence}`;
	}
}

class Identity implements TenantIdentityAdapter {
	constructor(private readonly eligibility: Eligibility) {}

	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		return this.principalOf(input);
	}

	/** The memory adapter's strict listing pages capture the actor in their opening turn. */
	capturePagePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly evaluatedAt: string;
	}) {
		return { principal: this.principalOf(input), expiryDependencies: [] };
	}

	private principalOf(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal {
		const subject = knownSubjects.find(
			(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
		);
		return Object.freeze({
			eligible: this.eligibility.isEligible(input.tenantId, input.subject),
			subject: subject ?? input.subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	}

	async matchesInvitationRecipient(
		input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
	): Promise<boolean> {
		return input.recipient.type === "subject"
			? input.recipient.subject.type === input.principal.subject.type &&
					input.recipient.subject.id === input.principal.subject.id
			: input.principal.subject.attributes?.email === input.recipient.email;
	}
}

/** The canonical contract policy: owner manages everything; editor and viewer only read. */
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
		project_editor: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

/**
 * Builds the reference fixture. `withAdapter` lets a test wrap the memory adapter, for example to
 * give it a cross-tenant move the reference adapter deliberately does not support.
 */
export function referenceFactory(
	withAdapter: (memory: MemorySharingAdapter, clock: ReferenceClock) => SharingAdapter = (memory) =>
		memory,
): SharingAdapterContractFactory {
	return {
		create() {
			const clock = new Clock();
			const eligibility = new Eligibility();
			// The contract flips these to prove that only a literal `true` passes a fence: both
			// fences at once, or the fact revalidation alone while eligibility stays honest.
			let nonBooleanFences = false;
			let nonBooleanFactRevalidation = false;
			const memory = createMemorySharingAdapter({
				clock,
				fenceEligibleSubjects: ({ tenantId, subjects }) =>
					nonBooleanFences
						? ("false" as unknown as boolean)
						: subjects.every((subject) => eligibility.isEligible(tenantId, subject)),
				// Strict pages read the same time-free rule as evidence: the fence's fail-closed answer.
				readEligibleSubjects: ({ tenantId, subjects }) => ({
					eligible:
						!nonBooleanFences &&
						subjects.every((subject) => eligibility.isEligible(tenantId, subject)),
					expiryDependencies: [],
				}),
				// Facts stay unverifiable in this fixture (false), as before the toggles existed.
				revalidateAuthorizationFacts: () =>
					nonBooleanFences || nonBooleanFactRevalidation ? ("false" as unknown as boolean) : false,
				fenceInvitationRecipient: ({ recipient, subject, tenantId }) =>
					tenantId === tenantA &&
					(recipient.type === "subject"
						? recipient.subject.type === subject.type && recipient.subject.id === subject.id
						: knownSubjects.some(
								(candidate) =>
									candidate.type === subject.type &&
									candidate.id === subject.id &&
									candidate.attributes?.email === recipient.email,
							)),
			});
			const adapter = withAdapter(memory, clock);
			const definition = defineSharing({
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
						adapter,
					},
				},
			});
			return {
				adapter,
				sharing: createSharing<SharingResourceConfigurations>({
					definition,
					identity: new Identity(eligibility),
					invitationTokens: createHmacInvitationTokens(
						"rbk1_YSCaT8NKkozF-EthGoBxcAyIM3GltJ2J-7ohUnB9kGEuTyA9g",
					),
					clock,
					ids: new Ids(),
				}),
				readAudits: () => memory.readAudit(),
				now: () => clock.now(),
				setNow: (value) => clock.set(value),
				revokeTenantEligibility: (subject) => eligibility.revoke(subject),
				useNonBooleanFences() {
					nonBooleanFences = true;
				},
				useNonBooleanFactRevalidation() {
					nonBooleanFactRevalidation = true;
				},
				// The memory adapter has no application table, so there is no row to delete.
				deleteApplicationResource() {},
				seedInTenant(tenantId, id) {
					memory.seed({
						tenantId,
						resourceId: id,
						resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
						owner: sharingAdapterContractSubjects.owner,
					});
				},
				seed(id = "project_1", memberships: readonly SharingAdapterContractMembership[] = []) {
					memory.seed({
						tenantId: tenantA,
						resourceId: id,
						resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
						owner: sharingAdapterContractSubjects.owner,
						// Pass each membership's expiry through explicitly: the expiring-membership cases
						// seed rows that lapse when the shared clock moves past them.
						memberships: memberships.map(({ subject, role, expiresAt }) => ({
							subject,
							role,
							...(expiresAt ? { expiresAt } : {}),
						})),
					});
				},
			};
		},
	};
}
