import { describe, expect, test } from "bun:test";
import {
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	type Subject,
	trustedResource,
} from "@rolebook/core";
import {
	customRolesContract,
	policyStoreContract,
	policyVersionsContract,
	type SharingAdapterContractMembership,
	sharingAdapterContract,
	sharingPreviewContract,
	type SharingAdapterContractFactory,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../../sharing-testkit/src/index.js";
import {
	type AccessibleCandidatePage,
	AccessibleListingError,
	type ApplyMutationRequest,
	captureRequestingPrincipals,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	InvalidCursorError,
	type InvitationTokenProtector,
	MAX_ACCESS_BATCH_SIZE,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
	type SharingAdapter,
	type SharingAuditEvent,
	type SharingClock,
	type SharingIdGenerator,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type PagePrincipalSnapshot,
	type TenantPrincipal,
} from "../src/index.js";
import { ownerInventoryContract } from "./owner-inventory-contract.js";
import { staticPageIdentity, withPageReads } from "./page-hooks.js";
import {
	coverAuthorizationFacts,
	policyStoreMemoryFactory,
	policyVersionsMemoryFactory,
} from "./policy-contract-factory.js";

/** Audit events of mutations and lifecycle calls; `seed` also records `resource.initialized`. */
function mutationAudit(adapter: { readAudit(): readonly SharingAuditEvent[] }) {
	return adapter.readAudit().filter((event) => event.action !== "resource.initialized");
}

const { primary: tenantA } = sharingAdapterContractTenants;
const {
	owner,
	editor,
	viewer,
	invitee,
	outsider,
	projectionUser,
	projectionService,
	projectionUnrelated,
} = sharingAdapterContractSubjects;
const knownSubjects = [
	owner,
	editor,
	viewer,
	invitee,
	outsider,
	projectionUser,
	projectionService,
	projectionUnrelated,
] as const;

// packages/sharing-testkit/tests/memory-reference.test.ts mirrors these fixtures to gate the testkit's
// own coverage. Keep the two in step when a contract case needs new setup.

/**
 * The authoritative tenant-eligibility state for a fixture. The identity preflight and the
 * adapter's `requiredEligibleSubjects` fence both read it, so revoking here reproduces a real
 * mid-command membership removal rather than only weakening the preflight.
 */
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

class Clock implements SharingClock {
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
		return `contract_${this.sequence}`;
	}
}

