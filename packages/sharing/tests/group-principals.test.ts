import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	groupPrincipal,
	MAX_GROUP_PRINCIPALS,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "../src/index.js";
import { staticPageIdentity } from "./page-hooks.js";

const tenantId = "tenant_a";
const owner = { type: "user", id: "owner" } as const;
const alice = { type: "user", id: "alice" } as const;
const carol = { type: "user", id: "carol" } as const;
const design = { type: "team", id: "design" } as const;
const project = { type: "project", id: "brand_assets" } as const;

const policy = definePolicy({
	resources: { project: { actions: ["read", "update", "manage", "transfer"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage" },
			],
		},
		project_deny_update: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:update" }],
		},
		project_restricted_manager: {
			scope: "project",
			inherits: ["project_manager", "project_deny_update"],
			rules: [],
		},
	},
});

/** Alice belongs to `groups()`; teams resolve as group targets unless `flagGroups` is false. */
function setup(
	options: {
		readonly groups?: () => unknown;
		readonly group?: unknown;
		readonly flagGroups?: boolean;
		readonly facts?: () => readonly TransactionalAuthorizationFact[];
		readonly assignments?: readonly unknown[];
		readonly factFence?: (facts: readonly TransactionalAuthorizationFact[]) => boolean;
		readonly adapter?: (memory: ReturnType<typeof createMemorySharingAdapter>) => SharingAdapter;
	} = {},
) {
	// The fixture's facts are fixed per principal, so the fence only checks they are its own.
	const memory = createMemorySharingAdapter({
		revalidateAuthorizationFacts: ({ facts }) =>
			facts.every((fact) => fact.type.startsWith("test.") && fact.subject.id === alice.id) &&
			(options.factFence?.(facts) ?? true),
	});
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project, [], {}),
		owner,
		memberships: [{ subject: design, role: "editor" }],
	});
	const identity: TenantIdentityAdapter = staticPageIdentity({
		async resolvePrincipal({ subject }) {
			const base = {
				eligible: true,
				subject,
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
			};
			if (subject.type === "team")
				return {
					...base,
					...(options.flagGroups === false ? {} : { group: options.group ?? true }),
				} as unknown as TenantPrincipal;
			if (subject.id !== "alice") return base as TenantPrincipal;
			const groups = (options.groups ?? (() => [design]))();
			// Like withTeams(), every reported group carries one fact tagged with it unless a test
			// supplies its own facts, so group-authorized mutations are fenceable.
			const facts = options.facts
				? options.facts()
				: Array.isArray(groups)
					? groups
							.filter(
								(group): group is ResourceRef =>
									typeof group === "object" &&
									group !== null &&
									typeof (group as ResourceRef).type === "string" &&
									typeof (group as ResourceRef).id === "string",
							)
							.map((group) => ({
								type: "test.group-member",
								tenantId,
								subject,
								values: {},
								group: { type: group.type, id: group.id },
							}))
					: [];
			return {
				...base,
				groups,
				authorizationFacts: options.assignments
					? [...facts, { type: "test.subject", tenantId, subject, values: {} }]
					: facts,
				...(options.assignments ? { assignments: options.assignments } : {}),
			} as unknown as TenantPrincipal;
		},
		async matchesInvitationRecipient({ principal, recipient }) {
			return (
				recipient.type === "subject" &&
				(recipient.subject.id === principal.subject.id ||
					(principal.groups ?? []).some((group) => group.id === recipient.subject.id))
			);
		},
	});
	const adapter = options.adapter?.(memory) ?? memory;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						editor: "project_editor",
						manager: "project_manager",
						restricted: "project_restricted_manager",
						deny_only: "project_deny_update",
					},
					ownershipRole: "project_owner",
					actions: { read: "project:read", update: "project:update" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:transfer",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_OqiYWsJ6CCjiMPid3HslIXiahnTefpqkZZX8wAsG0boAws6Rb",
		),
	});
	return {
		memory,
		as: (actor: ResourceRef) => sharing.forTenant({ tenantId, actor }),
	};
}

