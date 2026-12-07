import { trustedResource } from "@rolebook/core";
import {
	type PolicyStoreContractFactory,
	type PolicyVersionsContractFactory,
	type PolicyVersionsContractFixture,
	sharingAdapterContractSubjects,
} from "../../sharing-testkit/src/index.js";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	type ExpectedPolicy,
	type MemorySharingAdapter,
	type PolicyStore,
	type SharingAdapter,
	type SharingClock,
	type TenantPrincipal,
} from "../src/index.js";
import { contractPolicy, invitationKey } from "./policy-harness.js";

const { owner, editor, viewer, invitee } = sharingAdapterContractSubjects;
const principalsWithFacts = new WeakSet<PolicyStore>();

/** Test seam: the next principal resolved through this store carries one group fact. */
export function coverAuthorizationFacts(store: PolicyStore): void {
	principalsWithFacts.add(store);
}
const eligibleIds = new Set<string>([owner.id, editor.id, viewer.id, invitee.id]);

function subjectEligible(
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
) {
	if (tenantId !== "tenant_a" && tenantId !== "tenant_c") return false;
	return subject.type === "team" || eligibleIds.has(subject.id);
}

/** Memory store plus `fencePolicy: store.fence`, shared by the policy contracts. */
export function policyVersionsMemoryFactory(): PolicyVersionsContractFactory {
	return {
		async create() {
			// The original store, so strict listing pages can read its state in their snapshot. Its
			// `failWith` seam stands in for an unreachable store: every read rejects, in the page too.
			const inner = createMemoryPolicyStore();
			const store: PolicyStore = inner;
			let wall = Date.parse("2025-01-01T00:00:00.000Z");
			let mono = 0;
			const clock: SharingClock = { now: () => new Date(wall) };
			let throwNextFence = false;
			let nextApply: (() => Promise<void>) | undefined;
			const memory = createMemorySharingAdapter({
				clock,
				fencePolicy: (input: {
					readonly tenantId: string;
					readonly expectedPolicy: ExpectedPolicy;
				}) => {
					if (throwNextFence) {
						throwNextFence = false;
						throw new Error("policy fence failed");
					}
					return inner.fence(input);
				},
				fenceEligibleSubjects: ({ tenantId, subjects }) =>
					subjects.every((subject) => subjectEligible(tenantId, subject)),
				// Strict pages read the same time-free rule as evidence: the fence's fail-closed answer.
				readEligibleSubjects: ({ tenantId, subjects }) => ({
					eligible: subjects.every((subject) => subjectEligible(tenantId, subject)),
					expiryDependencies: [],
				}),
				revalidateAuthorizationFacts: () => true,
			});
			const adapter: MemorySharingAdapter = {
				...memory,
				async applyMutation(input) {
					const hook = nextApply;
					nextApply = undefined;
					if (hook) await hook();
					return memory.applyMutation(input);
				},
			};
			let ids = 0;
			const definition = defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: {
							read: "project:read",
							comment: "project:comment",
							update: "project:update",
							export: "project:export",
						},
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter: adapter as SharingAdapter,
					},
				},
			});
			const principalOf = (input: {
				readonly tenantId: string;
				readonly subject: { readonly type: string; readonly id: string };
			}): TenantPrincipal => {
				const known = [owner, editor, viewer, invitee].find(
					(subject) => subject.type === input.subject.type && subject.id === input.subject.id,
				);
				const facts = principalsWithFacts.has(store)
					? [
							Object.freeze({
								type: "test.group-member",
								tenantId: input.tenantId,
								subject: input.subject,
								values: Object.freeze({}),
							}),
						]
					: [];
				return {
					eligible: subjectEligible(input.tenantId, input.subject),
					subject: input.subject,
					tenantScope: { type: "workspace", id: input.tenantId },
					assignments: [],
					attributes: { email: known?.attributes?.email ?? `${input.subject.id}@example.test` },
					...(input.subject.type === "team" ? { group: true as const } : {}),
					...(facts.length === 0 ? {} : { authorizationFacts: facts }),
				};
			};
			const identity = {
				async resolvePrincipal(input: {
					readonly tenantId: string;
					readonly subject: { readonly type: string; readonly id: string };
				}): Promise<TenantPrincipal> {
					return principalOf(input);
				},
				// Strict listing pages capture the actor in the memory snapshot's opening turn.
				capturePagePrincipal(input: {
					readonly tenantId: string;
					readonly subject: { readonly type: string; readonly id: string };
					readonly evaluatedAt: string;
				}) {
					return { principal: principalOf(input), expiryDependencies: [] };
				},
				async matchesInvitationRecipient(input: {
					readonly principal: TenantPrincipal;
					readonly recipient: {
						readonly type: string;
						readonly subject?: { readonly type: string; readonly id: string };
						readonly email?: string;
					};
				}): Promise<boolean> {
					if (input.recipient.type === "email") {
						return input.principal.attributes?.email === input.recipient.email;
					}
					const subject = input.recipient.subject;
					return (
						subject?.type === input.principal.subject.type &&
						subject.id === input.principal.subject.id
					);
				},
			};
			const options = {
				definition,
				identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				clock,
				ids: { next: () => `policy-${++ids}` },
				policyStore: store,
				monotonicNow: () => mono,
				refreshIntervalMs: 1_000,
				maxStalenessMs: 5_000,
			};
			const sharing = (await createVersionedSharing(
				options,
			)) as PolicyVersionsContractFixture["sharing"];
			return {
				sharing,
				store,
				adapter,
				now: () => new Date(wall),
				setNow(value) {
					const next = value.getTime();
					const delta = next - wall;
					wall = next;
					if (delta > 0) mono += delta;
				},
				seed(id = "project_1", memberships = [], tenantId = "tenant_a") {
					memory.seed({
						tenantId,
						resourceId: id,
						resource: trustedResource({ type: "project", id }),
						owner: { type: owner.type, id: owner.id },
						memberships: memberships.map((membership) => ({
							subject: { type: membership.subject.type, id: membership.subject.id },
							role: membership.role,
						})),
					});
				},
				beforeNextApply(hook) {
					nextApply = hook;
				},
				createPeer: async () =>
					(await createVersionedSharing(options)) as PolicyVersionsContractFixture["sharing"],
				setStoreUnavailable(unavailable) {
					inner.failWith(unavailable ? new Error("store unavailable") : undefined);
				},
				throwFromNextFence() {
					throwNextFence = true;
				},
				readAudits: () =>
					memory.readAudit().map((event) => ({
						action: event.action,
						idempotencyKey: event.idempotencyKey,
					})),
			};
		},
	};
}

export function policyStoreMemoryFactory(): PolicyStoreContractFactory {
	return {
		async create() {
			const store = createMemoryPolicyStore();
			return {
				store,
				setCounters: (input) => {
					store.setCounters(input);
				},
				failNextAudit: () => {
					store.failNextAudit();
				},
			};
		},
	};
}