class Identity implements TenantIdentityAdapter {
	constructor(
		private readonly assignments: readonly RoleAssignment[] = Object.freeze([]),
		private readonly eligibility: Eligibility = new Eligibility(),
	) {}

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
	}): PagePrincipalSnapshot {
		return { principal: this.principalOf(input), expiryDependencies: [] };
	}

	protected principalOf(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal {
		const subject = knownSubjects.find(
			(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
		);
		return Object.freeze({
			eligible: this.eligibility.isEligible(input.tenantId, input.subject),
			subject: (subject ?? input.subject) as Subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: this.assignments,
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

function createContractSharing(
	adapter: SharingAdapter,
	clock: Clock,
	identity: TenantIdentityAdapter = new Identity(),
	invitationTokens: InvitationTokenProtector = createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
	ids: SharingIdGenerator = new Ids(),
) {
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
	return createSharing<SharingResourceConfigurations>({
		definition,
		identity,
		invitationTokens,
		clock,
		ids,
		// Several cases deliberately exhaust conflict retries. Skip the real pauses so they stay
		// fast; mutation-retry.test.ts covers the backoff schedule itself.
		mutationWait: async () => undefined,
	});
}

describe("memory sharing adapter contract", () => {
	const factory: SharingAdapterContractFactory = {
		create() {
			const clock = new Clock();
			const eligibility = new Eligibility();
			// The contract flips these to prove that only a literal `true` passes a fence: both
			// fences at once, or the fact revalidation alone while eligibility stays honest.
			let nonBooleanFences = false;
			let nonBooleanFactRevalidation = false;
			const adapter = createMemorySharingAdapter({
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
			return {
				adapter,
				sharing: createContractSharing(adapter, clock, new Identity(undefined, eligibility)),
				readAudits: () => adapter.readAudit(),
				now: () => clock.now(),
				setNow: (value) => clock.set(value),
				revokeTenantEligibility: (subject) => eligibility.revoke(subject),
				useNonBooleanFences() {
					nonBooleanFences = true;
				},
				useNonBooleanFactRevalidation() {
					nonBooleanFactRevalidation = true;
				},
				seedInTenant(tenantId, id) {
					adapter.seed({
						tenantId,
						resourceId: id,
						resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
						owner,
					});
				},
				seed(id = "project_1", memberships: readonly SharingAdapterContractMembership[] = []) {
					adapter.seed({
						tenantId: tenantA,
						resourceId: id,
						resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
						owner,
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
	test(
		"owner inventory isolates tenants and subjects after loss of eligibility",
		ownerInventoryContract(factory),
		30_000,
	);
	for (const contract of sharingAdapterContract(factory)) {
		test(contract.name, contract.run);
	}
	for (const contract of sharingPreviewContract(factory)) {
		test(contract.name, contract.run);
	}

	test("rejects a hand-built catalog that aliases the ownership role as a member role", () => {
		const adapter = createMemorySharingAdapter();
		const policy = definePolicy({
			resources: {
				project: { actions: ["read"] },
			},
			roles: {
				project_owner: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		});
		expect(() =>
			createSharing({
				definition: {
					policy,
					resources: {
						project: {
							memberRoles: { owner: "project_owner" },
							ownershipRole: "project_owner",
							actions: { read: "project:read" },
							management: {
								members: "project:read",
								invitations: "project:read",
								ownership: "project:read",
							},
							adapter,
						},
					},
				},
				identity: new Identity(),
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
			}),
		).toThrow("Ownership role cannot be exposed as an ordinary member role");
	});

	test("keeps opaque tenant/resource and lifecycle key tuples distinct", async () => {
		const adapter = createMemorySharingAdapter();
		for (const [tenantId, resourceId] of [
			["a", "b\u0000c"],
			["a\u0000b", "c"],
			[tenantA, "project:a"],
			[tenantA, "project"],
		]) {
			if (tenantId === undefined || resourceId === undefined) throw new Error("Missing tuple");
			adapter.seed({
				tenantId,
				resourceId,
				resource: trustedResource({ type: "project", id: resourceId }),
				owner,
			});
			await expect(
				adapter.readAccess({ tenantId, resourceId, requiredEligibleSubjects: [] }),
			).resolves.toMatchObject({ tenantId, resourceId });
		}
		for (const [resourceId, idempotencyKey] of [
			["project:a", "b"],
			["project", "a:b"],
		] as const) {
			await expect(
				adapter.resourceDeleted({
					tenantId: tenantA,
					resourceId,
					actor: owner,
					idempotencyKey,
					occurredAt: new Date(0),
				}),
			).resolves.toBe("applied");
			await expect(
				adapter.readAccess({ tenantId: tenantA, resourceId, requiredEligibleSubjects: [] }),
			).resolves.toBeUndefined();
		}
	});

	test("advances large resource versions exactly and rejects the stale write", async () => {
		const adapter = createMemorySharingAdapter();
		const resource = { type: "project", id: "large-version" } as const;
		adapter.seed({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource),
			owner,
			resourceVersion: "9007199254740992",
		});
		adapter.advanceResourceVersion({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource, [], { active: false }),
		});
		await expect(
			adapter.readAccess({
				tenantId: tenantA,
				resourceId: resource.id,
				requiredEligibleSubjects: [],
			}),
		).resolves.toMatchObject({ resourceVersion: "9007199254740993" });
		await expect(
			adapter.applyMutation({
				tenantId: tenantA,
				resourceId: resource.id,
				expectedResourceVersion: "9007199254740992",
				expectedSharingRevision: "1",
				actor: owner,
				requiredEligibleSubjects: [owner, invitee],
				mutation: { kind: "grantRole", subject: invitee, role: "viewer" },
				idempotencyKey: "stale-large",
				idempotencyFingerprint: "stale-large",
				audit: {
					id: "stale-large",
					tenantId: tenantA,
					resourceType: resource.type,
					resourceId: resource.id,
					actor: owner,
					action: "member.granted",
					occurredAt: new Date(0),
					idempotencyKey: "stale-large",
				},
			}),
		).resolves.toEqual({ status: "conflict" });
		expect(mutationAudit(adapter)).toEqual([]);
	});

	for (const delay of ["identity", "storage", "eligibility"] as const) {
		test(`rejects invitations that expire during ${delay} callbacks`, async () => {
			const clock = new Clock();
			let advanceDuringEligibility = false;
			class DelayedIdentity extends Identity {
				override async matchesInvitationRecipient(
					input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
				) {
					const result = await super.matchesInvitationRecipient(input);
					if (delay === "identity") clock.set(new Date("2025-01-03T00:00:00.000Z"));
					if (delay === "eligibility") advanceDuringEligibility = true;
					return result;
				}
			}
			const adapter = createMemorySharingAdapter({
				clock,
				...(delay === "eligibility"
					? {
							fenceEligibleSubjects: async () => {
								if (advanceDuringEligibility) {
									await Promise.resolve();
									clock.set(new Date("2025-01-03T00:00:00.000Z"));
								}
								return true;
							},
						}
					: {}),
				fenceInvitationRecipient() {
					if (delay === "storage") clock.set(new Date("2025-01-03T00:00:00.000Z"));
					return true;
				},
			});
			const resource = { type: "project", id: "delayed-invitation" } as const;
			adapter.seed({
				tenantId: tenantA,
				resourceId: resource.id,
				resource: trustedResource(resource),
				owner,
			});
			const sharing = createContractSharing(adapter, clock, new DelayedIdentity());
			const issue = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date("2025-01-02T00:00:00.000Z"),
				idempotencyKey: "issue-delayed",
			});
			if (!issue.ok || !issue.invitation) throw new Error("Invitation was not issued");
			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: invitee }).execute({
					kind: "acceptInvitation",
					resource,
					token: issue.invitation.token,
					idempotencyKey: "accept-delayed",
				}),
			).resolves.toMatchObject({
				ok: false,
				code: delay === "identity" ? "INVITATION_EXPIRED" : "INVITATION_UNAVAILABLE",
			});
			await expect(
				adapter.readAccess({
					tenantId: tenantA,
					resourceId: resource.id,
					requiredEligibleSubjects: [],
				}),
			).resolves.toMatchObject({ memberships: [] });
			await expect(
				adapter.readInvitation({
					tenantId: tenantA,
					resourceId: resource.id,
					invitationId: issue.invitation.id,
				}),
			).resolves.not.toHaveProperty("consumedAt");
			expect(mutationAudit(adapter).map((event) => event.action)).toEqual(["invitation.issued"]);
		});
	}

	for (const eligibilityFence of [false, true]) {
		test(`preserves a reentrant revocation with ${eligibilityFence ? "a synchronous" : "no"} eligibility fence`, async () => {
			const clock = new Clock();
			const resource = { type: "project", id: "recipient-reentrancy" } as const;
			let revocation: Promise<unknown> | undefined;
			const adapter = createMemorySharingAdapter({
				clock,
				...(eligibilityFence ? { fenceEligibleSubjects: () => true } : {}),
				fenceInvitationRecipient({ invitationId }) {
					revocation = adapter.applyMutation({
						tenantId: tenantA,
						resourceId: resource.id,
						expectedResourceVersion: "1",
						expectedSharingRevision: "2",
						actor: owner,
						requiredEligibleSubjects: [owner],
						mutation: {
							kind: "revokeInvitation",
							invitationId,
							revokedAt: clock.now(),
							revokedBy: owner,
						},
						idempotencyKey: "reentrant-revoke",
						idempotencyFingerprint: "reentrant-revoke",
						audit: {
							id: "reentrant-revoke",
							tenantId: tenantA,
							resourceType: resource.type,
							resourceId: resource.id,
							actor: owner,
							action: "invitation.revoked",
							occurredAt: clock.now(),
							idempotencyKey: "reentrant-revoke",
						},
					});
					return true;
				},
			});
			adapter.seed({
				tenantId: tenantA,
				resourceId: resource.id,
				resource: trustedResource(resource),
				owner,
			});
			const sharing = createContractSharing(adapter, clock);
			const issued = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date("2025-01-02T00:00:00.000Z"),
				idempotencyKey: "issue-reentrant",
			});
			if (!issued.ok || !issued.invitation) throw new Error("Invitation was not issued");
			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: invitee }).execute({
					kind: "acceptInvitation",
					resource,
					token: issued.invitation.token,
					idempotencyKey: "accept-reentrant",
				}),
			).resolves.toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			await expect(revocation).resolves.toMatchObject({ status: "applied" });
			await expect(
				adapter.readInvitation({
					tenantId: tenantA,
					resourceId: resource.id,
					invitationId: issued.invitation.id,
				}),
			).resolves.toMatchObject({ revokedAt: clock.now() });
			await expect(
				adapter.readAccess({
					tenantId: tenantA,
					resourceId: resource.id,
					requiredEligibleSubjects: [],
				}),
			).resolves.toMatchObject({ memberships: [], sharingRevision: "3" });
			expect(mutationAudit(adapter).map((event) => event.action)).toEqual([
				"invitation.issued",
				"invitation.revoked",
			]);
		});
	}

	test("captures authorization targets before identity callbacks run", async () => {
		const adapter = createMemorySharingAdapter();
		const request = { resource: { type: "project", id: "denied" }, action: "read" };
		for (const [id, resourceOwner] of [
			["denied", editor],
			["owned", owner],
		] as const) {
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner: resourceOwner,
			});
		}
		class ChangingIdentity extends Identity {
			override async resolvePrincipal(
				input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0],
			) {
				request.resource.id = "owned";
				return super.resolvePrincipal(input);
			}
		}
		const tenant = createContractSharing(adapter, new Clock(), new ChangingIdentity()).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		await expect(tenant.authorize(request)).resolves.toMatchObject({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		await expect(tenant.authorize(request)).resolves.toMatchObject({
			allowed: true,
			code: "ALLOWED",
		});
		let getterCalls = 0;
		const accessor = {
			get resource() {
				getterCalls += 1;
				return request.resource;
			},
			action: "read",
		};
		await expect(tenant.authorize(accessor)).resolves.toMatchObject({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(getterCalls).toBe(0);
	});

	test("captures listing limits and cursors before identity callbacks run", async () => {
		const adapter = createMemorySharingAdapter();
		for (let index = 0; index < 150; index += 1) {
			const id = `project_${String(index).padStart(3, "0")}`;
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner,
			});
		}
		let changeRequest: (() => void) | undefined;
		let captures = 0;
		class ChangingIdentity extends Identity {
			override async resolvePrincipal(
				input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0],
			) {
				changeRequest?.();
				return super.resolvePrincipal(input);
			}
			// A strict listing page resolves the actor through this capture, so the change runs
			// from the identity callback the listing actually calls.
			override capturePagePrincipal(
				input: Parameters<Identity["capturePagePrincipal"]>[0],
			): PagePrincipalSnapshot {
				captures += 1;
				changeRequest?.();
				return super.capturePagePrincipal(input);
			}
		}
		const tenant = createContractSharing(adapter, new Clock(), new ChangingIdentity()).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		const first = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
		const later = await tenant.listAccessible({ type: "project", action: "read", limit: 100 });
		expect(first.resources.map((entry) => entry.resource.id)).toEqual(["project_000"]);
		if (first.nextCursor === undefined || later.nextCursor === undefined)
			throw new Error("Expected continuation cursors");
		const request = { type: "project", action: "read", limit: 1, cursor: first.nextCursor };
		const laterCursor = later.nextCursor;
		changeRequest = () => {
			request.limit = 150;
			request.cursor = laterCursor;
		};
		const listed = await tenant.listAccessible(request);
		expect(listed.resources.map((entry) => entry.resource.id)).toEqual(["project_001"]);
		expect(listed.nextCursor).toBeString();
		expect(listed.nextCursor).not.toContain("project_");
		expect(listed.exhausted).toBe(false);
		// The callback ran inside that listing, and the request it changed was already captured.
		expect(captures).toBe(3);
		await expect(tenant.listAccessible(request)).rejects.toThrow("limit must be between 1 and 100");
	});

	test("rejects unsupported listing requests with typed errors before any callback runs", async () => {
		const base = createMemorySharingAdapter();
		base.seed({
			tenantId: tenantA,
			resourceId: "project_a",
			resource: trustedResource({ type: "project", id: "project_a" }),
			owner,
		});
		let candidateCalls = 0;
		const adapter: SharingAdapter = {
			...base,
			async listCandidates(input) {
				candidateCalls += 1;
				return base.listCandidates(input);
			},
		};
		let identityCalls = 0;
		class CountingIdentity extends Identity {
			override async resolvePrincipal(
				input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0],
			) {
				identityCalls += 1;
				return super.resolvePrincipal(input);
			}
			override capturePagePrincipal(
				input: Parameters<Identity["capturePagePrincipal"]>[0],
			): PagePrincipalSnapshot {
				identityCalls += 1;
				return super.capturePagePrincipal(input);
			}
		}
		const listUnchecked = createContractSharing(
			adapter,
			new Clock(),
			new CountingIdentity(),
		).forTenant({ tenantId: tenantA, actor: owner }).listAccessible as unknown as (
			input: unknown,
		) => Promise<unknown>;
		let getterCalls = 0;
		const accessor = {
			get type() {
				getterCalls += 1;
				return "project";
			},
			action: "read",
			limit: 1,
		};
		const requests: readonly (readonly [unknown, string])[] = [
			[{ type: "project", action: "read", limit: 0 }, "INVALID_LIMIT"],
			[{ type: "project", action: "read", limit: 101 }, "INVALID_LIMIT"],
			[{ type: "project", action: "read", limit: 1.5 }, "INVALID_LIMIT"],
			[{ type: "project", action: "read" }, "INVALID_LIMIT"],
			// No field of a request with an accessor is captured, so it has no readable limit.
			[accessor, "INVALID_LIMIT"],
			[{ type: "folder", action: "read", limit: 1 }, "UNKNOWN_RESOURCE_TYPE"],
			[{ type: "toString", action: "read", limit: 1 }, "UNKNOWN_RESOURCE_TYPE"],
			[{ type: 1, action: "read", limit: 1 }, "UNKNOWN_RESOURCE_TYPE"],
			[{ action: "read", limit: 1 }, "UNKNOWN_RESOURCE_TYPE"],
			[{ type: "project", action: "delete", limit: 1 }, "UNKNOWN_ACTION"],
			[{ type: "project", action: "hasOwnProperty", limit: 1 }, "UNKNOWN_ACTION"],
			[{ type: "project", action: ["read"], limit: 1 }, "UNKNOWN_ACTION"],
			[{ type: "project", limit: 1 }, "UNKNOWN_ACTION"],
		];
		for (const [request, code] of requests) {
			const listing = listUnchecked(request);
			await expect(listing).rejects.toBeInstanceOf(AccessibleListingError);
			await expect(listing).rejects.toBeInstanceOf(RangeError);
			await expect(listing).rejects.toMatchObject({ name: "AccessibleListingError", code });
		}
		for (const cursor of ["", "z".repeat(MAX_OPAQUE_ID_LENGTH + 1), null, 42]) {
			const listing = listUnchecked({ type: "project", action: "read", limit: 1, cursor });
			await expect(listing).rejects.toBeInstanceOf(InvalidCursorError);
			await expect(listing).rejects.toBeInstanceOf(RangeError);
			await expect(listing).rejects.toMatchObject({
				name: "InvalidCursorError",
				code: "INVALID_CURSOR",
			});
		}
		// Request shape is checked in a fixed order: limit, type, action, then cursor.
		await expect(
			listUnchecked({ type: "folder", action: "delete", limit: 0, cursor: "" }),
		).rejects.toMatchObject({ code: "INVALID_LIMIT" });
		await expect(
			listUnchecked({ type: "folder", action: "delete", limit: 1, cursor: "" }),
		).rejects.toMatchObject({ code: "UNKNOWN_RESOURCE_TYPE" });
		await expect(
			listUnchecked({ type: "project", action: "delete", limit: 1, cursor: "" }),
		).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });
		// A raw adapter position, even one any adapter could hold, is not a sealed listing cursor.
		const position = listUnchecked({
			type: "project",
			action: "read",
			limit: 1,
			cursor: "z".repeat(MAX_OPAQUE_ID_LENGTH),
		});
		await expect(position).rejects.toBeInstanceOf(InvalidCursorError);
		await expect(position).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(getterCalls).toBe(0);
		expect(identityCalls).toBe(0);
		expect(candidateCalls).toBe(0);
	});

	test("returns an empty page to an ineligible principal only for a supported request", async () => {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_a",
			resource: trustedResource({ type: "project", id: "project_a" }),
			owner,
			memberships: [{ subject: outsider, role: "viewer" }],
		});
		const sharing = createContractSharing(adapter, new Clock());
		for (const context of [
			{ tenantId: tenantA, actor: outsider },
			{ tenantId: "tenant_b", actor: owner },
		]) {
			const tenant = sharing.forTenant(context);
			await expect(
				tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			).resolves.toEqual({ resources: [], exhausted: true });
			await expect(
				tenant.listAccessible({ type: "project", action: "read", limit: 10, cursor: "" }),
			).rejects.toBeInstanceOf(InvalidCursorError);
		}
	});

	test("rejects malformed candidate cursors at the memory adapter", async () => {
		const adapter = createMemorySharingAdapter();
		for (const cursor of ["", "z".repeat(MAX_OPAQUE_ID_LENGTH + 1), null, 42]) {
			await expect(
				adapter.listCandidates({
					tenantId: tenantA,
					principals: [owner],
					includeAllTenantResources: true,
					resourceIds: [],
					cursor: cursor as never,
					limit: 1,
				}),
			).rejects.toBeInstanceOf(InvalidCursorError);
		}
		await expect(
			adapter.listCandidates({
				tenantId: tenantA,
				principals: [owner],
				includeAllTenantResources: true,
				resourceIds: [],
				cursor: "z".repeat(MAX_OPAQUE_ID_LENGTH),
				limit: 1,
			}),
		).resolves.toEqual({ candidates: [], exhausted: true });
	});

	test("captures resource, role, subject, and idempotency before awaiting target identity", async () => {
		const adapter = createMemorySharingAdapter();
		for (const [id, resourceOwner] of [
			["authorized", owner],
			["unauthorized", editor],
		] as const) {
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner: resourceOwner,
			});
		}
		const command = {
			kind: "grantRole" as const,
			resource: { type: "project" as const, id: "authorized" },
			subject: { type: invitee.type, id: invitee.id } as { type: string; id: string },
			role: "viewer" as "viewer" | "editor",
			idempotencyKey: "original-command",
		};
		const original = structuredClone(command);
		let changed = false;
		class ChangingIdentity extends Identity {
			override async resolvePrincipal(
				input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0],
			) {
				const principal = await super.resolvePrincipal(input);
				if (input.subject.id === invitee.id && !changed) {
					changed = true;
					command.resource.id = "unauthorized";
					command.subject.id = owner.id;
					command.role = "editor";
					command.idempotencyKey = "changed-command";
				}
				return principal;
			}
		}
		const tenant = createContractSharing(adapter, new Clock(), new ChangingIdentity()).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		await expect(tenant.execute(command)).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		await expect(
			adapter.readAccess({
				tenantId: tenantA,
				resourceId: "authorized",
				requiredEligibleSubjects: [],
			}),
		).resolves.toMatchObject({
			memberships: [{ subject: { type: invitee.type, id: invitee.id }, role: "viewer" }],
		});
		await expect(
			adapter.readAccess({
				tenantId: tenantA,
				resourceId: "unauthorized",
				requiredEligibleSubjects: [],
			}),
		).resolves.toMatchObject({ memberships: [] });
		expect(mutationAudit(adapter)).toMatchObject([
			{ resourceId: "authorized", idempotencyKey: "original-command" },
		]);
		await expect(tenant.execute(original)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
	});

	test("captures invitation expiry and fields before token callbacks mutate the command", async () => {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: tenantA,
			resourceId: "original",
			resource: trustedResource({ type: "project", id: "original" }),
			owner,
		});
		const command = {
			kind: "issueInvitation" as const,
			resource: { type: "project" as const, id: "original" },
			recipient: { type: "email" as const, email: "before@example.test" },
			role: "viewer" as "viewer" | "editor",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "original-invitation",
		};
		const original = structuredClone(command);
		const tokens: InvitationTokenProtector = {
			issue: () => ({ secret: "secret", digest: "stored-digest" }),
			digest(payload) {
				command.resource.id = "changed";
				command.recipient.email = "after@example.test";
				command.role = "editor";
				command.expiresAt.setTime(0);
				command.idempotencyKey = "changed-invitation";
				return payload;
			},
		};
		const tenant = createContractSharing(adapter, new Clock(), undefined, tokens).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		const issued = await tenant.execute(command);
		expect(issued.ok && issued.invitation).toBeTruthy();
		if (!issued.ok || !issued.invitation) throw new Error("Invitation was not created");
		await expect(
			adapter.readInvitation({
				tenantId: tenantA,
				resourceId: "original",
				invitationId: issued.invitation.id,
			}),
		).resolves.toMatchObject({
			recipient: original.recipient,
			role: original.role,
			expiresAt: original.expiresAt,
		});
		expect(mutationAudit(adapter)).toMatchObject([
			{ resourceId: "original", idempotencyKey: "original-invitation" },
		]);
		await expect(tenant.execute(original)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
	});

	for (const fence of ["facts", "eligibility"] as const) {
		for (const interruption of [
			"revision",
			"replay",
			"resource-version",
			"deletion",
			"replacement",
		] as const) {
			test(`rechecks memory mutation state after an asynchronous ${fence} check: ${interruption}`, async () => {
				let release!: () => void;
				let entered!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const started = new Promise<void>((resolve) => {
					entered = resolve;
				});
				let firstCheck = true;
				const delayedCheck = async () => {
					if (firstCheck) {
						firstCheck = false;
						entered();
						await gate;
					}
					return true;
				};
				const adapter = createMemorySharingAdapter(
					fence === "eligibility"
						? { fenceEligibleSubjects: delayedCheck }
						: { revalidateAuthorizationFacts: delayedCheck },
				);
				const resource = trustedResource({ type: "project", id: "race" });
				const seed = { tenantId: tenantA, resourceId: "race", resource, owner };
				adapter.seed(seed);
				const input: ApplyMutationRequest = {
					tenantId: tenantA,
					resourceId: "race",
					expectedResourceVersion: "1",
					expectedSharingRevision: "1",
					actor: owner,
					requiredEligibleSubjects: [owner, invitee],
					requiredAuthorizationFacts:
						fence === "facts"
							? [
									{
										type: "test.member",
										tenantId: tenantA,
										subject: owner,
										values: { role: "owner" },
									},
								]
							: [],
					mutation: { kind: "grantRole", subject: invitee, role: "viewer" },
					audit: {
						id: "stale",
						tenantId: tenantA,
						resourceType: "project",
						resourceId: "race",
						actor: owner,
						action: "member.granted",
						occurredAt: new Date(0),
						idempotencyKey: "stale",
					},
					idempotencyKey: "stale",
					idempotencyFingerprint: "stale",
				};
				const pending = adapter.applyMutation(input);
				await started;
				try {
					if (interruption === "revision" || interruption === "replay") {
						const winner =
							interruption === "replay"
								? { ...input, requiredAuthorizationFacts: [] }
								: {
										...input,
										requiredAuthorizationFacts: [],
										mutation: { kind: "grantRole" as const, subject: viewer, role: "viewer" },
										idempotencyKey: "winner",
										idempotencyFingerprint: "winner",
										audit: { ...input.audit, id: "winner", idempotencyKey: "winner" },
									};
						await expect(adapter.applyMutation(winner)).resolves.toMatchObject({
							status: "applied",
							sharingRevision: "2",
						});
					} else if (interruption === "resource-version") {
						adapter.advanceResourceVersion({ tenantId: tenantA, resourceId: "race", resource });
					} else {
						await adapter.resourceDeleted({
							tenantId: tenantA,
							resourceId: "race",
							actor: owner,
							idempotencyKey: "delete",
							occurredAt: new Date(0),
						});
						if (interruption === "replacement") adapter.seed(seed);
					}
				} finally {
					release();
				}
				await expect(pending).resolves.toMatchObject({
					status:
						interruption === "replay"
							? "already_applied"
							: interruption === "deletion"
								? "not_found"
								: "conflict",
				});
				const state = await adapter.readAccess({
					tenantId: tenantA,
					resourceId: "race",
					requiredEligibleSubjects: [],
				});
				expect(state?.memberships.some((member) => member.subject.id === invitee.id) ?? false).toBe(
					interruption === "replay",
				);
				expect(mutationAudit(adapter).filter((event) => event.id === "stale")).toHaveLength(
					interruption === "replay" ? 1 : 0,
				);
			});
		}
	}

	test("checks explicitly supplied identity facts even without workspace assignments", async () => {
		let revalidated = false;
		const fact = {
			type: "test.user",
			tenantId: tenantA,
			subject: owner,
			values: { verified: "true" },
		};
		const adapter = createMemorySharingAdapter({
			revalidateAuthorizationFacts: ({ facts }) => {
				revalidated = true;
				expect(facts).toEqual([fact]);
				return false;
			},
		});
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_1",
			resource: trustedResource({ type: "project", id: "project_1" }),
			owner,
		});
		class FactIdentity extends Identity {
			override async resolvePrincipal(
				input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0],
			) {
				return { ...(await super.resolvePrincipal(input)), authorizationFacts: [fact] };
			}
		}
		const tenant = createContractSharing(adapter, new Clock(), new FactIdentity()).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		await expect(
			tenant.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_1" },
				subject: invitee,
				role: "viewer",
				idempotencyKey: "extra-fact",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect(revalidated).toBe(true);
		expect(mutationAudit(adapter)).toHaveLength(0);
	});

	test("rejects accessor commands without invoking getters or external callbacks", async () => {
		let callbacks = 0;
		const adapter = createMemorySharingAdapter();
		const tokens: InvitationTokenProtector = {
			issue() {
				callbacks++;
				return { secret: "secret", digest: "digest" };
			},
			digest() {
				callbacks++;
				return "digest";
			},
		};
		const tenant = createContractSharing(adapter, new Clock(), undefined, tokens).forTenant({
			tenantId: tenantA,
			actor: owner,
		});
		const base = {
			kind: "grantRole" as const,
			resource: { type: "project", id: "project_1" },
			subject: invitee,
			role: "viewer",
			idempotencyKey: "accessor",
		};
		for (const key of ["resource", "subject", "role", "idempotencyKey"]) {
			const command = Object.defineProperty({ ...base }, key, {
				enumerable: true,
				get() {
					callbacks++;
					throw new Error("must not be invoked");
				},
			});
			await expect(tenant.execute(command)).resolves.toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
		expect(callbacks).toBe(0);
	});

	test("rejects malformed recipients before token or adapter effects", async () => {
		const memoryAdapter = createMemorySharingAdapter();
		const clock = new Clock();
		let tokenIssues = 0;
		let tokenDigests = 0;
		const invitationTokens: InvitationTokenProtector = {
			issue() {
				tokenIssues += 1;
				return { secret: "secret", digest: "invitation-digest" };
			},
			digest() {
				tokenDigests += 1;
				return "command-fingerprint";
			},
		};
		let mutations = 0;
		const adapter = {
			...memoryAdapter,
			async applyMutation(input: Parameters<typeof memoryAdapter.applyMutation>[0]) {
				mutations += 1;
				return memoryAdapter.applyMutation(input);
			},
		};
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_1",
			resource: trustedResource({ type: "project", id: "project_1" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const sharing = createContractSharing(adapter, clock, undefined, invitationTokens);
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		for (const recipient of [
			null,
			{ type: "email", email: "" },
			{ type: "email", email: "a".repeat(321) },
			{ type: "subject", subject: { type: "", id: "invitee" } },
			{ type: "subject", subject: { type: "user", id: "" } },
			{ type: "unknown" },
		] as const) {
			await expect(
				ownerTenant.execute({
					kind: "issueInvitation",
					resource: { type: "project", id: "project_1" },
					recipient: recipient as never,
					role: "viewer",
					expiresAt: new Date("2025-01-02T00:00:00.000Z"),
					idempotencyKey: "recipient-invalid",
				}),
			).resolves.toEqual({ ok: false, code: "INVITATION_RECIPIENT_INVALID" });
		}
		expect({ tokenDigests, tokenIssues, mutations }).toEqual({
			tokenDigests: 0,
			tokenIssues: 0,
			mutations: 0,
		});
	});

	test("rejects a dotted invitation ID before persisting the invitation", async () => {
		const memoryAdapter = createMemorySharingAdapter();
		let mutations = 0;
		const adapter = {
			...memoryAdapter,
			async applyMutation(input: Parameters<typeof memoryAdapter.applyMutation>[0]) {
				mutations += 1;
				return memoryAdapter.applyMutation(input);
			},
		};
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_dotted_id",
			resource: trustedResource({ type: "project", id: "project_dotted_id" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const sharing = createContractSharing(adapter, new Clock(), undefined, undefined, {
			next: () => "bad.id",
		});
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "issueInvitation",
				resource: { type: "project", id: "project_dotted_id" },
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date("2025-01-02T00:00:00.000Z"),
				idempotencyKey: "dotted-invitation-id",
			}),
		).rejects.toThrow("Invitation IDs must be a non-empty token-safe ID without '.'");
		expect(mutations).toBe(0);
		await expect(
			memoryAdapter.readInvitation({
				tenantId: tenantA,
				resourceId: "project_dotted_id",
				invitationId: "bad.id",
			}),
		).resolves.toBeUndefined();
	});

	test("rejects an invitation ID longer than 128 characters before persisting", async () => {
		const memoryAdapter = createMemorySharingAdapter();
		let mutations = 0;
		const adapter = {
			...memoryAdapter,
			async applyMutation(input: Parameters<typeof memoryAdapter.applyMutation>[0]) {
				mutations += 1;
				return memoryAdapter.applyMutation(input);
			},
		};
		const invitationId = "a".repeat(129);
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_long_id",
			resource: trustedResource({ type: "project", id: "project_long_id" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const sharing = createContractSharing(adapter, new Clock(), undefined, undefined, {
			next: () => invitationId,
		});
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "issueInvitation",
				resource: { type: "project", id: "project_long_id" },
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date("2025-01-02T00:00:00.000Z"),
				idempotencyKey: "long-invitation-id",
			}),
		).rejects.toThrow("Invitation IDs must be a non-empty token-safe ID without '.'");
		expect(mutations).toBe(0);
		await expect(
			memoryAdapter.readInvitation({
				tenantId: tenantA,
				resourceId: "project_long_id",
				invitationId,
			}),
		).resolves.toBeUndefined();
	});

	test("snapshots invitation recipients before callbacks can mutate caller input", async () => {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_1",
			resource: trustedResource({ type: "project", id: "project_1" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const recipient = { type: "email" as const, email: "before@example.test" };
		const invitationTokens: InvitationTokenProtector = {
			issue() {
				return { secret: "secret", digest: "invitation-digest" };
			},
			digest() {
				recipient.email = "after@example.test";
				return "command-fingerprint";
			},
		};
		const sharing = createContractSharing(adapter, new Clock(), undefined, invitationTokens);
		const issued = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "project_1" },
			recipient,
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "mutated-recipient",
		});
		expect(issued.ok && issued.invitation).toBeTruthy();
		if (!issued.ok || !issued.invitation) return;
		await expect(
			adapter.readInvitation({
				tenantId: tenantA,
				resourceId: "project_1",
				invitationId: issued.invitation.id,
			}),
		).resolves.toMatchObject({ recipient: { type: "email", email: "before@example.test" } });
	});

	test("rechecks email recipient state at the commit fence after preflight", async () => {
		let emailStillVerified = true;
		class StateChangingIdentity extends Identity {
			override async matchesInvitationRecipient(
				input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
			): Promise<boolean> {
				const matches = await super.matchesInvitationRecipient(input);
				if (input.recipient.type === "email") emailStillVerified = false;
				return matches;
			}
		}
		const adapter = createMemorySharingAdapter({
			fenceInvitationRecipient: ({ recipient, subject }) =>
				emailStillVerified &&
				recipient.type === "email" &&
				recipient.email === "invitee@example.test" &&
				subject.type === invitee.type &&
				subject.id === invitee.id,
		});
		const clock = new Clock();
		const sharing = createContractSharing(adapter, clock, new StateChangingIdentity());
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_fenced_email",
			resource: trustedResource({ type: "project", id: "project_fenced_email" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		const issued = await ownerTenant.execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "project_fenced_email" },
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-fenced-email",
		});
		expect(issued.ok && issued.invitation).toBeTruthy();
		if (!issued.ok || !issued.invitation) return;
		const accepted = await sharing.forTenant({ tenantId: tenantA, actor: invitee }).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "project_fenced_email" },
			token: issued.invitation.token,
			idempotencyKey: "accept-fenced-email",
		});
		expect(accepted).toMatchObject({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		expect(
			await sharing
				.forTenant({ tenantId: tenantA, actor: invitee })
				.authorize({ resource: { type: "project", id: "project_fenced_email" }, action: "read" }),
		).toMatchObject({ allowed: false });
	});

	test("accepts default subject invitations only for their immutable recipient", async () => {
		const clock = new Clock();
		const adapter = createMemorySharingAdapter({ clock });
		const sharing = createContractSharing(adapter, clock);
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_subject_default",
			resource: trustedResource({ type: "project", id: "project_subject_default" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const resource = { type: "project", id: "project_subject_default" } as const;
		const issued = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-default-subject",
		});
		expect(issued.ok && issued.invitation).toBeTruthy();
		if (!issued.ok || !issued.invitation) return;
		expect(
			await sharing.forTenant({ tenantId: tenantA, actor: viewer }).execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				idempotencyKey: "wrong-default-subject",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		expect(
			await sharing.forTenant({ tenantId: tenantA, actor: invitee }).execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				idempotencyKey: "accept-default-subject",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("reveals invitation state only to callers holding the invitation secret", async () => {
		const clock = new Clock();
		const adapter = createMemorySharingAdapter({ clock });
		const sharing = createContractSharing(adapter, clock);
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_secret_first",
			resource: trustedResource({ type: "project", id: "project_secret_first" }, [], {
				visibility: "private",
			}),
			owner,
		});
		const resource = { type: "project", id: "project_secret_first" } as const;
		const issued = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-01T00:00:01.000Z"),
			idempotencyKey: "issue-secret-first",
		});
		expect(issued.ok && issued.invitation).toBeTruthy();
		if (!issued.ok || !issued.invitation) return;
		const forged = `${issued.invitation.id}.${"x".repeat(43)}`;
		const accept = (actor: ResourceRef, token: string, idempotencyKey: string) =>
			sharing
				.forTenant({ tenantId: tenantA, actor })
				.execute({ kind: "acceptInvitation", resource, token, idempotencyKey });

		const recipient = sharing.forTenant({ tenantId: tenantA, actor: invitee });
		const wrongRecipient = sharing.forTenant({ tenantId: tenantA, actor: viewer });
		for (const target of [resource, { ...resource, id: "missing" }]) {
			expect(
				await recipient.execute({
					kind: "acceptInvitation",
					resource: target,
					token: forged,
					expectedSharingRevision: "stale",
					idempotencyKey: "wrong",
				}),
			).toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });
		}
		// Even with a matching secret, callers who cannot accept (wrong recipient, creator) must get
		// their normal refusal rather than `SHARING_REVISION_CHANGED`.
		expect(
			await wrongRecipient.execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				expectedSharingRevision: "stale",
				idempotencyKey: "wrong-recipient-stale",
			}),
		).toEqual({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		expect(
			await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				expectedSharingRevision: "stale",
				idempotencyKey: "creator-stale",
			}),
		).toEqual({ ok: false, code: "SELF_PROMOTION" });
		// A revoked invitation with a stale revision also returns `INVITATION_UNAVAILABLE`.
		const revokedIssue = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(clock.now().getTime() + 60_000),
			idempotencyKey: "issue-for-revoke-stale",
		});
		if (!revokedIssue.ok || !revokedIssue.invitation) throw new Error("expected invitation");
		await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "revokeInvitation",
			resource,
			invitationId: revokedIssue.invitation.id,
			idempotencyKey: "revoke-for-stale",
		});
		expect(
			await recipient.execute({
				kind: "acceptInvitation",
				resource,
				token: revokedIssue.invitation.token,
				expectedSharingRevision: "stale",
				idempotencyKey: "revoked-stale",
			}),
		).toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });
		// Only a recipient currently eligible to accept learns `SHARING_REVISION_CHANGED`.
		expect(
			await recipient.execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				expectedSharingRevision: "stale",
				idempotencyKey: "wrong",
			}),
		).toEqual({ ok: false, code: "SHARING_REVISION_CHANGED" });

		// The invitation's creator learns nothing from its ID alone.
		expect(await accept(owner, forged, "owner-forged")).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(await accept(owner, issued.invitation.token, "owner-genuine")).toMatchObject({
			ok: false,
			code: "SELF_PROMOTION",
		});

		clock.set(new Date("2025-01-01T00:00:02.000Z"));
		expect(await accept(invitee, forged, "invitee-forged")).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(await accept(invitee, issued.invitation.token, "invitee-genuine")).toMatchObject({
			ok: false,
			code: "INVITATION_EXPIRED",
		});
		expect(
			await recipient.execute({
				kind: "acceptInvitation",
				resource,
				token: issued.invitation.token,
				expectedSharingRevision: "stale",
				idempotencyKey: "invitee-expired-stale",
			}),
		).toEqual({ ok: false, code: "INVITATION_EXPIRED" });
	});

	test("records concrete resource types for delete and move lifecycle audits", async () => {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_audit",
			resource: trustedResource({ type: "project", id: "project_audit" }, [], {
				visibility: "private",
			}),
			owner,
		});
		await expect(
			adapter.resourceMoved({
				fromTenantId: tenantA,
				toTenantId: tenantA,
				resourceId: "project_audit",
				actor: owner,
				idempotencyKey: "move-audit",
				occurredAt: new Date("2025-01-01T00:00:00.000Z"),
			}),
		).resolves.toBe("unsupported");
		await adapter.resourceDeleted({
			tenantId: tenantA,
			resourceId: "project_audit",
			actor: owner,
			idempotencyKey: "delete-audit",
			occurredAt: new Date("2025-01-01T00:00:01.000Z"),
		});
		expect(
			mutationAudit(adapter).map(({ action, resourceType }) => ({ action, resourceType })),
		).toEqual([{ action: "resource.deleted", resourceType: "project" }]);
	});

	test("projects only the requesting principal's memberships", async () => {
		for (const membershipCount of [255, 256]) {
			const adapter = createMemorySharingAdapter();
			const sharing = createContractSharing(adapter, new Clock());
			const id = `project_members_${membershipCount}`;
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
				owner,
				memberships: Array.from({ length: membershipCount }, (_, index) =>
					index === 0
						? { subject: editor, role: "editor" }
						: {
								subject: { type: "user", id: `unrelated_${membershipCount}_${index}` },
								role: "viewer",
							},
				),
			});

			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: owner }).authorize({
					resource: { type: "project", id },
					action: "read",
				}),
			).resolves.toMatchObject({ allowed: true, code: "ALLOWED" });
			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: editor }).authorize({
					resource: { type: "project", id },
					action: "read",
				}),
			).resolves.toMatchObject({ allowed: true, code: "ALLOWED" });
		}
	});

	test("fails closed for a malformed or unreadable requesting subject", async () => {
		const adapter = createMemorySharingAdapter();
		const resourceId = "project_projection_guard";
		adapter.seed({
			tenantId: tenantA,
			resourceId,
			resource: trustedResource({ type: "project", id: resourceId }, [], { visibility: "private" }),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		const unreadable = {
			type: viewer.type,
			get id(): string {
				throw new Error("requesting subject is unreadable");
			},
		};
		const unreadableList = Object.defineProperty([viewer], "0", {
			get: () => viewer,
		}) as readonly ResourceRef[];
		for (const requestingPrincipals of [
			[{ type: "", id: viewer.id }],
			[{ type: viewer.type, id: "v".repeat(MAX_OPAQUE_ID_LENGTH + 1) }],
			[unreadable],
			[viewer, unreadable],
			[],
			"viewer" as unknown as readonly ResourceRef[],
			Array.from({ length: MAX_GROUP_PRINCIPALS + 2 }, (_, index) => ({
				type: "team",
				id: `team_${index}`,
			})),
			unreadableList,
		] as readonly (readonly ResourceRef[])[]) {
			expect(captureRequestingPrincipals(requestingPrincipals)).toBeNull();
			await expect(
				adapter.readAccess({
					tenantId: tenantA,
					resourceId,
					requiredEligibleSubjects: [],
					requestingPrincipals,
				}),
			).resolves.toBeUndefined();
			await expect(
				adapter.readAccessBatch({
					tenantId: tenantA,
					resourceIds: [resourceId],
					requiredEligibleSubjects: [],
					requestingPrincipals,
				}),
			).resolves.toEqual([]);
		}
		const captured = captureRequestingPrincipals([viewer, { type: "team", id: "t" }, viewer]);
		expect(captured).toEqual([
			{ type: viewer.type, id: viewer.id },
			{ type: "team", id: "t" },
		]);
		expect(Object.isFrozen(captured)).toBe(true);
		expect(Object.isFrozen(captured?.[0])).toBe(true);
		expect(captureRequestingPrincipals(undefined)).toBeUndefined();
	});

	test("forwards the principal membership projection for authorize and accessible-resource reads", async () => {
		const storage = createMemorySharingAdapter();
		const scalarRequestingSubjects: Array<readonly ResourceRef[] | undefined> = [];
		const batchRequestingSubjects: Array<readonly ResourceRef[] | undefined> = [];
		const adapter: SharingAdapter = withPageReads(
			{
				...storage,
				async readAccess(input) {
					scalarRequestingSubjects.push(input.requestingPrincipals);
					return storage.readAccess(input);
				},
			},
			{
				async readAccessBatch(input, read) {
					batchRequestingSubjects.push(input.requestingPrincipals);
					return read(input);
				},
			},
		);
		const sharing = createContractSharing(adapter, new Clock());
		const resource = { type: "project", id: "project_forward_projection" } as const;
		storage.seed({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource, [], { visibility: "private" }),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});

		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: viewer }).authorize({
				resource,
				action: "read",
			}),
		).resolves.toMatchObject({ allowed: true });
		await expect(
			sharing
				.forTenant({ tenantId: tenantA, actor: viewer })
				.listAccessible({ type: resource.type, action: "read", limit: 1 }),
		).resolves.toMatchObject({ resources: [{ resource }] });
		expect(scalarRequestingSubjects).toEqual([[viewer]]);
		expect(batchRequestingSubjects).toEqual([[viewer]]);
	});

	test("enforces the combined principal and projected-sharing assignment boundary", async () => {
		const unrelatedMemberships = Array.from({ length: 256 }, (_, index) => ({
			subject: { type: "user", id: `unrelated_member_${index}` },
			role: "viewer",
		}));
		for (const principalAssignmentCount of [255, 256]) {
			const adapter = createMemorySharingAdapter();
			const id = `project_principal_assignments_${principalAssignmentCount}`;
			const principalAssignments = Object.freeze(
				Array.from({ length: principalAssignmentCount }, (_, index) =>
					Object.freeze({
						subject: Object.freeze({ type: owner.type, id: owner.id }),
						role: "project_viewer",
						scope: Object.freeze({
							resource: Object.freeze({ type: "project", id: `other_project_${index}` }),
							appliesTo: "self" as const,
						}),
					}),
				),
			);
			const sharing = createContractSharing(
				adapter,
				new Clock(),
				new Identity(principalAssignments),
			);
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
				owner,
				memberships: unrelatedMemberships,
			});

			const decision = await sharing.forTenant({ tenantId: tenantA, actor: owner }).authorize({
				resource: { type: "project", id },
				action: "read",
			});
			if (principalAssignmentCount === 255) {
				expect(decision).toMatchObject({ allowed: true, code: "ALLOWED" });
			} else {
				expect(decision).toMatchObject({
					allowed: false,
					code: "FORBIDDEN",
					decision: { code: "INVALID_ASSIGNMENT" },
				});
			}
		}
	});

	test("ignores unrelated corrupt memberships and fails closed for a relevant one", async () => {
		const adapter = createMemorySharingAdapter();
		const sharing = createContractSharing(adapter, new Clock());
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_corrupt_membership",
			resource: trustedResource({ type: "project", id: "project_corrupt_membership" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [
				{ subject: editor, role: "corrupt" },
				{ subject: viewer, role: "viewer" },
			],
		});

		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).authorize({
				resource: { type: "project", id: "project_corrupt_membership" },
				action: "read",
			}),
		).resolves.toMatchObject({ allowed: true, code: "ALLOWED" });
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: viewer }).authorize({
				resource: { type: "project", id: "project_corrupt_membership" },
				action: "read",
			}),
		).resolves.toMatchObject({ allowed: true, code: "ALLOWED" });
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: editor }).authorize({
				resource: { type: "project", id: "project_corrupt_membership" },
				action: "read",
			}),
		).resolves.toMatchObject({ allowed: false, code: "FORBIDDEN" });
	});

	test("batches candidate snapshots and expands tenant candidates only for grant-capable workspace roles", async () => {
		const policy = definePolicy({
			resources: {
				organization: { actions: ["read"] },
				workspace: { parent: "organization", actions: ["read"] },
				project: { parent: "workspace", actions: ["read"] },
			},
			roles: {
				project_owner: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
				project_viewer: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
				workspace_reader: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "workspace:read" }],
				},
				workspace_project_reader: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
				organization_project_reader: {
					scope: "organization",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		});

		const listForWorkspaceRole = async (
			role:
				| "workspace_reader"
				| "workspace_project_reader"
				| "organization_project_reader"
				| "project_viewer",
			scope: {
				readonly type: "organization" | "workspace" | "project";
				readonly id: string;
				readonly appliesTo: "self" | "descendants";
			} = {
				type: "workspace",
				id: tenantA,
				appliesTo: "descendants",
			},
			additionalScopes: readonly {
				readonly type: "organization" | "workspace" | "project";
				readonly id: string;
				readonly appliesTo: "self" | "descendants";
			}[] = [],
			reverseHintCandidates = false,
		) => {
			const base = createMemorySharingAdapter();
			const listCandidateFlags: boolean[] = [];
			const candidateHintSizes: number[] = [];
			const batchResourceIds: string[][] = [];
			let scalarReadCount = 0;
			const adapter: SharingAdapter = withPageReads(
				{
					...base,
					async readAccess(input) {
						scalarReadCount += 1;
						return base.readAccess(input);
					},
				},
				{
					async listCandidates(input, read) {
						listCandidateFlags.push(input.includeAllTenantResources);
						candidateHintSizes.push(input.resourceIds.length);
						const page = await read(input);
						return reverseHintCandidates && input.resourceIds.length > 0
							? Object.freeze({
									...page,
									candidates: Object.freeze([...page.candidates].reverse()),
								})
							: page;
					},
					async readAccessBatch(input, read) {
						batchResourceIds.push([...input.resourceIds]);
						return read(input);
					},
				},
			);
			for (const id of ["project_a", "project_b", "project_c"]) {
				base.seed({
					tenantId: tenantA,
					resourceId: id,
					resource: trustedResource(
						{ type: "project", id },
						[
							{ type: "workspace", id: tenantA },
							{ type: "organization", id: "organization_a" },
						],
						{ visibility: "private" },
					),
					owner,
				});
			}
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles: { viewer: "project_viewer" },
							ownershipRole: "project_owner",
							actions: { read: "project:read" },
							management: {
								members: "project:read",
								invitations: "project:read",
								ownership: "project:read",
							},
							adapter,
						},
					},
				}),
				identity: staticPageIdentity({
					async resolvePrincipal(input) {
						const subject = knownSubjects.find(
							(candidate) =>
								candidate.type === input.subject.type && candidate.id === input.subject.id,
						);
						const assignments =
							subject === viewer
								? [scope, ...additionalScopes].map((assignmentScope) => ({
										subject: { type: viewer.type, id: viewer.id },
										role,
										scope: {
											resource: { type: assignmentScope.type, id: assignmentScope.id },
											appliesTo: assignmentScope.appliesTo,
										},
									}))
								: [];
						return Object.freeze({
							eligible: input.tenantId === tenantA && subject !== undefined,
							subject: (subject ?? input.subject) as Subject,
							tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
							assignments: Object.freeze(assignments),
						});
					},
					async matchesInvitationRecipient() {
						return false;
					},
				}),
				invitationTokens: createHmacInvitationTokens(
					"rbk1_109PjYLK_M570mSgbZABSMCyepnbEGJDtPuSjiSUKOMP25k5-",
				),
			});
			const page = await sharing
				.forTenant({ tenantId: tenantA, actor: viewer })
				.listAccessible({ type: "project", action: "read", limit: 10 });
			return {
				sharing,
				page,
				listCandidateFlags,
				candidateHintSizes,
				batchResourceIds,
				scalarReadCount,
			};
		};

		const irrelevant = await listForWorkspaceRole("workspace_reader");
		expect(irrelevant.page.resources).toEqual([]);
		expect(irrelevant.listCandidateFlags).toEqual([false]);
		expect(irrelevant.batchResourceIds).toEqual([]);

		const grantCapable = await listForWorkspaceRole("workspace_project_reader");
		expect(grantCapable.listCandidateFlags).toEqual([true]);
		expect(grantCapable.page.resources.map(({ resource }) => resource.id)).toEqual([
			"project_a",
			"project_b",
			"project_c",
		]);
		expect(grantCapable.listCandidateFlags).toEqual([true]);
		expect(grantCapable.batchResourceIds).toEqual([["project_a", "project_b", "project_c"]]);
		expect(grantCapable.scalarReadCount).toBe(0);

		const workspaceSelf = await listForWorkspaceRole("workspace_project_reader", {
			type: "workspace",
			id: tenantA,
			appliesTo: "self",
		});
		expect(workspaceSelf.page.resources).toEqual([]);
		expect(workspaceSelf.listCandidateFlags).toEqual([false]);
		expect(workspaceSelf.batchResourceIds).toEqual([]);

		const otherWorkspace = await listForWorkspaceRole("workspace_project_reader", {
			type: "workspace",
			id: "workspace_b",
			appliesTo: "descendants",
		});
		expect(otherWorkspace.page.resources).toEqual([]);
		expect(otherWorkspace.listCandidateFlags).toEqual([false]);
		expect(otherWorkspace.batchResourceIds).toEqual([]);

		const resourceScoped = await listForWorkspaceRole("project_viewer", {
			type: "project",
			id: "project_b",
			appliesTo: "self",
		});
		expect(resourceScoped.page.resources.map(({ resource }) => resource.id)).toEqual(["project_b"]);
		expect(resourceScoped.listCandidateFlags).toEqual([false]);
		expect(resourceScoped.batchResourceIds).toEqual([["project_b"]]);

		const organizationScoped = await listForWorkspaceRole("organization_project_reader", {
			type: "organization",
			id: "organization_a",
			appliesTo: "descendants",
		});
		expect(organizationScoped.listCandidateFlags).toEqual([true]);
		expect(organizationScoped.page.resources.map(({ resource }) => resource.id)).toEqual([
			"project_a",
			"project_b",
			"project_c",
		]);
		expect(
			(
				await organizationScoped.sharing
					.forTenant({ tenantId: tenantA, actor: viewer })
					.authorize({ resource: { type: "project", id: "project_a" }, action: "read" })
			).allowed,
		).toBe(true);

		const manyResourceScoped = await listForWorkspaceRole(
			"project_viewer",
			{ type: "project", id: "project_c", appliesTo: "self" },
			Array.from({ length: MAX_ACCESS_BATCH_SIZE }, (_, index) => ({
				type: "project" as const,
				id: `project_a_extra_${index}`,
				appliesTo: "self" as const,
			})),
		);
		expect(manyResourceScoped.listCandidateFlags).toEqual([false]);
		expect(manyResourceScoped.candidateHintSizes).toEqual([MAX_ACCESS_BATCH_SIZE + 1]);
		expect(manyResourceScoped.page.resources.map(({ resource }) => resource.id)).toEqual([
			"project_c",
		]);
		expect(manyResourceScoped.batchResourceIds).toEqual([["project_c"]]);

		const reverseOrderedHints = await listForWorkspaceRole(
			"project_viewer",
			{ type: "project", id: "project_a", appliesTo: "self" },
			[{ type: "project", id: "project_c", appliesTo: "self" }],
			true,
		);
		expect(reverseOrderedHints.page.resources.map(({ resource }) => resource.id)).toEqual([
			"project_c",
			"project_a",
		]);
		expect(reverseOrderedHints.candidateHintSizes).toEqual([2]);
	});

	test("rejects listing when assignments exceed the complete candidate-hint bound", async () => {
		const base = createMemorySharingAdapter();
		const adapter: SharingAdapter = {
			...base,
			async listCandidates() {
				throw new Error("listCandidates must not run for an oversized assignment collection");
			},
		};
		const sharing = createSharing({
			definition: defineSharing({
				policy: definePolicy({
					resources: { project: { actions: ["read"] } },
					roles: {
						project_owner: {
							scope: "project",
							rules: [{ effect: "allow", permission: "project:read" }],
						},
						project_viewer: {
							scope: "project",
							rules: [{ effect: "allow", permission: "project:read" }],
						},
					},
				}),
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:read",
							invitations: "project:read",
							ownership: "project:read",
						},
						adapter,
					},
				},
			}),
			identity: staticPageIdentity({
				async resolvePrincipal(input) {
					return {
						eligible: true,
						subject: viewer,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: Array.from({ length: MAX_CANDIDATE_HINT_SIZE + 1 }, () => ({
							subject: { type: viewer.type, id: viewer.id },
							role: "project_viewer",
							scope: {
								resource: { type: "project", id: "project_a" },
								appliesTo: "self" as const,
							},
						})),
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			}),
			invitationTokens: createHmacInvitationTokens(
				"rbk1_JaxVpJzoI_yORDFoBqnTCfF_BGcnmTGexHc7p1RK7zoNLxHg8",
			),
		});
		const listing = sharing
			.forTenant({ tenantId: tenantA, actor: viewer })
			.listAccessible({ type: "project", action: "read", limit: 1 });
		await expect(listing).rejects.toBeInstanceOf(AccessibleListingError);
		await expect(listing).rejects.toBeInstanceOf(RangeError);
		await expect(listing).rejects.toMatchObject({
			name: "AccessibleListingError",
			code: "TOO_MANY_ASSIGNMENTS",
		});
	});

	test("treats transferring ownership to the current owner as already applied", async () => {
		const adapter = createMemorySharingAdapter();
		const sharing = createContractSharing(adapter, new Clock());
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_same_owner",
			resource: trustedResource({ type: "project", id: "project_same_owner" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		const before = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_same_owner",
			requiredEligibleSubjects: [owner],
		});
		expect(before).toBeDefined();
		if (!before) return;
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "transferOwnership",
				resource: { type: "project", id: "project_same_owner" },
				to: owner,
				formerOwnerRole: "viewer",
				idempotencyKey: "self-transfer",
			}),
		).resolves.toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			sharingRevision: before.sharingRevision,
		});
		const after = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_same_owner",
			requiredEligibleSubjects: [owner],
		});
		expect(after?.ownership).toEqual(before.ownership);
		expect(after?.memberships).toEqual(before.memberships);
		expect(after?.sharingRevision).toBe(before.sharingRevision);
		expect(mutationAudit(adapter)).toEqual([]);
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_same_owner" },
				subject: editor,
				role: "editor",
				idempotencyKey: "self-transfer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(mutationAudit(adapter)).toEqual([]);

		await expect(
			adapter.applyMutation({
				tenantId: tenantA,
				resourceId: "project_same_owner",
				expectedResourceVersion: before.resourceVersion,
				expectedSharingRevision: before.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner],
				mutation: { kind: "transferOwnership", to: owner },
				audit: {
					id: "direct-self-transfer",
					tenantId: tenantA,
					resourceType: "project",
					resourceId: "project_same_owner",
					actor: owner,
					action: "ownership.transferred",
					occurredAt: new Date("2025-01-01T00:00:00.000Z"),
					idempotencyKey: "direct-self-transfer",
				},
				idempotencyKey: "direct-self-transfer",
				idempotencyFingerprint: "direct-self-transfer",
			}),
		).resolves.toEqual({
			status: "already_applied",
			sharingRevision: before.sharingRevision,
		});
		expect(mutationAudit(adapter)).toEqual([]);
	});

	test("replays a committed ownership transfer for the former owner", async () => {
		const adapter = createMemorySharingAdapter();
		const sharing = createContractSharing(adapter, new Clock());
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_transfer_replay",
			resource: trustedResource({ type: "project", id: "project_transfer_replay" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [
				{ subject: editor, role: "editor" },
				{ subject: viewer, role: "viewer" },
			],
		});
		const transfer = {
			kind: "transferOwnership" as const,
			resource: { type: "project" as const, id: "project_transfer_replay" },
			to: editor,
			formerOwnerRole: "viewer" as const,
			idempotencyKey: "owner-transfer-replay",
		};
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		await expect(ownerTenant.execute(transfer)).resolves.toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		const afterTransfer = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_transfer_replay",
			requiredEligibleSubjects: [editor],
		});
		expect(afterTransfer).toBeDefined();
		if (!afterTransfer) return;
		expect(afterTransfer.ownership.subject).toEqual({ type: editor.type, id: editor.id });

		await expect(ownerTenant.execute(transfer)).resolves.toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			sharingRevision: afterTransfer.sharingRevision,
		});
		const afterReplay = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_transfer_replay",
			requiredEligibleSubjects: [editor],
		});
		expect(afterReplay?.ownership).toEqual(afterTransfer.ownership);
		expect(afterReplay?.sharingRevision).toBe(afterTransfer.sharingRevision);
		expect(
			mutationAudit(adapter).filter((event) => event.action === "ownership.transferred"),
		).toHaveLength(1);

		const viewerFirst = {
			kind: "transferOwnership" as const,
			resource: { type: "project" as const, id: "project_transfer_replay" },
			to: viewer,
			idempotencyKey: "viewer-first-transfer",
		};
		const viewerTenant = sharing.forTenant({ tenantId: tenantA, actor: viewer });
		await expect(viewerTenant.execute(viewerFirst)).resolves.toMatchObject({
			ok: false,
			code: "FORBIDDEN",
		});
		await expect(viewerTenant.execute(viewerFirst)).resolves.toMatchObject({
			ok: false,
			code: "FORBIDDEN",
		});
		expect(
			mutationAudit(adapter).filter((event) => event.action === "ownership.transferred"),
		).toHaveLength(1);
		const afterRejected = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_transfer_replay",
			requiredEligibleSubjects: [editor],
		});
		expect(afterRejected?.sharingRevision).toBe(afterTransfer.sharingRevision);
		expect(afterRejected?.ownership).toEqual(afterTransfer.ownership);

		await expect(
			viewerTenant.execute({
				...transfer,
				to: viewer,
			}),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: editor }).execute({
				...transfer,
				to: viewer,
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(
			mutationAudit(adapter).filter((event) => event.action === "ownership.transferred"),
		).toHaveLength(1);
	});

	test("returns CONFLICT when a permissioned non-owner reuses a transfer key with a different target", async () => {
		const memoryAdapter = createMemorySharingAdapter();
		let mutations = 0;
		const adapter = {
			...memoryAdapter,
			async applyMutation(input: Parameters<typeof memoryAdapter.applyMutation>[0]) {
				mutations += 1;
				return memoryAdapter.applyMutation(input);
			},
		};
		const clock = new Clock();
		const policy = definePolicy({
			resources: {
				project: {
					actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
				},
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
				project_steward: {
					scope: "project",
					rules: [
						{ effect: "allow", permission: "project:read" },
						{ effect: "allow", permission: "project:transfer_ownership" },
					],
				},
				project_viewer: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { steward: "project_steward", viewer: "project_viewer" },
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
			}),
			identity: new Identity(),
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
			clock,
			ids: new Ids(),
		});
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_steward_conflict",
			resource: trustedResource({ type: "project", id: "project_steward_conflict" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [
				{ subject: editor, role: "steward" },
				{ subject: viewer, role: "viewer" },
			],
		});
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		await expect(
			ownerTenant.execute({
				kind: "transferOwnership",
				resource: { type: "project", id: "project_steward_conflict" },
				to: viewer,
				idempotencyKey: "steward-transfer-key",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(mutations).toBe(1);
		const afterTransfer = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_steward_conflict",
			requiredEligibleSubjects: [viewer],
		});
		expect(afterTransfer?.ownership.subject).toEqual({ type: viewer.type, id: viewer.id });

		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: editor }).execute({
				kind: "transferOwnership",
				resource: { type: "project", id: "project_steward_conflict" },
				to: editor,
				idempotencyKey: "steward-transfer-key",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(mutations).toBe(1);
		expect(
			mutationAudit(adapter).filter((event) => event.action === "ownership.transferred"),
		).toHaveLength(1);
		const afterConflict = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_steward_conflict",
			requiredEligibleSubjects: [viewer],
		});
		expect(afterConflict?.ownership).toEqual(afterTransfer?.ownership);
		expect(afterConflict?.sharingRevision).toBe(afterTransfer?.sharingRevision);
	});

	test("rejects duplicate grants without changing revision, audit, or idempotency state", async () => {
		const adapter = createMemorySharingAdapter();
		const clock = new Clock();
		const sharing = createContractSharing(adapter, clock);
		adapter.seed({
			tenantId: tenantA,
			resourceId: "project_duplicate",
			resource: trustedResource({ type: "project", id: "project_duplicate" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		const before = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_duplicate",
			requiredEligibleSubjects: [owner],
		});
		expect(before?.sharingRevision).toBe("1");
		await expect(
			ownerTenant.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_duplicate" },
				subject: viewer,
				role: "editor",
				idempotencyKey: "duplicate-member",
			}),
		).resolves.toMatchObject({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
		await expect(
			ownerTenant.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_duplicate" },
				subject: owner,
				role: "viewer",
				idempotencyKey: "grant-owner",
			}),
		).resolves.toMatchObject({ ok: false, code: "SELF_PROMOTION" });
		const unchanged = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "project_duplicate",
			requiredEligibleSubjects: [owner],
		});
		expect(unchanged?.sharingRevision).toBe(before?.sharingRevision);
		expect(unchanged?.memberships).toEqual(before?.memberships);
		expect(mutationAudit(adapter)).toEqual([]);
		await expect(
			ownerTenant.execute({
				kind: "revokeMember",
				resource: { type: "project", id: "project_duplicate" },
				subject: viewer,
				idempotencyKey: "remove-member",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		await expect(
			ownerTenant.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_duplicate" },
				subject: viewer,
				role: "editor",
				idempotencyKey: "duplicate-member",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(mutationAudit(adapter).map(({ action }) => action)).toEqual([
			"member.revoked",
			"member.granted",
		]);
	});

	test("changes an existing member's role and rejects a role change for a non-member", async () => {
		const adapter = createMemorySharingAdapter();
		const sharing = createContractSharing(adapter, new Clock());
		const resource = { type: "project", id: "project_change_role" } as const;
		adapter.seed({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource, [], { visibility: "private" }),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
		await expect(
			ownerTenant.execute({
				kind: "changeRole",
				resource,
				subject: viewer,
				role: "editor",
				idempotencyKey: "promote-member",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED", sharingRevision: "2" });
		await expect(
			ownerTenant.execute({
				kind: "changeRole",
				resource,
				subject: invitee,
				role: "editor",
				idempotencyKey: "promote-non-member",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		const after = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: resource.id,
			requiredEligibleSubjects: [owner],
		});
		expect(after?.sharingRevision).toBe("2");
		expect(after?.memberships.map(({ subject, role }) => [subject.id, role])).toEqual([
			[viewer.id, "editor"],
		]);
		expect(mutationAudit(adapter).map(({ action }) => action)).toEqual(["member.role_changed"]);
	});

	test("maps an adapter last-owner rejection to the public transfer-required result", async () => {
		const storage = createMemorySharingAdapter();
		const adapter: SharingAdapter = {
			...storage,
			async applyMutation() {
				return { status: "invalid", reason: "last_owner" };
			},
		};
		const clock = new Clock();
		const sharing = createContractSharing(adapter, clock);
		storage.seed({
			tenantId: tenantA,
			resourceId: "project_owner_mapping",
			resource: trustedResource({ type: "project", id: "project_owner_mapping" }, [], {
				visibility: "private",
			}),
			owner,
		});
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_owner_mapping" },
				subject: viewer,
				role: "viewer",
				idempotencyKey: "last-owner-mapping",
			}),
		).resolves.toMatchObject({ ok: false, code: "OWNER_TRANSFER_REQUIRED" });
	});

	test("bounds batch reads, refuses an invalid candidate ID and pages by sealed cursor", async () => {
		const base = createMemorySharingAdapter();
		await expect(
			base.readAccessBatch({
				tenantId: tenantA,
				resourceIds: Array.from(
					{ length: MAX_ACCESS_BATCH_SIZE },
					(_, index) => `project_${index}`,
				),
				requiredEligibleSubjects: [viewer],
			}),
		).resolves.toEqual([]);
		await expect(
			base.readAccessBatch({
				tenantId: tenantA,
				resourceIds: Array.from(
					{ length: MAX_ACCESS_BATCH_SIZE + 1 },
					(_, index) => `project_${index}`,
				),
				requiredEligibleSubjects: [viewer],
			}),
		).rejects.toThrow(RangeError);

		for (const id of ["project_a", "project_b"]) {
			base.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }, [], { visibility: "private" }),
				owner,
				memberships: [{ subject: viewer, role: "viewer" }],
			});
		}
		const batches: string[][] = [];
		const positions: Array<string | undefined> = [];
		let invalidFirst = true;
		const adapter: SharingAdapter = withPageReads(
			{
				...base,
			},
			{
				async listCandidates(input) {
					positions.push(input.cursor);
					if (!input.cursor) {
						return {
							candidates: [
								...(invalidFirst ? [{ resourceId: "", cursor: "invalid" }] : []),
								{ resourceId: "project_a", cursor: "project_a" },
							],
							nextCursor: "project_a",
							exhausted: false,
						};
					}
					return {
						candidates: [{ resourceId: "project_b", cursor: "project_b" }],
						exhausted: true,
					};
				},
				async readAccessBatch(input, read) {
					batches.push([...input.resourceIds]);
					return read(input);
				},
			},
		);
		const sharing = createContractSharing(adapter, new Clock());
		// Inside one snapshot an unaddressable candidate is corrupt evidence, never a skippable
		// position: the page is refused before anything is hydrated, on every attempt.
		await expect(
			sharing
				.forTenant({ tenantId: tenantA, actor: viewer })
				.listAccessible({ type: "project", action: "read", limit: 1 }),
		).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		expect(batches).toEqual([]);
		expect(positions).toEqual([undefined, undefined, undefined]);
		invalidFirst = false;
		positions.length = 0;
		const first = await sharing
			.forTenant({ tenantId: tenantA, actor: viewer })
			.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(first.resources.map(({ resource }) => resource.id)).toEqual(["project_a"]);
		const cursor = first.nextCursor;
		if (cursor === undefined) throw new Error("Expected another page");
		expect(cursor).not.toContain("project_a");
		const second = await sharing
			.forTenant({ tenantId: tenantA, actor: viewer })
			.listAccessible({ type: "project", action: "read", limit: 1, cursor });
		expect(second.resources.map(({ resource }) => resource.id)).toEqual(["project_b"]);
		expect(second.exhausted).toBe(true);
		expect(batches).toEqual([["project_a"], ["project_b"]]);
		// The adapter receives its own raw position back, opened from the sealed cursor.
		expect(positions).toEqual([undefined, "project_a"]);
	});

	test("continues after a bounded empty candidate scan to find a later allowed resource", async () => {
		const base = createMemorySharingAdapter();
		base.seed({
			tenantId: tenantA,
			resourceId: "project_allowed",
			resource: trustedResource({ type: "project", id: "project_allowed" }, [], {
				visibility: "private",
			}),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		// The candidates the adapter offers exist in the snapshot, owned by someone else: every one
		// is hydrated and denied. A strict page refuses a candidate the snapshot does not hold.
		for (let position = 0; position < 2_000; position += 1)
			base.seed({
				tenantId: tenantA,
				resourceId: `denied_resource_${position}`,
				resource: trustedResource({ type: "project", id: `denied_resource_${position}` }, [], {
					visibility: "private",
				}),
				owner,
			});
		const positions: Array<string | undefined> = [];
		const adapter: SharingAdapter = withPageReads(
			{
				...base,
			},
			{
				async listCandidates(input) {
					positions.push(input.cursor);
					const start = input.cursor ? Number(input.cursor.slice("denied_".length)) + 1 : 0;
					if (start < 2_000) {
						const end = Math.min(start + input.limit, 2_000);
						return Object.freeze({
							candidates: Object.freeze(
								Array.from({ length: end - start }, (_, index) => {
									const position = start + index;
									return Object.freeze({
										resourceId: `denied_resource_${position}`,
										cursor: `denied_${position}`,
									});
								}),
							),
							nextCursor: `denied_${end - 1}`,
							exhausted: false,
						});
					}
					return Object.freeze({
						candidates: Object.freeze([
							Object.freeze({ resourceId: "project_allowed", cursor: "project_allowed" }),
						]),
						exhausted: true,
					});
				},
			},
		);
		const sharing = createContractSharing(adapter, new Clock());
		const first = await sharing
			.forTenant({ tenantId: tenantA, actor: viewer })
			.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(first).toEqual({ resources: [], nextCursor: expect.any(String), exhausted: false });
		const cursor = first.nextCursor;
		if (cursor === undefined) throw new Error("Expected continuation after bounded candidate scan");
		// The scan stopped on a denied candidate; its position is sealed, never returned as is.
		expect(cursor).not.toContain("denied_");
		positions.length = 0;
		const second = await sharing
			.forTenant({ tenantId: tenantA, actor: viewer })
			.listAccessible({ type: "project", action: "read", limit: 1, cursor });
		expect(second.resources.map(({ resource }) => resource.id)).toEqual(["project_allowed"]);
		expect(second.exhausted).toBe(true);
		expect(positions[0]).toBe("denied_1999");
	});

	test("rejects malformed adapter pages before hydrating any candidates", async () => {
		const base = createMemorySharingAdapter();
		for (const page of [
			null,
			{ candidates: {}, exhausted: true },
			{ candidates: [], exhausted: "true" },
			{ candidates: new Array(1), exhausted: true },
			{ candidates: [null], exhausted: true },
			{
				candidates: Array.from({ length: 21 }, (_, index) => ({
					resourceId: "project_a",
					cursor: String(index),
				})),
				exhausted: true,
			},
			{ candidates: [], exhausted: false },
			{ candidates: [], nextCursor: "", exhausted: false },
			{ candidates: [], nextCursor: "x".repeat(MAX_OPAQUE_ID_LENGTH + 1), exhausted: false },
			{
				candidates: [],
				nextCursor: "incoming",
				exhausted: false,
			},
			{ candidates: [{ resourceId: "project_a", cursor: "" }], exhausted: true },
			{
				candidates: [{ resourceId: "project_a", cursor: "x".repeat(MAX_OPAQUE_ID_LENGTH + 1) }],
				exhausted: true,
			},
			{ candidates: [{ resourceId: "project_a", cursor: "incoming" }], exhausted: true },
			{
				candidates: [
					{ resourceId: "project_a", cursor: "duplicate" },
					{ resourceId: "project_b", cursor: "duplicate" },
				],
				exhausted: true,
			},
			{
				candidates: [
					{ resourceId: "project_a", cursor: "first" },
					{ resourceId: "project_b", cursor: "last" },
				],
				nextCursor: "first",
				exhausted: false,
			},
		]) {
			let batchReads = 0;
			const sharing = createContractSharing(
				withPageReads(base, {
					async readAccessBatch() {
						batchReads += 1;
						return [];
					},
					// The first page only issues the position "incoming"; continuing from it returns the
					// malformed page under test.
					async listCandidates(input: { readonly cursor?: string }) {
						return input.cursor === undefined
							? { candidates: [], nextCursor: "incoming", exhausted: false }
							: (page as AccessibleCandidatePage);
					},
				}),
				new Clock(),
			);
			const tenant = sharing.forTenant({ tenantId: tenantA, actor: owner });
			const { nextCursor: cursor } = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
			});
			if (cursor === undefined) throw new Error("Expected a continuation cursor");
			await expect(
				tenant.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
			).rejects.toMatchObject({
				name: "InvalidCandidatePageError",
				code: "INVALID_CANDIDATE_PAGE",
			});
			expect(batchReads).toBe(0);
		}
	});

	test("contains hostile adapter page, candidate, and array properties without invoking getters", async () => {
		const base = createMemorySharingAdapter();
		let getterCalls = 0;
		const hostileGetter = {
			enumerable: true,
			get() {
				getterCalls += 1;
				throw new Error("untrusted getter");
			},
		};
		const validCandidate = { resourceId: "project_a", cursor: "a" };
		const validPage = { candidates: [validCandidate], exhausted: true };
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		const revokedArray = Proxy.revocable([], {});
		revokedArray.revoke();
		const pages: unknown[] = [
			Object.defineProperty({ ...validPage }, "candidates", hostileGetter),
			Object.defineProperty({ ...validPage }, "exhausted", hostileGetter),
			Object.defineProperty({ ...validPage }, "nextCursor", hostileGetter),
			{
				...validPage,
				candidates: [Object.defineProperty({ ...validCandidate }, "cursor", hostileGetter)],
			},
			{
				...validPage,
				candidates: [Object.defineProperty({ ...validCandidate }, "resourceId", hostileGetter)],
			},
			{ ...validPage, candidates: Object.defineProperty([validCandidate], "0", hostileGetter) },
			new Proxy(validPage, {
				getPrototypeOf() {
					throw new Error("page proxy");
				},
			}),
			{
				...validPage,
				candidates: [
					new Proxy(validCandidate, {
						ownKeys() {
							throw new Error("candidate proxy");
						},
					}),
				],
			},
			{
				...validPage,
				candidates: new Proxy([validCandidate], {
					getOwnPropertyDescriptor() {
						throw new Error("array proxy");
					},
				}),
			},
			{ ...validPage, candidates: [revoked.proxy] },
			{ ...validPage, candidates: revokedArray.proxy },
		];
		for (const page of pages) {
			const sharing = createContractSharing(
				withPageReads(base, {
					async listCandidates() {
						return page as AccessibleCandidatePage;
					},
				}),
				new Clock(),
			);
			await expect(
				sharing
					.forTenant({ tenantId: tenantA, actor: owner })
					.listAccessible({ type: "project", action: "read", limit: 1 }),
			).rejects.toMatchObject({
				name: "InvalidCandidatePageError",
				code: "INVALID_CANDIDATE_PAGE",
			});
		}
		expect(getterCalls).toBe(0);
	});

	test("uses the captured candidates and continuation when the adapter mutates a page during hydration", async () => {
		const base = createMemorySharingAdapter();
		for (const id of ["project_a", "project_b"]) {
			base.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner,
			});
		}
		const candidate = { resourceId: "project_a", cursor: "position_a" };
		const candidates = [candidate];
		const page = { candidates, exhausted: false, nextCursor: "after_a" };
		const cursors: Array<string | undefined> = [];
		const batches: string[][] = [];
		const sharing = createContractSharing(
			withPageReads(base, {
				async listCandidates(input) {
					cursors.push(input.cursor);
					return input.cursor === undefined
						? page
						: { candidates: [{ resourceId: "project_b", cursor: "position_b" }], exhausted: true };
				},
				async readAccessBatch(input, read) {
					batches.push([...input.resourceIds]);
					const result = await read(input);
					candidate.resourceId = "project_b";
					candidate.cursor = "mutated_cursor";
					candidates.length = 0;
					page.candidates = [{ resourceId: "project_b", cursor: "replacement_cursor" }];
					page.exhausted = true;
					page.nextCursor = "mutated_next_cursor";
					return result;
				},
			}),
			new Clock(),
		);
		const result = await sharing
			.forTenant({ tenantId: tenantA, actor: owner })
			.listAccessible({ type: "project", action: "read", limit: 2 });
		expect(result.resources.map(({ resource }) => resource.id)).toEqual(["project_a", "project_b"]);
		expect(result.exhausted).toBe(true);
		expect(cursors).toEqual([undefined, "after_a"]);
		expect(batches).toEqual([["project_a"], ["project_b"]]);
	});

	test("accepts last-candidate and fresh continuations without sorting opaque cursors", async () => {
		const base = createMemorySharingAdapter();
		// Both offered candidates exist in the snapshot and are denied to the actor.
		for (const id of ["missing_first", "missing_last"])
			base.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner: editor,
			});
		for (const nextCursor of ["a", "0"]) {
			const cursors: Array<string | undefined> = [];
			const sharing = createContractSharing(
				withPageReads(base, {
					async listCandidates(input) {
						cursors.push(input.cursor);
						return input.cursor === undefined
							? {
									candidates: [
										{ resourceId: "missing_first", cursor: "z" },
										{ resourceId: "missing_last", cursor: "a" },
									],
									exhausted: false,
									nextCursor,
								}
							: { candidates: [], exhausted: true };
					},
				}),
				new Clock(),
			);
			await expect(
				sharing
					.forTenant({ tenantId: tenantA, actor: owner })
					.listAccessible({ type: "project", action: "read", limit: 1 }),
			).resolves.toEqual({ resources: [], exhausted: true });
			expect(cursors).toEqual([undefined, nextCursor]);
		}
	});

	test("replays committed mutations after invitation expiry, target removal, or email change", async () => {
		const eligibility = new Eligibility();
		const clock = new Clock();
		let inviteeEmail = "invitee@example.test";
		const adapter = createMemorySharingAdapter({
			clock,
			fenceEligibleSubjects: ({ tenantId, subjects }) =>
				subjects.every((subject) => eligibility.isEligible(tenantId, subject)),
			readEligibleSubjects: ({ tenantId, subjects }) => ({
				eligible: subjects.every((subject) => eligibility.isEligible(tenantId, subject)),
				expiryDependencies: [],
			}),
			fenceInvitationRecipient: ({ recipient, subject, tenantId }) =>
				tenantId === tenantA &&
				(recipient.type === "subject"
					? recipient.subject.type === subject.type && recipient.subject.id === subject.id
					: subject.type === invitee.type &&
						subject.id === invitee.id &&
						inviteeEmail === recipient.email),
		});
		const identity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				const subject = knownSubjects.find(
					(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
				);
				return Object.freeze({
					eligible: eligibility.isEligible(input.tenantId, input.subject),
					subject: (subject === invitee
						? { ...invitee, attributes: { email: inviteeEmail } }
						: (subject ?? input.subject)) as Subject,
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze([]),
				});
			},
			async matchesInvitationRecipient(input) {
				return (
					input.recipient.type === "email" &&
					input.principal.subject.attributes?.email === input.recipient.email
				);
			},
		};
		const sharing = createContractSharing(adapter, clock, identity);
		const resource = { type: "project", id: "project_idempotent_replay" } as const;
		adapter.seed({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource, [], { visibility: "private" }),
			owner,
		});
		const ownerTenant = sharing.forTenant({ tenantId: tenantA, actor: owner });

		// 1. issueInvitation replay after expiresAt has passed.
		const issueCommand = {
			kind: "issueInvitation" as const,
			resource,
			recipient: { type: "email" as const, email: "invitee@example.test" },
			role: "viewer" as const,
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-invite-replay",
		};
		const issued = await ownerTenant.execute(issueCommand);
		expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
		if (!issued.ok || !issued.invitation?.token) throw new Error("Expected invitation token");

		// 2. acceptInvitation by invitee before expiry, then replay after email change and expiry.
		const inviteeTenant = sharing.forTenant({ tenantId: tenantA, actor: invitee });
		const acceptCommand = {
			kind: "acceptInvitation" as const,
			resource,
			token: issued.invitation.token,
			idempotencyKey: "accept-invite-replay",
		};
		const accepted = await inviteeTenant.execute(acceptCommand);
		expect(accepted).toMatchObject({ ok: true, code: "APPLIED" });

		clock.set(new Date("2025-01-03T00:00:00.000Z"));
		inviteeEmail = "changed@example.test";
		await expect(ownerTenant.execute(issueCommand)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		await expect(
			ownerTenant.execute({
				...issueCommand,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		await expect(
			inviteeTenant.execute({ ...acceptCommand, expectedSharingRevision: issued.sharingRevision }),
		).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		await expect(
			inviteeTenant.execute({
				...acceptCommand,
				idempotencyKey: "accept-invite-fresh-key",
			}),
		).resolves.toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });
		await expect(
			inviteeTenant.execute({
				...acceptCommand,
				expectedSharingRevision: issued.sharingRevision,
				idempotencyKey: "accept-invite-fresh-key-stale",
			}),
		).resolves.toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });

		// 3. grantRole / changeRole replay after the target subject loses tenant eligibility.
		const grantCommand = {
			kind: "grantRole" as const,
			resource,
			subject: viewer,
			role: "viewer" as const,
			idempotencyKey: "grant-before-removal",
		};
		const changeCommand = {
			kind: "changeRole" as const,
			resource,
			subject: viewer,
			role: "editor" as const,
			idempotencyKey: "change-before-removal",
		};
		await expect(ownerTenant.execute(grantCommand)).resolves.toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		await expect(ownerTenant.execute(changeCommand)).resolves.toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		eligibility.revoke(viewer);
		await expect(ownerTenant.execute(grantCommand)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		await expect(ownerTenant.execute(changeCommand)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		await expect(
			ownerTenant.execute({
				...grantCommand,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("fails closed for malformed or throwing forTenant contexts without calling external callbacks", async () => {
		const adapter = createMemorySharingAdapter();
		let identityCalls = 0;
		let tokenDigestCalls = 0;
		const baseTokens = createHmacInvitationTokens(
			"rbk1_f-oa_uxxWuvRTQvQpgG2wnc9QdY0QaPIo5wDZIVp1rgPFHPPY",
		);
		const sharing = createContractSharing(
			adapter,
			new Clock(),
			{
				async resolvePrincipal() {
					identityCalls += 1;
					throw new Error("resolvePrincipal must not be called for malformed tenant context");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			{
				...baseTokens,
				digest(token) {
					tokenDigestCalls += 1;
					return baseTokens.digest(token);
				},
			},
		);
		const throwingContext = {};
		Object.defineProperty(throwingContext, "actor", {
			enumerable: true,
			get() {
				throw new Error("getter must not run");
			},
		});
		for (const badContext of [
			null,
			undefined,
			throwingContext,
			{ tenantId: "", actor: owner },
			{ tenantId: tenantA, actor: { type: "", id: "owner" } },
		]) {
			const scoped = sharing.forTenant(badContext as never);
			await expect(
				scoped.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }),
			).resolves.toMatchObject({ allowed: false });
			await expect(
				scoped.listAccessible({ type: "project", action: "read", limit: 5 }),
			).resolves.toEqual({ resources: [], exhausted: true });
			await expect(
				scoped.execute({
					kind: "acceptInvitation",
					resource: { type: "project", id: "project_1" },
					token: "token_secret",
					idempotencyKey: "bad-context-accept",
				}),
			).resolves.toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
		}
		expect(identityCalls).toBe(0);
		expect(tokenDigestCalls).toBe(0);
	});

	test("enforces memory adapter seed invariants, audit immutability, and strict fact revalidation", async () => {
		const resource = { type: "project", id: "project_invariants" } as const;
		const adapter = createMemorySharingAdapter();
		expect(() =>
			adapter.seed({
				tenantId: tenantA,
				resourceId: "different_id",
				resource: trustedResource(resource, [], { visibility: "private" }),
				owner,
			}),
		).toThrow(RangeError);
		expect(() =>
			adapter.seed({
				tenantId: tenantA,
				resourceId: resource.id,
				resource: trustedResource(resource, [], { visibility: "private" }),
				owner,
				memberships: [{ subject: owner, role: "viewer" }],
			}),
		).toThrow(RangeError);

		// Audit events cannot be mutated through caller references or readAudit snapshots.
		adapter.seed({
			tenantId: tenantA,
			resourceId: resource.id,
			resource: trustedResource(resource, [], { visibility: "private" }),
			owner,
		});
		const mutableActor = { type: "user", id: "owner" };
		const mutableSubject = { type: "user", id: "viewer" };
		const mutableOccurredAt = new Date("2025-01-01T00:00:00.000Z");
		await expect(
			adapter.applyMutation({
				tenantId: tenantA,
				resourceId: resource.id,
				expectedResourceVersion: "1",
				expectedSharingRevision: "1",
				actor: mutableActor,
				requiredEligibleSubjects: [owner, viewer],
				mutation: { kind: "grantRole", subject: mutableSubject, role: "viewer" },
				audit: {
					id: "audit-immutable",
					tenantId: tenantA,
					resourceType: "project",
					resourceId: resource.id,
					actor: mutableActor,
					subject: mutableSubject,
					action: "member.granted",
					occurredAt: mutableOccurredAt,
					idempotencyKey: "audit-immutable",
				},
				idempotencyKey: "audit-immutable",
				idempotencyFingerprint: "audit-immutable",
			}),
		).resolves.toEqual({ status: "applied", sharingRevision: "2" });
		mutableActor.id = "tampered-actor";
		mutableSubject.id = "tampered-subject";
		mutableOccurredAt.setUTCFullYear(1999);
		const [storedAudit] = mutationAudit(adapter);
		expect(storedAudit?.actor.id).toBe("owner");
		expect(storedAudit?.subject?.id).toBe("viewer");
		expect(storedAudit?.occurredAt.toISOString()).toBe("2025-01-01T00:00:00.000Z");
		expect(Object.isFrozen(storedAudit?.actor)).toBe(true);
		expect(Object.isFrozen(storedAudit?.subject)).toBe(true);
		storedAudit?.occurredAt.setUTCFullYear(1999);
		expect(mutationAudit(adapter)[0]?.occurredAt.toISOString()).toBe("2025-01-01T00:00:00.000Z");

		// Strict boolean comparison on revalidateAuthorizationFacts (sync and async).
		for (const revalidateAuthorizationFacts of [
			() => "yes" as unknown as boolean,
			async () => "yes" as unknown as boolean,
		]) {
			const fenced = createMemorySharingAdapter({ revalidateAuthorizationFacts });
			fenced.seed({
				tenantId: tenantA,
				resourceId: resource.id,
				resource: trustedResource(resource, [], { visibility: "private" }),
				owner,
			});
			await expect(
				fenced.applyMutation({
					tenantId: tenantA,
					resourceId: resource.id,
					expectedResourceVersion: "1",
					expectedSharingRevision: "1",
					actor: owner,
					requiredEligibleSubjects: [owner, viewer],
					requiredAuthorizationFacts: [
						{
							type: "workspace-role",
							tenantId: tenantA,
							subject: owner,
							values: { role: "admin" },
						},
					],
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
					audit: {
						id: "audit-fact",
						tenantId: tenantA,
						resourceType: "project",
						resourceId: resource.id,
						actor: owner,
						subject: viewer,
						action: "member.granted",
						occurredAt: new Date("2025-01-01T00:00:00.000Z"),
						idempotencyKey: "audit-fact",
					},
					idempotencyKey: "audit-fact",
					idempotencyFingerprint: "audit-fact",
				}),
			).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
		}
	});
});

describe("memory policy contracts", () => {
	const versions = policyVersionsMemoryFactory();
	const store = policyStoreMemoryFactory();
	for (const contract of policyVersionsContract(versions)) {
		test(contract.name, contract.run);
	}
	for (const contract of customRolesContract(versions)) {
		test(contract.name, contract.run);
	}
	for (const contract of policyStoreContract(store)) {
		test(contract.name, contract.run);
	}

	test("the memory factory reaches every wrapped store method", async () => {
		const fixture = await versions.create();
		const digest = `sha256:${"0".repeat(64)}`;
		await fixture.store.readActivePointer();
		await fixture.store.readVersion({ digest });
		await fixture.store.listVersions({ limit: 1 });
		await fixture.store.listActivations({ limit: 1 });
		await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" });
		await fixture.store.readTenantRoles({ tenantId: "tenant_a" });
		await fixture.store.listAudit({ limit: 1 });
		await fixture.store.listTenantsWithCustomRoles({ limit: 1 });
		coverAuthorizationFacts(fixture.store);
		fixture.seed("project_1", [{ subject: sharingAdapterContractSubjects.editor, role: "editor" }]);
		const granted = await fixture.sharing
			.forTenant({ tenantId: "tenant_a", actor: sharingAdapterContractSubjects.owner })
			.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_1" },
				subject: { type: "team", id: "design" },
				role: "viewer",
				idempotencyKey: "cover-revalidate",
			});
		if (!granted.ok) throw new Error(granted.code);
		fixture.setStoreUnavailable(true);
		await expect(fixture.store.readActivePointer()).rejects.toThrow("store unavailable");
		fixture.setStoreUnavailable(false);
	});
});