describe("group principals in sharing", () => {
	test("groupPrincipal copies and freezes a well-formed reference", () => {
		const ref = groupPrincipal({ type: "team", id: "design", extra: 1 } as ResourceRef);
		expect<unknown>(ref).toEqual({ type: "team", id: "design" });
		expect(Object.isFrozen(ref)).toBe(true);
		expect(() => groupPrincipal({ type: "team", id: "" })).toThrow(TypeError);
	});

	test("a member inherits a group's membership, attributed to the group", async () => {
		const decision = await setup().as(alice).authorize({ resource: project, action: "update" });
		expect(decision.allowed).toBe(true);
		expect(decision.decision?.matched?.via).toEqual(design);
		const page = await setup()
			.as(alice)
			.listAccessible({ type: "project", action: "update", limit: 5 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual([project.id]);
	});

	test("malformed group lists make the principal unusable rather than dropping a group", async () => {
		const hole = [design];
		hole.length = 2;
		const unreadable = [
			Object.defineProperty({}, "id", {
				enumerable: true,
				get() {
					throw new Error("unreadable");
				},
			}),
		];
		for (const groups of [
			"design",
			[{ type: "", id: "design" }],
			[alice],
			hole,
			unreadable,
			Array.from({ length: MAX_GROUP_PRINCIPALS + 1 }, (_, index) => ({
				type: "team",
				id: `${index}`,
			})),
		]) {
			const decision = await setup({ groups: () => groups })
				.as(alice)
				.authorize({ resource: project, action: "read" });
			expect(decision).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		}
		const deduplicated = await setup({ groups: () => [design, design] })
			.as(alice)
			.authorize({ resource: project, action: "read" });
		expect(deduplicated.allowed).toBe(true);
	});

	test("a group never acts, and a malformed group flag is refused", async () => {
		await expect(
			setup().as(design).authorize({ resource: project, action: "read" }),
		).resolves.toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		const flagged = setup({ group: "yes" });
		await expect(
			flagged.as(owner).execute({
				kind: "grantRole",
				resource: project,
				subject: design,
				role: "manager",
				idempotencyKey: "malformed-flag",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("a group target with its own groups is refused, since groups never nest", async () => {
		const memory = createMemorySharingAdapter();
		const nested: TenantIdentityAdapter = {
			resolvePrincipal: async ({ subject }) =>
				({
					eligible: true,
					subject,
					tenantScope: { type: "workspace", id: tenantId },
					assignments: [],
					...(subject.type === "team"
						? { group: true, groups: [{ type: "team", id: "parent" }] }
						: {}),
				}) as TenantPrincipal,
			matchesInvitationRecipient: async () => false,
		};
		memory.seed({
			tenantId,
			resourceId: project.id,
			resource: trustedResource(project, [], {}),
			owner,
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { editor: "project_editor" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:transfer",
						},
						adapter: memory,
					},
				},
			}),
			identity: nested,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_OqiYWsJ6CCjiMPid3HslIXiahnTefpqkZZX8wAsG0boAws6Rb",
			),
		});
		await expect(
			sharing.forTenant({ tenantId, actor: owner }).execute({
				kind: "grantRole",
				resource: project,
				subject: design,
				role: "editor",
				idempotencyKey: "nested",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("ownership never moves to a group, in the module or the adapter", async () => {
		const flagged = setup();
		await expect(
			flagged.as(owner).execute({
				kind: "transferOwnership",
				resource: project,
				to: design as never,
				idempotencyKey: "to-group",
			}),
		).resolves.toMatchObject({ ok: false, code: "GROUP_CANNOT_OWN" });
		// An identity that forgets to flag the team still meets the adapter's own refusal.
		const unflagged = setup({ flagGroups: false });
		await expect(
			unflagged.as(owner).execute({
				kind: "transferOwnership",
				resource: project,
				to: design as never,
				idempotencyKey: "to-unflagged-group",
			}),
		).resolves.toMatchObject({ ok: false, code: "GROUP_CANNOT_OWN" });
		expect(() =>
			flagged.memory.seed({
				tenantId,
				resourceId: "team_owned",
				resource: trustedResource({ type: "project", id: "team_owned" }, [], {}),
				owner: design as never,
			}),
		).toThrow("cannot own");
	});

	test("an actor cannot change memberships or invite a group they belong to", async () => {
		const managed = setup({ groups: () => [design] });
		await managed.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "manager",
			idempotencyKey: "design-manager",
		});
		for (const command of [
			{ kind: "grantRole", subject: design, role: "editor" },
			{ kind: "changeRole", subject: design, role: "editor" },
			{
				kind: "issueInvitation",
				recipient: { type: "subject", subject: design },
				role: "editor",
				expiresAt: new Date(Date.now() + 60_000),
			},
		] as const) {
			await expect(
				managed.as(alice).execute({
					...command,
					resource: project,
					idempotencyKey: `self-${command.kind}`,
				} as never),
			).resolves.toMatchObject({ ok: false, code: "SELF_PROMOTION" });
		}
		await expect(
			managed.as(alice).execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "someone@example.test" },
				role: "manager",
				expiresAt: new Date(Date.now() + 60_000),
				idempotencyKey: "email-invite",
			}),
		).resolves.toMatchObject({ ok: true });
	});

	test("own-group checks do not expose a resource the actor cannot access", async () => {
		const fixture = setup();
		expect(
			await fixture.as(owner).execute({
				kind: "changeRole",
				resource: project,
				subject: design,
				role: "deny_only",
				idempotencyKey: "deny-only",
			}),
		).toMatchObject({ ok: true });
		for (const resource of [project, { ...project, id: "missing" }]) {
			for (const command of [
				{ kind: "changeRole", role: "editor" },
				{ kind: "revokeMember" },
			] as const) {
				expect(
					await fixture
						.as(alice)
						.execute({ ...command, resource, subject: design, idempotencyKey: command.kind }),
				).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			}
		}
	});

	test("an actor may un-share from their own group unless that removes a deny", async () => {
		const fixture = setup({ groups: () => [design] });
		await fixture.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "restricted",
			idempotencyKey: "design-restricted",
		});
		// The restricted role inherits a deny: removing it could raise Alice's own access.
		await expect(
			fixture.as(alice).execute({
				kind: "revokeMember",
				resource: project,
				subject: design,
				idempotencyKey: "alice-removes-deny",
			}),
		).resolves.toMatchObject({ ok: false, code: "SELF_PROMOTION" });
		await fixture.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "manager",
			idempotencyKey: "design-manager",
		});
		await expect(
			fixture.as(alice).execute({
				kind: "revokeMember",
				resource: project,
				subject: design,
				idempotencyKey: "alice-unshares",
			}),
		).resolves.toMatchObject({ ok: true });
		// Alice's manage permission came through Design, so it is gone now; a same-key retry must
		// still replay the committed revocation instead of reporting FORBIDDEN.
		await expect(
			fixture.as(alice).execute({
				kind: "revokeMember",
				resource: project,
				subject: design,
				idempotencyKey: "alice-unshares",
			}),
		).resolves.toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		// Reusing that key for a different command is not a replay, and Alice, with no access left,
		// is answered as for a missing resource.
		await expect(
			fixture.as(alice).execute({
				kind: "revokeMember",
				resource: project,
				subject: { type: "team", id: "marketing" },
				idempotencyKey: "alice-unshares",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		// With no membership left, the adapter answers as for any absent member.
		await expect(
			fixture.as(owner).execute({
				kind: "revokeMember",
				resource: project,
				subject: design,
				idempotencyKey: "already-gone",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("a group fact travels only when its group can affect the mutation", async () => {
		const seen: unknown[][] = [];
		const marketing = { type: "team", id: "marketing" } as const;
		const fact = (group?: ResourceRef): TransactionalAuthorizationFact => ({
			type: "test.fact",
			tenantId,
			subject: alice,
			values: {},
			...(group ? { group } : {}),
		});
		let facts: readonly TransactionalAuthorizationFact[] = [fact(design), fact(marketing), fact()];
		const fixture = setup({
			groups: () => [design, marketing],
			facts: () => facts,
			adapter: (memory) => ({
				...memory,
				applyMutation: (input) => {
					seen.push([...(input.requiredAuthorizationFacts ?? [])]);
					return memory.applyMutation(input);
				},
			}),
		});
		await fixture.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "manager",
			idempotencyKey: "design-manager",
		});
		seen.length = 0;
		const grant = () =>
			fixture.as(alice).execute({
				kind: "grantRole",
				resource: project,
				subject: carol,
				role: "manager",
				idempotencyKey: `alice-grants-${seen.length}`,
			});
		// Only Design holds a membership here, so Marketing's fact is not fenced.
		await grant();
		expect(seen[0]).toEqual([fact(design), fact()]);
		// A group fact for a group the principal does not report is malformed.
		facts = [fact({ type: "team", id: "elsewhere" })];
		await expect(grant()).resolves.toMatchObject({ ok: false, code: "FORBIDDEN" });
	});

	test("a relevant group reported without its own fact cannot authorize a mutation", async () => {
		// The identity adapter reports Design but supplies no fact tagged with it.
		const fixture = setup({ facts: () => [] });
		await fixture.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "manager",
			idempotencyKey: "design-manager",
		});
		const grant = await fixture.as(alice).execute({
			kind: "grantRole",
			resource: project,
			subject: carol,
			role: "manager",
			idempotencyKey: "alice-grants-unfenced",
		});
		expect(grant).toMatchObject({ ok: false, code: "FORBIDDEN" });
		// A subject fact alone does not fence the group either.
		const subjectOnly = setup({
			facts: () => [{ type: "test.subject", tenantId, subject: alice, values: {} }],
		});
		await subjectOnly.as(owner).execute({
			kind: "changeRole",
			resource: project,
			subject: design,
			role: "manager",
			idempotencyKey: "design-manager",
		});
		await expect(
			subjectOnly.as(alice).execute({
				kind: "grantRole",
				resource: project,
				subject: carol,
				role: "manager",
				idempotencyKey: "alice-grants-subject-fact",
			}),
		).resolves.toMatchObject({ ok: false, code: "FORBIDDEN" });
		const state = await fixture.memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships.map((membership) => membership.subject)).not.toContainEqual(carol);

		const marketing = { type: "team", id: "marketing" } as const;
		const invited = setup({ groups: () => [marketing], facts: () => [] });
		const issued = await invited.as(owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: marketing },
			role: "editor",
			expiresAt: new Date(Date.now() + 60_000),
			idempotencyKey: "invite-marketing",
		});
		await expect(
			invited.as(alice).execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.ok ? (issued.invitation?.token ?? "") : "",
				idempotencyKey: "accept-marketing-unfenced",
			}),
		).resolves.toMatchObject({ ok: false, code: "FORBIDDEN" });
	});

	test("listing includes a resource granted by an assignment to one of the subject's groups", async () => {
		const launch = { type: "project", id: "launch" } as const;
		const fixture = setup({
			assignments: [
				{
					subject: design,
					role: "project_editor",
					scope: { resource: launch, appliesTo: "self" },
				},
			],
		});
		fixture.memory.seed({
			tenantId,
			resourceId: launch.id,
			resource: trustedResource(launch, [], {}),
			owner,
		});
		const decision = await fixture.as(alice).authorize({ resource: launch, action: "read" });
		expect(decision.allowed).toBe(true);
		const page = await fixture
			.as(alice)
			.listAccessible({ type: "project", action: "read", limit: 10 });
		expect(page.resources.map(({ resource }) => resource.id)).toContain(launch.id);
	});

	test("a group that authorizes a mutation only through an assignment is still fenced", async () => {
		// Design holds no membership on Launch; it manages it only through Alice's assignment list.
		const launch = { type: "project", id: "launch" } as const;
		let designMember = true;
		const fixture = setup({
			assignments: [
				{
					subject: design,
					role: "project_manager",
					scope: { resource: launch, appliesTo: "self" },
				},
			],
			// The authoritative fence: Alice has just left Design.
			factFence: (facts) =>
				designMember ||
				!facts.some((fact) => fact.group !== undefined && fact.group.id === design.id),
		});
		fixture.memory.seed({
			tenantId,
			resourceId: launch.id,
			resource: trustedResource(launch, [], {}),
			owner,
		});
		designMember = false;
		const grant = await fixture.as(alice).execute({
			kind: "grantRole",
			resource: launch,
			subject: carol,
			role: "manager",
			idempotencyKey: "alice-grants-carol-on-launch",
		});
		expect(grant.ok).toBe(false);
		const state = await fixture.memory.readAccess({
			tenantId,
			resourceId: launch.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships).toEqual([]);
	});

	test("a group invitation is consumed on the group's behalf", async () => {
		const fixture = setup({ groups: () => [{ type: "team", id: "marketing" }] });
		const issued = await fixture.as(owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: { type: "team", id: "marketing" } },
			role: "editor",
			expiresAt: new Date(Date.now() + 60_000),
			idempotencyKey: "invite-marketing",
		});
		expect(issued.ok).toBe(true);
		const accepted = await fixture.as(alice).execute({
			kind: "acceptInvitation",
			resource: project,
			token: issued.ok ? (issued.invitation?.token ?? "") : "",
			idempotencyKey: "accept-marketing",
		});
		expect(accepted.ok).toBe(true);
		const state = await fixture.memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships.map((membership) => membership.subject)).toContainEqual({
			type: "team",
			id: "marketing",
		});
		expect(state?.memberships.map((membership) => membership.subject)).not.toContainEqual(alice);
		expect(fixture.memory.readAudit().at(-1)).toMatchObject({
			action: "invitation.consumed",
			actor: alice,
			subject: { type: "team", id: "marketing" },
		});
	});

	test("the memory adapter validates group types and names a missing fact fence once", async () => {
		expect(() => createMemorySharingAdapter({ groupSubjectTypes: "team" as never })).toThrow(
			"groupSubjectTypes",
		);
		const memory = createMemorySharingAdapter();
		memory.seed({
			tenantId,
			resourceId: project.id,
			resource: trustedResource(project, [], {}),
			owner,
		});
		const warnings: unknown[] = [];
		const original = console.warn;
		console.warn = (message: unknown) => warnings.push(message);
		try {
			for (const key of ["first", "second"]) {
				await expect(
					memory.applyMutation({
						tenantId,
						resourceId: project.id,
						expectedResourceVersion: "1",
						expectedSharingRevision: "1",
						actor: owner,
						requiredEligibleSubjects: [],
						requiredAuthorizationFacts: [
							{ type: "rolebook.teams.team-member.v1", tenantId, subject: owner, values: {} },
						],
						mutation: { kind: "grantRole", subject: carol, role: "editor" },
						audit: {
							id: key,
							tenantId,
							resourceType: "project",
							resourceId: project.id,
							actor: owner,
							action: "member.granted",
							occurredAt: new Date(),
							idempotencyKey: key,
						},
						idempotencyKey: key,
						idempotencyFingerprint: key,
					}),
				).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
			}
		} finally {
			console.warn = original;
		}
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0])).toContain("revalidateAuthorizationFacts is not configured");
		expect(String(warnings[0])).toContain("rolebook.teams.team-member.v1");
		expect(String(warnings[0])).not.toContain("createPostgresTeamFences");
	});

	test("the memory adapter rejects a malformed listing principal set", async () => {
		const memory = createMemorySharingAdapter();
		for (const principals of [[], [{ type: "", id: "x" }], "alice"]) {
			await expect(
				memory.listCandidates({
					tenantId,
					principals: principals as never,
					includeAllTenantResources: false,
					resourceIds: [],
					limit: 1,
				}),
			).rejects.toBeInstanceOf(RangeError);
		}
		await expect(
			setup().as(carol).listAccessible({ type: "project", action: "read", limit: 5 }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});
});
