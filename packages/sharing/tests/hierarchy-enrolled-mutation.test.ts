/**
 * Enrolled membership writers at an inheriting scope (R6 map v2 §2, DS-1..DS-4), driven through
 * Sharing's own `execute`: a first-party mutation entry (registered as the SQL adapters do) answers
 * `enrolled` by running Sharing's planner over a test `EnrolledMutationIO`. The double serves the
 * fenced seed projections, the inherited target state (whose evidence principal must equal the
 * fenced projection), the actor's DS evidence rows and the final apply; the SQL suites own the real
 * transaction. Covered: hand-out proof (allowed / forbidden), required-subject eligibility, owner-only
 * deny lifting (revoke and expiry shortening), the closed first-slice refusals (transfer, email),
 * stored email acceptance and the fenced-identity binding of the inherited state.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	captureAuthorizationDecisionMetadata,
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	policyDigest,
	type ReadMutationIdempotencyResult,
	type SharingAccessSnapshot,
	type SharingInvitation,
	type SharingMembership,
} from "../src/index.js";
import { inheritanceBindingOf } from "../src/internal/transaction-runtime.js";
import {
	attachInheritedEvidence,
	type EnrolledMutationIO,
	establishInheritedReadPoint,
	hierarchyDecisionMetadata,
	hierarchyTypeGraph,
	type LocalIdentityResolution,
	registerHierarchyReadEntry,
	registerHierarchyMutationEntry,
} from "../src/internal/transaction-runtime.js";

const tenantId = "t1";
const NOW = "2026-11-13T12:00:00.000Z";
const DIGEST = `sha256:${"e".repeat(64)}`;
const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const gina = { type: "user", id: "gina" } as const;
const f1 = { type: "folder", id: "f1" } as const;
const w1 = { type: "workspace", id: "w1" } as const;
const key = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id]);

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read", "manage"] },
		folder: { parent: "workspace", actions: ["read", "manage"] },
		document: { parent: "folder", actions: ["read"] },
	},
	roles: {
		space_admin: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		folder_manager: { scope: "folder", rules: [{ effect: "allow", permission: "folder:manage" }] },
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_restricted: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "deny", permission: "document:read" },
			],
		},
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		space_blocker: { scope: "workspace", rules: [{ effect: "deny", permission: "folder:manage" }] },
		space_reader: { scope: "workspace", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
});
const memberRoles = {
	viewer: "folder_viewer",
	restricted: "folder_restricted",
	manager: "folder_manager",
} as const;
const hierarchy = {
	inheritance: inheritanceBindingOf({}),
	runtime: {
		policyIssuer: '["t","rolebook"]',
		activeGeneration: "1",
		activeDigest: "none",
		tenantRolesRevision: "0",
	},
	graph: hierarchyTypeGraph(policy.resources),
	configurations: (type: string) =>
		type === "folder"
			? { memberRoles, ownershipRole: "folder_owner" }
			: type === "workspace"
				? {
						memberRoles: { blocker: "space_blocker", reader: "space_reader" },
						ownershipRole: "space_admin",
					}
				: undefined,
};
const readPoint = establishInheritedReadPoint({
	admission: {
		tenantId,
		state: "active",
		resumes: null,
		lifecycleGeneration: "3",
		authorityEpoch: "e",
		protocolFloor: 1,
		protectedBatchReceiptFloor: 2,
		configurationGeneration: "c",
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: ["document", "folder", "workspace"],
		inheritingTypes: ["document", "folder"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
		bootstrapDescriptorDigest: DIGEST,
		receiptBootstrapDigest: DIGEST,
		membershipRevision: "0",
		receiptDigest: "sha256:r",
		quarantine: null,
		policyIssuer: { policyStoreId: '["t","rolebook"]', controlProfileId: "p" },
		activeDigest: "none",
		catalogGeneration: "1",
	},
	controlProfileId: "p",
	authorityEpoch: "e",
	readIdentity: {
		policyStoreId: '["t","rolebook"]',
		controlProfileId: "p",
		activeGeneration: "1",
		activeDigest: "none",
		catalogGeneration: "1",
		tenantRolesRevision: "0",
	},
	runtimeIdentity: {
		policyStoreId: '["t","rolebook"]',
		controlProfileId: "p",
		activeGeneration: "1",
		activeDigest: "none",
		catalogGeneration: "1",
		tenantRolesRevision: "0",
	},
	evaluatedAt: NOW,
	bootstrap: { descriptorDigest: DIGEST, resourceType: "tenant_admin" },
});
const revisions = [{ domain: "identityProjection" as const, scope: "p", revision: "1" }];
const local = (
	subject: ResourceRef,
	assignments: readonly unknown[] = [],
): LocalIdentityResolution => ({
	principal: {
		eligible: true,
		subject,
		tenantScope: { type: "workspace", id: tenantId },
		assignments: assignments as never,
		authorizationFacts: [{ type: "local", tenantId, subject, values: { revision: "1" } }],
	},
	expiryDependencies: [],
	revisions,
});
const adminOfW1 = {
	subject: alice,
	role: "space_admin",
	scope: { resource: w1, appliesTo: "descendants" },
};
const managerOfF1 = {
	subject: alice,
	role: "folder_manager",
	scope: { resource: f1, appliesTo: "self" },
};

const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const tokens = createHmacInvitationTokens(invitationKey);

async function fixture(
	options: {
		readonly versioned?: boolean;
		readonly guarded?: boolean;
		readonly missing?: boolean;
		readonly replay?: ReadMutationIdempotencyResult;
		readonly actorRows?: {
			readonly memberships: readonly unknown[];
			readonly ownedTypes: readonly string[];
		};
		readonly stored?: SharingInvitation;
		readonly actor?: LocalIdentityResolution | undefined;
		readonly projections?: Record<string, LocalIdentityResolution | undefined>;
		readonly members?: readonly SharingMembership[];
		/** Rows on the stored chain (target and ancestors) the inherited evidence carries. */
		readonly chainMemberships?: readonly {
			readonly scope: ResourceRef;
			readonly subject: ResourceRef;
			readonly role: string;
		}[];
		readonly owner?: ResourceRef;
		readonly shortened?: boolean;
		readonly foreignEvidence?: boolean;
		readonly invitation?: EnrolledMutationIO["locked"]["invitation"];
		/** When set, `fenceSeeds` throws if this historical creator is seeded. */
		readonly historicalCreator?: ResourceRef;
	} = {},
) {
	const store = createMemoryPolicyStore();
	const adapter = createMemorySharingAdapter({
		...(options.guarded && { governanceGate: { beforeMutation: () => "clear" as const } }),
		clock: { now: () => new Date(NOW) },
		...(options.versioned
			? {
					fencePolicy: (input: Parameters<typeof store.fence>[0]) => store.fence(input),
				}
			: {}),
	});
	const applied: unknown[] = [];
	const seeded: { readonly type: string; readonly id: string }[] = [];
	const projections = new Map<string, LocalIdentityResolution | undefined>([
		[key(alice), "actor" in options ? options.actor : local(alice, [adminOfW1])],
		[key(bob), local(bob)],
		[key(gina), local(gina)],
		...Object.entries(options.projections ?? {}),
	]);
	const io: EnrolledMutationIO = {
		evaluatedAt: NOW,
		hierarchy,
		inheritingTypes: new Set(["document", "folder"]),
		locked: { owner: options.owner ?? bob, invitation: options.invitation },
		async fenceSeeds(seeds) {
			for (const seed of seeds) {
				seeded.push({ type: seed.subject.type, id: seed.subject.id });
				if (
					options.historicalCreator &&
					seed.subject.type === options.historicalCreator.type &&
					seed.subject.id === options.historicalCreator.id
				)
					throw new Error("historical creator was read");
			}
			return new Map(seeds.map((seed) => [key(seed.subject), projections.get(key(seed.subject))]));
		},
		async readState(actor) {
			const resolution = projections.get(key(actor));
			if (!resolution || options.missing) return undefined;
			const state: SharingAccessSnapshot = {
				tenantId,
				resourceId: "f1",
				resource: trustedResource(f1, [w1], {}),
				resourceVersion: "v1",
				sharingRevision: "1",
				ownership: { subject: options.owner ?? bob, createdAt: new Date(NOW), createdBy: bob },
				memberships: options.members ?? [],
			};
			const chain = [
				{ ref: f1, linkRevision: "2" },
				{ ref: w1, linkRevision: "1" },
			];
			return attachInheritedEvidence(state, {
				readPoint,
				snapshot: {
					chain,
					owner: options.owner ?? bob,
					memberships: options.chainMemberships ?? [],
				},
				runtime: hierarchy,
				metadata: hierarchyDecisionMetadata({
					base: captureAuthorizationDecisionMetadata({
						schemaVersion: 1,
						scopeId: "s",
						authorityEpoch: "e",
						policyVersion: "1",
						revisions: [
							{ domain: "policy", scope: '["t","rolebook"]', revision: "1" },
							...revisions,
						],
						evaluatedAt: NOW,
						consistency: {
							mode: "consistentLocalSnapshot",
							snapshotId: "x",
							snapshotObservedAt: NOW,
						},
					}),
					readPoint,
					chain,
					validUntil: null,
					bootstrap: {
						type: "tenant_admin",
						id: "admin",
						incarnation: "1",
						version: "v1",
						descriptorDigest: DIGEST,
					},
					principalGenerations: [],
				}),
				principal: options.foreignEvidence
					? local(actor, [adminOfW1]).principal
					: resolution.principal,
				expiryDependencies: resolution.expiryDependencies,
			});
		},
		async readReplay() {
			return options.replay ?? { status: "missing" };
		},
		async memberExpiryShortened() {
			return options.shortened ?? false;
		},
		async readInvitation(id) {
			return options.stored?.id === id ? options.stored : undefined;
		},
		async readActorRows() {
			return (options.actorRows ?? { memberships: [], ownedTypes: [] }) as never;
		},
		async apply(request, fence) {
			applied.push({
				mutation: request.mutation.kind,
				principals: fence.principals.map((ref) => ref.id).sort(),
			});
			// The ordinary consumed effect: the row is already consumed, so the update matches nothing.
			if (request.mutation.kind === "consumeInvitation" && options.stored?.consumedAt)
				return { status: "invalid" as const, reason: "invitation_unavailable" as const };
			return { status: "applied" as const, sharingRevision: "2" };
		},
	};
	if (options.guarded)
		registerHierarchyReadEntry(adapter, {
			read: async () => ({ kind: "flat" }),
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => adapter,
		});
	registerHierarchyMutationEntry(adapter, {
		async mutate(input) {
			return { kind: "enrolled", result: await input.run(io) };
		},
	});
	const sharingOptions = {
		definition: defineSharing({
			policy,
			resources: {
				folder: {
					...(options.guarded && { inheritance: "ancestors" as const }),
					adapter,
					memberRoles,
					ownershipRole: "folder_owner",
					actions: { read: "folder:read" },
					management: {
						members: "folder:manage",
						invitations: "folder:manage",
						ownership: "folder:manage",
					},
				},
			},
		}),
		identity: {
			async resolvePrincipal() {
				throw new Error("the generic identity callback is never consulted");
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: tokens,
	};
	let sharing: ReturnType<typeof createSharing>;
	if (options.versioned) {
		const digest = policyDigest(policy);
		const at = new Date(NOW);
		await store.saveVersion({
			version: { digest, document: JSON.stringify(policy), createdAt: at, createdBy: bob },
			audit: { id: "s1", action: "policy.version_saved", digest, actor: bob, occurredAt: at },
		} as never);
		await store.activate({
			digest,
			expectedGeneration: "0",
			activatedAt: at,
			activatedBy: bob,
			audit: { id: "a1", action: "policy.activated", digest, actor: bob, occurredAt: at },
		} as never);
		sharing = (await createVersionedSharing({
			...sharingOptions,
			policyStore: store,
		} as never)) as never;
	} else sharing = createSharing(sharingOptions as never);
	return { as: sharing.forTenant({ tenantId, actor: alice }), applied, seeded };
}

const member = (subject: ResourceRef, role: string): SharingMembership => ({
	subject,
	role,
	createdAt: new Date(NOW),
	createdBy: bob,
});

describe("enrolled membership writers through execute", () => {
	test("a change with omitted expiry preserves the prior bounded term under a finite identity", async () => {
		const deadline = "2099-01-01T00:00:00.000Z";
		const fx = await fixture({
			actor: { ...local(alice, [adminOfW1]), expiryDependencies: [deadline] },
			members: [{ ...member(gina, "manager"), expiresAt: new Date(deadline) }],
		});
		expect(
			await fx.as.execute({
				kind: "changeRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "bounded-change",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});
	test("a hand-out with an unrestricted allow above F applies, fencing every seed principal", async () => {
		const fx = await fixture();
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g1",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(fx.applied).toEqual([{ mutation: "grantRole", principals: ["alice", "gina"] }]);
	});

	test("a manager without a reaching allow above F is FORBIDDEN by the DS proof, before apply", async () => {
		const fx = await fixture({ actor: local(alice, [managerOfF1]) });
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g2",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(fx.applied).toEqual([]);
	});

	test("a known-ineligible required subject is the ordinary NOT_TENANT_MEMBER", async () => {
		const fx = await fixture({ projections: { [key(gina)]: undefined } });
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g3",
			}),
		).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect(fx.applied).toEqual([]);
	});

	test("lifting a deny is owner recovery only: revoke and expiry shortening by a non-owner are unsupported", async () => {
		const restricted = [member(gina, "restricted")];
		let fx = await fixture({ members: restricted });
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "r1",
			}),
		).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
		fx = await fixture({ members: restricted, shortened: true });
		expect(
			await fx.as.execute({
				kind: "changeRole",
				resource: f1,
				subject: gina,
				role: "restricted",
				expiresAt: new Date("2099-01-01T00:00:00.000Z"),
				idempotencyKey: "c1",
			}),
		).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
		// Not shortened (a later expiry): no deny is lifted, the hand-out proof decides.
		fx = await fixture({ members: restricted, shortened: false });
		expect(
			await fx.as.execute({
				kind: "changeRole",
				resource: f1,
				subject: gina,
				role: "restricted",
				expiresAt: new Date("2099-01-01T00:00:00.000Z"),
				idempotencyKey: "c2",
			}),
		).toMatchObject({ ok: true });
		// The owner lifts it (recovery), still through the hand-out proof for a change.
		fx = await fixture({ members: restricted, owner: alice });
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "r2",
			}),
		).toMatchObject({ ok: true });
	});

	test("owner recovery omits only the target's own rows: an ancestor's deny still binds the owner (OR-2)", async () => {
		const restricted = [member(gina, "restricted")];
		const onTarget = { scope: f1, subject: gina, role: "restricted" };
		// Without an ancestor deny the owner's recovery applies.
		let fx = await fixture({ members: restricted, owner: alice, chainMemberships: [onTarget] });
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "or2-a",
			}),
		).toMatchObject({ ok: true });
		// A deny of member management stored on the workspace above F binds the owner of F.
		fx = await fixture({
			members: restricted,
			owner: alice,
			chainMemberships: [onTarget, { scope: w1, subject: alice, role: "blocker" }],
		});
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "or2-b",
			}),
		).toMatchObject({ ok: false });
		// OR-5: a team of the owner holding a row on an ancestor stays in the recovery binding, so it
		// must be fenced. Without the team's authorization fact the command is refused, even though
		// the row only allows.
		const team = { type: "team", id: "t9" };
		const withTeam = (facts: readonly unknown[]) =>
			fixture({
				members: restricted,
				owner: alice,
				chainMemberships: [onTarget, { scope: w1, subject: team, role: "reader" }],
				actor: {
					...local(alice),
					principal: {
						...local(alice).principal,
						groups: [team],
						authorizationFacts: facts as never,
					},
				},
			});
		const subjectFact = { type: "local", tenantId, subject: alice, values: { revision: "1" } };
		fx = await withTeam([subjectFact]);
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "or2-c",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		fx = await withTeam([subjectFact, { ...subjectFact, group: team }]);
		expect(
			await fx.as.execute({
				kind: "revokeMember",
				resource: f1,
				subject: gina,
				idempotencyKey: "or2-d",
			}),
		).toMatchObject({ ok: true });
	});

	test("ownership transfer and email recipients stay closed at an inheriting scope", async () => {
		// The owner's own transfer passes the ordinary planner and reaches the enrolled DS step.
		const fx = await fixture({ owner: alice });
		expect(
			await fx.as.execute({
				kind: "transferOwnership",
				resource: f1,
				to: gina,
				idempotencyKey: "t1",
			}),
		).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
		expect(
			await fx.as.execute({
				kind: "issueInvitation",
				resource: f1,
				recipient: { type: "email", email: "x@example.com" },
				role: "viewer",
				expiresAt: new Date("2099-01-01T00:00:00.000Z"),
				idempotencyKey: "i1",
			} as never),
		).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
		expect(fx.applied).toEqual([]);
	});

	test("an invitation guard on an unmanaged workspace does not disclose folder existence", async () => {
		for (const [missing, actor, code] of [
			[true, local(alice), "NOT_FOUND_OR_DENIED"],
			[false, local(alice), "NOT_FOUND_OR_DENIED"],
			[false, local(alice, [adminOfW1]), "FORBIDDEN"],
		] as const) {
			const f = await fixture({ guarded: true, actor, missing });
			expect(
				await f.as.execute({
					kind: "issueInvitation",
					resource: { ...f1, id: missing ? "missing" : f1.id },
					recipient: { type: "subject", subject: gina },
					role: "viewer",
					expiresAt: new Date(Date.now() + 3600000),
					idempotencyKey: "guarded",
				} as never),
			).toMatchObject({ ok: false, code });
		}
	});
	test("a subject invitation is a hand-out; a stored email invitation is decided after the E/I fences", async () => {
		let fx = await fixture();
		expect(
			await fx.as.execute({
				kind: "issueInvitation",
				resource: f1,
				recipient: { type: "subject", subject: gina },
				role: "viewer",
				// Within the invitation lifetime bound of the ordinary planner (real clock).
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "i2",
			} as never),
		).toMatchObject({ ok: true });
		const emailInvitation = {
			createdBy: bob,
			recipient: { type: "email" as const, email: "x@example.com" },
		};
		fx = await fixture({ invitation: emailInvitation });
		const accept = {
			kind: "acceptInvitation",
			resource: f1,
			token: "inv.secret-0123456789abcdef",
			idempotencyKey: "a1",
		} as const;
		expect(await fx.as.execute(accept)).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		fx = await fixture({ invitation: emailInvitation, actor: undefined });
		expect(await fx.as.execute(accept)).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("the ordinary planner allows, the DS proof forbids: a self-only allow at F is not a delegable scope", async () => {
		const selfOnly = [
			{ subject: alice, role: "folder_viewer", scope: { resource: f1, appliesTo: "self" } },
			managerOfF1,
		];
		const replayed = await fixture({
			actor: local(alice, selfOnly),
			replay: { status: "already_applied", sharingRevision: "4" },
		});
		expect(
			await replayed.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "legacy-grant",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "4" });
		expect(replayed.applied).toEqual([]);
		const fx = await fixture({ actor: local(alice, selfOnly) });
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g5",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(fx.applied).toEqual([]);
	});

	test("owned types contribute their ownership role to the actor deny check", async () => {
		const fx = await fixture({ actorRows: { memberships: [], ownedTypes: ["folder"] } });
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g6",
			}),
		).toMatchObject({ ok: true });
	});

	test("a team accepting the creator's own team invitation is judged on the post state", async () => {
		const team = { type: "team", id: "t1" } as const;
		const secret = "secret-0123456789abcdefghijklmnop";
		// A member of the team: its projection carries the group and one authorization fact for it.
		const withTeam = (
			subject: ResourceRef,
			assignments: readonly unknown[],
		): LocalIdentityResolution => {
			const base = local(subject, assignments);
			return {
				...base,
				principal: {
					...base.principal,
					groups: [team],
					authorizationFacts: [
						...(base.principal.authorizationFacts ?? []),
						{ type: "local", tenantId, subject, group: team, values: { revision: "1" } },
					],
				},
			};
		};
		const teamProjection: LocalIdentityResolution = {
			...local(team),
			principal: { ...local(team).principal, group: true },
		};
		const stored: SharingInvitation = {
			id: "inv2",
			recipient: { type: "subject", subject: team },
			role: "viewer",
			tokenDigest: tokens.digest(secret),
			expiresAt: new Date(Date.now() + 3_600_000),
			createdAt: new Date(NOW),
			createdBy: bob,
		};
		const fx = await fixture({
			actor: withTeam(alice, []),
			stored,
			invitation: { createdBy: bob, recipient: { type: "subject", subject: team } },
			projections: {
				[key(bob)]: withTeam(bob, [{ ...adminOfW1, subject: bob }]),
				[key(team)]: teamProjection,
			},
			// The team already holds a live viewer row at F: the post state keeps it (no append).
			actorRows: {
				memberships: [{ type: "folder", scope: f1, subject: team, role: "viewer" }],
				ownedTypes: [],
			},
		});
		expect(
			await fx.as.execute({
				kind: "acceptInvitation",
				resource: f1,
				token: `inv2.${secret}`,
				idempotencyKey: "a3",
			}),
		).toMatchObject({ ok: true });
		expect(fx.applied).toEqual([
			{ mutation: "consumeInvitation", principals: ["alice", "bob", "t1"] },
		]);
		// No escalation: the team's live row at F is the deny-carrying `restricted`. Consumption keeps
		// it (never replaced by, or joined with, `viewer`), so the post state still carries the deny
		// and the creator's DS proof refuses before apply — the uniform acceptance refusal.
		const restricted = await fixture({
			actor: withTeam(alice, []),
			stored,
			invitation: { createdBy: bob, recipient: { type: "subject", subject: team } },
			projections: {
				[key(bob)]: withTeam(bob, [{ ...adminOfW1, subject: bob }]),
				[key(team)]: teamProjection,
			},
			actorRows: {
				memberships: [{ type: "folder", scope: f1, subject: team, role: "restricted" }],
				ownedTypes: [],
			},
		});
		expect(
			await restricted.as.execute({
				kind: "acceptInvitation",
				resource: f1,
				token: `inv2.${secret}`,
				idempotencyKey: "a4",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(restricted.applied).toEqual([]);
	});

	test("changing the actor's own team row at F is refused by the ordinary planner first (SELF_PROMOTION)", async () => {
		const team = { type: "team", id: "t1" } as const;
		const base = local(alice, [adminOfW1]);
		const actor: LocalIdentityResolution = {
			...base,
			principal: {
				...base.principal,
				groups: [team],
				authorizationFacts: [
					...(base.principal.authorizationFacts ?? []),
					{ type: "local", tenantId, subject: alice, group: team, values: { revision: "1" } },
				],
			},
		};
		const teamProjection: LocalIdentityResolution = {
			...local(team),
			principal: { ...local(team).principal, group: true },
		};
		const fx = await fixture({
			actor,
			projections: { [key(team)]: teamProjection },
			members: [member(team, "viewer")],
			actorRows: {
				memberships: [{ type: "folder", scope: f1, subject: team, role: "viewer" }],
				ownedTypes: [],
			},
		});
		const result = await fx.as.execute({
			kind: "changeRole",
			resource: f1,
			subject: team,
			role: "restricted",
			idempotencyKey: "c3",
		});
		// The ordinary self-promotion rule decides before the enrolled DS step, so the runner's
		// replace-in-place post state for an actor-own changeRole is not reachable from execute.
		expect(result).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
		expect(fx.applied).toEqual([]);
	});

	test("a consumed invitation does not read its historical creator", async () => {
		const secret = "secret-0123456789abcdefghijklmnop";
		const stored: SharingInvitation = {
			id: "inv-consumed",
			recipient: { type: "subject", subject: alice },
			role: "viewer",
			tokenDigest: tokens.digest(secret),
			expiresAt: new Date(Date.now() + 3_600_000),
			createdAt: new Date(NOW),
			createdBy: bob,
			consumedAt: new Date(NOW),
			consumedBy: alice,
		};
		const invitation = {
			createdBy: bob,
			recipient: { type: "subject" as const, subject: alice },
			consumed: true,
		};
		const creator = local(bob, [{ ...adminOfW1, subject: bob }]);
		const replayed = await fixture({
			versioned: true,
			replay: { status: "already_applied", sharingRevision: "4" },
			stored,
			invitation,
			historicalCreator: bob,
			projections: { [key(bob)]: creator },
		});
		expect(
			await replayed.as.execute({
				kind: "acceptInvitation",
				resource: f1,
				token: `inv-consumed.${secret}`,
				idempotencyKey: "consumed-replay",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "4" });
		expect(replayed.seeded).toEqual([alice]);
		expect(replayed.applied).toEqual([]);
		const again = await fixture({
			versioned: true,
			stored,
			invitation,
			historicalCreator: bob,
			projections: { [key(bob)]: creator },
		});
		expect(
			await again.as.execute({
				kind: "acceptInvitation",
				resource: f1,
				token: `inv-consumed.${secret}`,
				idempotencyKey: "consumed-other",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(again.seeded).toEqual([alice]);
		expect(again.applied).toEqual([{ mutation: "consumeInvitation", principals: ["alice"] }]);
		const email = await fixture({
			invitation: {
				createdBy: bob,
				recipient: { type: "email", email: "x@example.com" },
				consumed: true,
			},
			historicalCreator: bob,
			projections: { [key(bob)]: creator },
		});
		expect(
			await email.as.execute({
				kind: "acceptInvitation",
				resource: f1,
				token: "inv.secret-0123456789abcdef",
				idempotencyKey: "consumed-email",
			} as never),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(email.seeded).toEqual([alice]);
		expect(email.applied).toEqual([]);
	});

	test("a subject invitation acceptance rechecks the creator's hand-out authority", async () => {
		const secret = "secret-0123456789abcdefghijklmnop";
		const stored: SharingInvitation = {
			id: "inv1",
			recipient: { type: "subject", subject: alice },
			role: "viewer",
			tokenDigest: tokens.digest(secret),
			expiresAt: new Date(Date.now() + 3_600_000),
			createdAt: new Date(NOW),
			createdBy: bob,
		};
		const accept = {
			kind: "acceptInvitation",
			resource: f1,
			token: `inv1.${secret}`,
			idempotencyKey: "a2",
		} as const;
		const invitation = { createdBy: bob, recipient: { type: "subject" as const, subject: alice } };
		let fx = await fixture({
			stored,
			invitation,
			projections: { [key(bob)]: local(bob, [{ ...adminOfW1, subject: bob }]) },
		});
		expect(await fx.as.execute(accept)).toMatchObject({ ok: true });
		expect(fx.applied).toEqual([{ mutation: "consumeInvitation", principals: ["alice", "bob"] }]);
		// A creator without a delegable allow: the uniform invitation refusal, nothing applied.
		fx = await fixture({ stored, invitation });
		expect(await fx.as.execute(accept)).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(fx.applied).toEqual([]);
		// DS-2 ordering on enrolled acceptance: an unauthorized creator still gets the uniform
		// invitation refusal even when expectedSharingRevision is stale.
		fx = await fixture({ stored, invitation });
		expect(await fx.as.execute({ ...accept, expectedSharingRevision: "stale" })).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(fx.applied).toEqual([]);
		// Once the token and creator authority verify, a stale expectedSharingRevision is refused.
		fx = await fixture({
			stored,
			invitation,
			projections: { [key(bob)]: local(bob, [{ ...adminOfW1, subject: bob }]) },
		});
		expect(await fx.as.execute({ ...accept, expectedSharingRevision: "stale" })).toMatchObject({
			ok: false,
			code: "SHARING_REVISION_CHANGED",
		});
		expect(fx.applied).toEqual([]);
	});

	test("a versioned instance replays a committed key before planning; an unknown former-owner role is refused", async () => {
		const fx = await fixture({
			versioned: true,
			replay: { status: "already_applied", sharingRevision: "5" },
		});
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g7",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "5" });
		expect(fx.applied).toEqual([]);
		const plain = await fixture({ owner: alice });
		expect(
			await plain.as.execute({
				kind: "transferOwnership",
				resource: f1,
				to: gina,
				formerOwnerRole: "ghost",
				idempotencyKey: "t2",
			} as never),
		).toMatchObject({ ok: false, code: "ROLE_NOT_ALLOWED" });
	});

	test("the effective inherited identity's fact expiry bounds a hand-out through the sealed planner", async () => {
		// The generic identity callback throws if consulted (see fixture):
		// only the fenced local identity — the inherited state's effective
		// principal — can supply this fact end, and it caps the grant term.
		const base = local(alice, [adminOfW1]);
		const bounded = {
			...base,
			principal: {
				...base.principal,
				authorizationFacts: [
					{
						type: "local",
						tenantId,
						subject: alice,
						values: { revision: "1" },
						expiresAt: Date.parse(NOW) + 3_600_000,
					},
				],
			},
		};
		const fx = await fixture({ actor: bounded });
		expect(
			await fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				expiresAt: new Date(Date.parse(NOW) + 2 * 3_600_000),
				idempotencyKey: "effective-fact-bound",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(fx.applied).toEqual([]);
	});

	test("the inherited state's evidence principal must be exactly the fenced projection", async () => {
		const fx = await fixture({ actor: local(alice, [managerOfF1]), foreignEvidence: true });
		await expect(
			fx.as.execute({
				kind: "grantRole",
				resource: f1,
				subject: gina,
				role: "viewer",
				idempotencyKey: "g4",
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "identity_unavailable" });
	});
});
