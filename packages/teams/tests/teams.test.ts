import { describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import {
	createMemorySharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	encodeTeamSet,
	MAX_TEAMS_PER_SUBJECT,
	principalSet,
	resolveTeams,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	TeamDirectoryError,
	type TeamRegistry,
	teamRefsFromIds,
	withTeams,
} from "../src/index.js";
import { createPostgresTeamFences } from "../src/sql.js";
import {
	baseIdentity,
	MemoryTeams,
	memoryTeamsFactory,
	owner,
	policy,
	projectSnapshot,
	sharingFor,
	tenantA,
} from "./support.js";

const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const carol = { type: "user", id: "carol" } as const;
const design = { type: "team", id: "design" } as const;
const marketing = { type: "team", id: "marketing" } as const;
const brandAssets = { type: "project", id: "brand_assets" } as const;

function registry(teamsOf: (input: unknown) => unknown, exists = true): TeamRegistry {
	return {
		teamsOf: async (input) => teamsOf(input) as never,
		teamExists: async () => exists,
	};
}

describe("Brand Assets workflow", () => {
	test("share with the Design team as editors, remove Alice, keep her direct grant, explain the team", async () => {
		const fixture = memoryTeamsFactory().createWithTeams();
		fixture.seed(brandAssets.id);
		fixture.addTeamMember(design, alice);
		fixture.addTeamMember(design, bob);
		const asOwner = fixture.sharing.forTenant({ tenantId: tenantA, actor: owner });
		const asAlice = fixture.sharing.forTenant({ tenantId: tenantA, actor: alice });
		const asBob = fixture.sharing.forTenant({ tenantId: tenantA, actor: bob });

		await expect(
			asOwner.execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: design,
				role: "editor",
				idempotencyKey: "share-brand-assets-with-design",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		await expect(
			asOwner.execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: alice,
				role: "viewer",
				idempotencyKey: "alice-direct-viewer",
			}),
		).resolves.toMatchObject({ ok: true });

		for (const member of [asAlice, asBob]) {
			const decision = await member.authorize({ resource: brandAssets, action: "update" });
			expect(decision.allowed).toBe(true);
			expect(decision.decision?.matched).toEqual({
				effect: "allow",
				role: "project_editor",
				permission: "project:update",
				via: design,
			});
		}

		// explain() over the same facts shows the team as the source of the editor rule.
		const teams = await fixture.teams.teamsOf({ tenantId: tenantA, subject: alice });
		const state = await fixture.adapter.readAccess({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			requiredEligibleSubjects: [alice],
			requestingPrincipals: principalSet({ subject: alice, teams }).requestingPrincipals,
		});
		const explanation = createAuthorizer(policy)
			.bind({
				subject: alice,
				principals: principalSet({ subject: alice, teams }).principals,
				assignments: (state?.memberships ?? []).map((membership) => ({
					subject: membership.subject,
					role: membership.role === "editor" ? "project_editor" : "project_viewer",
					scope: { resource: brandAssets, appliesTo: "self" as const },
				})),
			})
			.explain({ permission: "project:update", resource: projectSnapshot(brandAssets.id) });
		expect(explanation.matched?.via).toEqual(design);
		expect(explanation.trace.find((entry) => entry.outcome === "matched")?.via).toEqual(design);

		fixture.removeTeamMember(design, alice);
		const afterRemoval = await asAlice.authorize({ resource: brandAssets, action: "update" });
		expect(afterRemoval).toMatchObject({ allowed: false, code: "FORBIDDEN" });
		const direct = await asAlice.authorize({ resource: brandAssets, action: "read" });
		expect(direct.allowed).toBe(true);
		expect(direct.decision?.matched?.via).toBeUndefined();
		await expect(
			asBob.authorize({ resource: brandAssets, action: "update" }),
		).resolves.toMatchObject({ allowed: true });
		await expect(
			asAlice.listAccessible({ type: "project", action: "update", limit: 10 }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});
});

describe("team directory validation", () => {
	test("teamRefsFromIds deduplicates, freezes, brands, and fails closed", () => {
		const teams = teamRefsFromIds(["b", "a", "b"]);
		expect<unknown>(teams).toEqual([
			{ type: "team", id: "b" },
			{ type: "team", id: "a" },
		]);
		expect(Object.isFrozen(teams)).toBe(true);
		expect(Object.isFrozen(teams[0])).toBe(true);
		expect(() => teamRefsFromIds([""])).toThrow(TeamDirectoryError);
		expect(() => teamRefsFromIds([42])).toThrow("malformed ID");
		const many = Array.from({ length: MAX_TEAMS_PER_SUBJECT + 1 }, (_, index) => `t${index}`);
		expect(() => teamRefsFromIds(many)).toThrow(
			expect.objectContaining({ code: "TOO_MANY_TEAMS" }),
		);
		expect(teamRefsFromIds(many.slice(0, MAX_TEAMS_PER_SUBJECT))).toHaveLength(64);
	});

	test("resolveTeams validates any directory's answer", async () => {
		const input = { tenantId: tenantA, subject: alice };
		expect<unknown>(
			await resolveTeams(
				registry(() => [design, design]),
				input,
			),
		).toEqual([design]);
		for (const answer of [
			"design",
			[{ type: "group", id: "design" }],
			[{ type: "team", id: "" }],
			[alice],
			// oxlint-disable-next-line no-sparse-arrays -- holes must be rejected
			[design, , design],
			[
				Object.defineProperty({}, "type", {
					enumerable: true,
					get() {
						throw new Error("unreadable");
					},
				}),
			],
		]) {
			await expect(
				resolveTeams(
					registry(() => answer),
					input,
				),
			).rejects.toBeInstanceOf(TeamDirectoryError);
		}
		const sameAsSubject = { type: "team", id: "same" };
		await expect(
			resolveTeams(
				registry(() => [sameAsSubject]),
				{ tenantId: tenantA, subject: sameAsSubject },
			),
		).rejects.toThrow("malformed");
		let seen: unknown;
		await resolveTeams(
			registry((value) => {
				seen = value;
				return [];
			}),
			{ tenantId: tenantA, subject: { type: "user", id: "alice", attributes: { x: 1 } } as never },
		);
		expect(seen).toEqual({ tenantId: tenantA, subject: alice });
		expect(Object.isFrozen(seen)).toBe(true);
	});

	test("principalSet builds the bind and read principal sets and rejects invalid teams", () => {
		const set = principalSet({ subject: alice, teams: [design] });
		expect<unknown>(set.principals).toEqual([design]);
		expect(set.requestingPrincipals).toEqual([alice, design]);
		expect(Object.isFrozen(set.requestingPrincipals)).toBe(true);
		expect(() => principalSet({ subject: { type: "", id: "x" }, teams: [] })).toThrow(TypeError);
		expect(() => principalSet({ subject: alice, teams: [alice] })).toThrow("own subject");
		expect(() => principalSet({ subject: alice, teams: [design, design] })).toThrow("repeat");
		expect(() =>
			principalSet({
				subject: alice,
				teams: Array.from({ length: 65 }, (_, index) => ({ type: "team", id: `t${index}` })),
			}),
		).toThrow(RangeError);
	});

	test("ROLEBOOK-102: principalSet is linear and refuses an oversized list at its 65th team", () => {
		// Exactly the cap is accepted, with every team distinct.
		const cap = Array.from({ length: 64 }, (_, index) => ({ type: "team", id: `t${index}` }));
		expect(principalSet({ subject: alice, teams: cap }).principals).toHaveLength(64);
		// Pairs that would collide under a naive "type:id" key stay distinct.
		expect(
			principalSet({
				subject: alice,
				teams: [
					{ type: "team", id: "a:b" },
					{ type: "team:a", id: "b" },
				],
			}).principals,
		).toHaveLength(2);
		// 40,000 refs throw at once, reading no more than the first 65 entries.
		let read = 0;
		const huge = new Proxy(
			Array.from({ length: 40_000 }, (_, index) => ({ type: "team", id: `t${index}` })),
			{
				get(target, key, receiver) {
					if (typeof key === "string" && /^[0-9]+$/.test(key)) read += 1;
					return Reflect.get(target, key, receiver);
				},
			},
		);
		const started = performance.now();
		expect(() => principalSet({ subject: alice, teams: huge })).toThrow(RangeError);
		// The read count is the proof; the wall-clock bound (well above the ~0.1 ms it takes, and
		// far below the seconds the quadratic scan took) only guards against a gross regression.
		expect(performance.now() - started).toBeLessThan(50);
		expect(read).toBe(65);
		// A duplicate within the cap is still a repeat, found without a quadratic scan.
		const repeated = [...cap.slice(0, 63), { type: "team", id: "t0" }];
		expect(() => principalSet({ subject: alice, teams: repeated })).toThrow("repeat");
	});
});

describe("withTeams identity", () => {
	test("rejects invalid configuration", () => {
		const teams = new MemoryTeams();
		expect(() => withTeams(baseIdentity, { teams, teamType: "" })).toThrow("teamType");
		expect(() => withTeams(baseIdentity, { teams, workspaceResourceType: "" })).toThrow(
			"workspaceResourceType",
		);
		expect(() => withTeams(baseIdentity, { teams, authorizationFactType: "" })).toThrow(
			"authorizationFactType",
		);
		expect(() => withTeams(baseIdentity, { teams, teamSetFactType: "" })).toThrow(
			"teamSetFactType",
		);
		expect(() =>
			withTeams(baseIdentity, { teams, teamSetFactType: TEAM_MEMBERSHIP_AUTHORIZATION_FACT }),
		).toThrow("must differ");
	});

	test("encodes a team set canonically: distinct IDs in code-unit order, as JSON", () => {
		expect(encodeTeamSet([])).toBe("[]");
		expect(encodeTeamSet(["marketing", "design", "Design", "marketing"])).toBe(
			'["Design","design","marketing"]',
		);
		expect(encodeTeamSet(["b", "a"])).toBe(encodeTeamSet(["a", "b"]));
	});

	test("adds current teams, one fenced fact per team, and one team-set fact to an eligible individual", async () => {
		const teams = new MemoryTeams();
		teams.add(marketing, alice);
		teams.add(design, alice);
		const identity = withTeams(baseIdentity, { teams });
		const principal = await identity.resolvePrincipal({ tenantId: tenantA, subject: alice });
		expect(principal.groups).toEqual([design, marketing]);
		expect(principal.authorizationFacts).toEqual([
			{
				type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: alice,
				values: { teamType: "team", teamId: "design" },
				group: design,
			},
			{
				type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: alice,
				values: { teamType: "team", teamId: "marketing" },
				group: marketing,
			},
			{
				type: TEAM_SET_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: alice,
				values: { teamType: "team", teamIds: '["design","marketing"]' },
			},
		]);
		expect(Object.isFrozen(principal.authorizationFacts?.at(-1)?.values)).toBe(true);
		// With no teams, the empty set still travels: a team joined later cannot go unnoticed.
		const lonely = await identity.resolvePrincipal({ tenantId: tenantA, subject: carol });
		expect(lonely.groups).toBeUndefined();
		expect(lonely.authorizationFacts).toEqual([
			{
				type: TEAM_SET_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: carol,
				values: { teamType: "team", teamIds: "[]" },
			},
		]);
		expect(lonely.authorizationFacts?.[0]).not.toHaveProperty("group");
		const custom = await withTeams(baseIdentity, {
			teams,
			teamSetFactType: "app.team-set",
		}).resolvePrincipal({ tenantId: tenantA, subject: carol });
		expect(custom.authorizationFacts?.map((fact) => fact.type)).toEqual(["app.team-set"]);
		const ineligible = await identity.resolvePrincipal({ tenantId: "tenant_b", subject: alice });
		expect(ineligible.eligible).toBe(false);
		expect(ineligible.groups).toBeUndefined();
	});

	test("a team-wrapped assignment expires during the final mutation check and cannot authorize a later read", async () => {
		const deadline = 2_000_000_000_000;
		let now = deadline - 1;
		const clock = { now: () => new Date(now) };
		let checked = false;
		const adapter = createMemorySharingAdapter({
			clock,
			fenceEligibleSubjects: () => true,
			revalidateAuthorizationFacts: () => {
				checked = true;
				now = deadline;
				return true;
			},
		});
		adapter.seed({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			resource: projectSnapshot(brandAssets.id),
			owner,
			memberships: [{ subject: bob, role: "viewer" }],
		});
		const identity = withTeams(
			{
				...baseIdentity,
				async resolvePrincipal(input) {
					const base = await baseIdentity.resolvePrincipal(input);
					if (input.subject.id !== alice.id) return base;
					return {
						...base,
						eligible: true,
						assignments: [
							{
								subject: alice,
								role: "project_manager",
								scope: { resource: brandAssets, appliesTo: "self" as const },
							},
						],
						assignmentExpiries: [deadline],
						authorizationFacts: [
							{ type: "base", tenantId: tenantA, subject: alice, values: { role: "manager" } },
						],
					};
				},
			},
			{ teams: new MemoryTeams() },
		);
		const tenant = sharingFor(adapter, identity, clock).forTenant({
			tenantId: tenantA,
			actor: alice,
		});
		const request = { resource: brandAssets, action: "read" };
		expect((await tenant.authorize(request)).allowed).toBe(true);
		const result = await tenant.execute({
			kind: "revokeMember",
			resource: brandAssets,
			subject: bob,
			idempotencyKey: "revoke-at-assignment-expiry",
		});
		expect(checked).toBe(true);
		expect(result.ok).toBe(false);
		expect(adapter.readAudit()).toHaveLength(1);
		expect((await tenant.authorize(request)).allowed).toBe(false);
	});

	test("keeps base facts and attributes, and refuses unfenced base assignments", async () => {
		const teams = new MemoryTeams();
		teams.add(design, alice);
		const assignment = {
			subject: alice,
			role: "workspace_reader",
			scope: { resource: { type: "workspace", id: tenantA }, appliesTo: "self" as const },
		};
		const fact = { type: "base", tenantId: tenantA, subject: alice, values: { role: "x" } };
		const base = (principal: Partial<TenantPrincipal>): TenantIdentityAdapter => ({
			resolvePrincipal: async () =>
				({
					eligible: true,
					subject: alice,
					tenantScope: { type: "workspace", id: tenantA },
					assignments: [],
					...principal,
				}) as TenantPrincipal,
			matchesInvitationRecipient: async () => true,
		});
		for (const directory of [teams, new MemoryTeams()]) {
			const resolved = await withTeams(
				base({
					assignments: [assignment, { ...assignment, role: "workspace_editor" }],
					assignmentExpiries: [2_000_000_000_000, null],
					authorizationFacts: [fact],
				}),
				{ teams: directory },
			).resolvePrincipal({ tenantId: tenantA, subject: alice });
			expect(resolved.assignmentExpiries).toEqual([2_000_000_000_000, null]);
		}
		const withFacts = await withTeams(
			base({ assignments: [assignment], authorizationFacts: [fact], attributes: { name: "A" } }),
			{ teams },
		).resolvePrincipal({ tenantId: tenantA, subject: alice });
		expect(withFacts.authorizationFacts?.map((entry) => entry.type)).toEqual([
			"base",
			TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
			TEAM_SET_AUTHORIZATION_FACT,
		]);
		expect(withFacts.attributes).toEqual({ name: "A" });
		const unfenced = await withTeams(base({ assignments: [assignment] }), {
			teams,
		}).resolvePrincipal({ tenantId: tenantA, subject: alice });
		expect(unfenced.eligible).toBe(false);
		// The subject-scoped team-set fact never stands in for the base adapter's own fact, even for
		// a subject with no teams, whose only fact would otherwise be the team set.
		teams.remove(design, alice);
		const teamless = await withTeams(base({ assignments: [assignment] }), {
			teams,
		}).resolvePrincipal({ tenantId: tenantA, subject: alice });
		expect(teamless.eligible).toBe(false);
		expect(teamless.authorizationFacts).toBeUndefined();
		teams.add(design, alice);
		// Group facts fence group memberships, not the subject's own assignments.
		const groupFactsOnly = await withTeams(
			base({
				assignments: [assignment],
				authorizationFacts: [{ ...fact, group: { type: "team", id: "elsewhere" } }],
			}),
			{ teams },
		).resolvePrincipal({ tenantId: tenantA, subject: alice });
		expect(groupFactsOnly.eligible).toBe(false);
	});

	test("keeps groups the base identity reports and still bounds the merged list", async () => {
		const teams = new MemoryTeams();
		teams.add(design, alice);
		const project = { type: "project_group", id: "launch" };
		const base = (groups: readonly { type: string; id: string }[]): TenantIdentityAdapter => ({
			resolvePrincipal: async () =>
				({
					eligible: true,
					subject: alice,
					tenantScope: { type: "workspace", id: tenantA },
					assignments: [],
					groups,
				}) as TenantPrincipal,
			matchesInvitationRecipient: async () => true,
		});
		const merged = await withTeams(base([project, design]), { teams }).resolvePrincipal({
			tenantId: tenantA,
			subject: alice,
		});
		expect(merged.groups).toEqual([project, design]);
		const crowded = Array.from({ length: 64 }, (_, index) => ({ type: "group", id: `g${index}` }));
		await expect(
			withTeams(base(crowded), { teams }).resolvePrincipal({ tenantId: tenantA, subject: alice }),
		).rejects.toThrow(expect.objectContaining({ code: "TOO_MANY_TEAMS" }));
	});

	test("resolves a team subject as a group principal by tenant existence", async () => {
		const identity = withTeams(baseIdentity, { teams: new MemoryTeams() });
		const team = await identity.resolvePrincipal({ tenantId: tenantA, subject: design });
		expect(team).toMatchObject({ eligible: true, group: true, subject: design, assignments: [] });
		const foreign = await identity.resolvePrincipal({
			tenantId: tenantA,
			subject: { type: "team", id: "research" },
		});
		expect(foreign.eligible).toBe(false);
		const malformed = await identity.resolvePrincipal({
			tenantId: tenantA,
			subject: { type: "team", id: "" },
		});
		expect(malformed.eligible).toBe(false);
	});

	test("matches a team invitation only for a current tenant and team member", async () => {
		const teams = new MemoryTeams();
		teams.add(design, alice);
		const identity = withTeams(baseIdentity, { teams });
		const principal = await identity.resolvePrincipal({ tenantId: tenantA, subject: alice });
		const recipient = { type: "subject" as const, subject: design };
		await expect(
			identity.matchesInvitationRecipient({ tenantId: tenantA, principal, recipient }),
		).resolves.toBe(true);
		await expect(
			identity.matchesInvitationRecipient({
				tenantId: tenantA,
				principal,
				recipient: { type: "subject", subject: alice },
			}),
		).resolves.toBe(true);
		await expect(
			identity.matchesInvitationRecipient({
				tenantId: tenantA,
				principal: { ...principal, eligible: false },
				recipient,
			}),
		).resolves.toBe(false);
		await expect(
			identity.matchesInvitationRecipient({
				tenantId: tenantA,
				principal: { ...principal, group: true },
				recipient,
			}),
		).resolves.toBe(false);
		await expect(
			identity.matchesInvitationRecipient({ tenantId: "tenant_b", principal, recipient }),
		).resolves.toBe(false);
		teams.remove(design, alice);
		await expect(
			identity.matchesInvitationRecipient({ tenantId: tenantA, principal, recipient }),
		).resolves.toBe(false);
	});

	test("a failing directory fails the request closed", async () => {
		const identity = withTeams(baseIdentity, {
			teams: registry(() => [{ type: "team", id: "" }]),
		});
		await expect(
			identity.resolvePrincipal({ tenantId: tenantA, subject: alice }),
		).rejects.toBeInstanceOf(TeamDirectoryError);
		const fixture = memoryTeamsFactory().createWithTeams();
		fixture.seed(brandAssets.id);
		const sharing = (await import("./support.js")).sharingFor(fixture.adapter, identity);
		await expect(
			sharing
				.forTenant({ tenantId: tenantA, actor: alice })
				.authorize({ resource: brandAssets, action: "read" }),
		).rejects.toBeInstanceOf(TeamDirectoryError);
	});

	test("a nested wrapper passes a group principal through unchanged", async () => {
		const fixture = memoryTeamsFactory().createWithTeams();
		fixture.seed(brandAssets.id, [{ subject: design, role: "manager" }]);
		// The outer wrapper's squads would claim the Design team as a member of squad s1.
		const squads = registry(() => [{ type: "squad", id: "s1" }]);
		const nested = withTeams(withTeams(baseIdentity, { teams: fixture.teams }), {
			teams: squads,
			teamType: "squad",
		});
		const team = await nested.resolvePrincipal({ tenantId: tenantA, subject: design });
		expect(team).toMatchObject({ eligible: true, group: true, subject: design, assignments: [] });
		expect(team.groups).toBeUndefined();
		expect(team.authorizationFacts).toBeUndefined();
		const sharing = (await import("./support.js")).sharingFor(fixture.adapter, nested);
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: design }).execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "nested-team-acts",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("a team never acts", async () => {
		const fixture = memoryTeamsFactory().createWithTeams();
		fixture.seed(brandAssets.id, [{ subject: design, role: "manager" }]);
		const asTeam = fixture.sharing.forTenant({ tenantId: tenantA, actor: design });
		await expect(asTeam.authorize({ resource: brandAssets, action: "read" })).resolves.toEqual({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		await expect(
			asTeam.execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "team-acts",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		await expect(
			asTeam.listAccessible({ type: "project", action: "read", limit: 5 }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});

	test("a membership mutation authorized through a team fails when the fact fence rejects it", async () => {
		const fixture = memoryTeamsFactory().createWithTeams();
		fixture.seed(brandAssets.id, [{ subject: design, role: "manager" }]);
		fixture.addTeamMember(design, alice);
		const original = fixture.adapter.applyMutation;
		// Alice leaves the team after her preflight and before the storage transaction.
		const adapter = {
			...fixture.adapter,
			applyMutation: async (input: Parameters<typeof original>[0]) => {
				fixture.removeTeamMember(design, alice);
				return original(input);
			},
		};
		const sharing = (await import("./support.js")).sharingFor(
			adapter,
			withTeams(baseIdentity, { teams: fixture.teams }),
		);
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "alice-grants-carol",
			}),
		).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});
});

describe("createPostgresTeamFences without an inner fact fence", () => {
	test("refuses non-team facts and warns once about the missing fence", async () => {
		const warnings: string[] = [];
		const fences = createPostgresTeamFences({
			eligibility: async () => true,
			warn: (message) => {
				warnings.push(message);
			},
		});
		const executor = {
			async query(): Promise<never> {
				throw new Error("a non-team fact must not reach the database");
			},
			async transaction(): Promise<never> {
				throw new Error("a non-team fact must not open a transaction");
			},
		};
		const input = {
			executor,
			tenantId: tenantA,
			facts: [
				{ type: "workspace.role", tenantId: tenantA, subject: alice, values: { role: "admin" } },
			],
		};
		expect(await fences.revalidateAuthorizationFacts(input)).toBe(false);
		expect(await fences.revalidateAuthorizationFacts(input)).toBe(false);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("workspace.role");
		expect(warnings[0]).toContain("authorizationFacts");
	});
});
