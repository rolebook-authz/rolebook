import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import type { SharingAdapter, TenantIdentityAdapter } from "@rolebook/sharing";
import {
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import { betterAuthTeamTables } from "../src/better-auth.js";
import {
	MAX_TEAMS_PER_SUBJECT,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	TeamDirectoryError,
	withTeams,
} from "../src/index.js";
import {
	createPostgresTeamFences,
	createSqlTeamDirectory,
	DEFAULT_SQL_TEAM_TABLES,
} from "../src/sql.js";
import { expectMemberIdBoundaries } from "./members-of-world.js";
import {
	addTeamMemberSql,
	baseIdentity,
	createTeamSchema,
	individuals,
	owner,
	pgliteDatabases,
	pgliteExecutor,
	postgresTeamsStack,
	projectDescriptorIn,
	removeTeamMemberSql,
	seedProjectSql,
	sharingFor,
	sqlTablesIn,
	type TeamStore,
	tenantA,
	tenantB,
} from "./support.js";

const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const carol = { type: "user", id: "carol" } as const;
const design = { type: "team", id: "design" } as const;
const marketing = { type: "team", id: "marketing" } as const;
const brandAssets = { type: "project", id: "brand_assets" } as const;

// Every test opens its own PGlite database. Closing them after each test, not once at the end,
// keeps the file inside the memory of a GitHub-hosted runner: left open, the databases of this
// file alone pass 10 GB resident.
async function closePgliteDatabases(): Promise<void> {
	await Promise.all(pgliteDatabases.splice(0).map((database) => database.close()));
}

afterEach(closePgliteDatabases);
afterAll(closePgliteDatabases);

async function database(store: TeamStore): Promise<PGlite> {
	const created = new PGlite();
	pgliteDatabases.push(created);
	await createTeamSchema(created, store);
	return created;
}

test("membersOf checks nullable IDs outside the page for only the requested team", async () => {
	const db = await database("sql");
	await db.exec(
		"ALTER TABLE app.team_member DROP CONSTRAINT team_member_pkey, ALTER COLUMN user_id DROP NOT NULL",
	);
	const directory = postgresTeamsStack(db, "sql").directory;
	await db.query(
		"INSERT INTO app.team_member VALUES ($1, 'design', 'alice'), ($1, 'marketing', NULL), ($2, 'research', NULL)",
		[tenantA, tenantB],
	);
	const input = { tenantId: tenantA, group: design, limit: 1 };
	expect((await directory.membersOf(input)).members).toEqual([alice]);
	await db.query("INSERT INTO app.team_member VALUES ($1, 'design', NULL)", [tenantA]);
	for (const page of [input, { ...input, cursor: "alice" }])
		await expect(directory.membersOf(page)).rejects.toMatchObject({ code: "TEAM_RECORD_INVALID" });
});

async function grantDirect(
	db: PGlite,
	resourceId: string,
	subject: { readonly type: string; readonly id: string },
	role: string,
): Promise<void> {
	await db.query(
		`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, now(), 'user', 'team_owner')`,
		[tenantA, resourceId, subject.type, subject.id, role],
	);
}

/** The team-set fact `withTeams()` attaches for `subject`, with `teamIds` already encoded. */
function teamSetFact(
	subject: { readonly type: string; readonly id: string },
	teamIds: string,
	tenantId = tenantA,
) {
	return {
		type: TEAM_SET_AUTHORIZATION_FACT,
		tenantId,
		subject,
		values: { teamType: "team", teamIds },
	};
}

/** Run `interleave` once, just before the adapter's mutation transaction starts. */
function interleaveBeforeMutation(adapter: SharingAdapter, interleave: () => Promise<void>) {
	let pending = true;
	return {
		...adapter,
		async applyMutation(input: Parameters<SharingAdapter["applyMutation"]>[0]) {
			if (pending) {
				pending = false;
				await interleave();
			}
			return adapter.applyMutation(input);
		},
	} satisfies SharingAdapter;
}

for (const store of ["sql", "better-auth"] as const) {
	describe(`PGlite teams with the ${store} directory`, () => {
		test("membersOf checks UTF-16 boundaries with standard_conforming_strings off", async () => {
			const db = await database(store);
			await db.exec("SET standard_conforming_strings = off");
			await expectMemberIdBoundaries(db, postgresTeamsStack(db, store).directory, store);
		});

		test("a duplicated team-membership row is one membership for reads and fenced mutations", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, design, "manager");
			await addTeamMemberSql(db, store, design, alice);
			// Better Auth's teamMember has no unique (teamId, userId) constraint, so the same pair can
			// appear twice. The SQL store's primary key forbids it, so only Better Auth is exercised.
			if (store === "better-auth")
				await db.query(
					`INSERT INTO app."teamMember" ("id", "teamId", "userId") VALUES ('dup', $1, $2)`,
					[design.id, alice.id],
				);
			const asAlice = stack.sharing.forTenant({ tenantId: tenantA, actor: alice });
			await expect(
				asAlice.authorize({ resource: brandAssets, action: "update" }),
			).resolves.toMatchObject({ allowed: true });
			await expect(
				asAlice.execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "viewer",
					idempotencyKey: "alice-grants-carol-duplicate",
				}),
			).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		});

		test("a removal from the team that commits before a team-authorized mutation closes it", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, design, "manager");
			await addTeamMemberSql(db, store, design, alice);
			const racing = interleaveBeforeMutation(stack.adapter, () =>
				removeTeamMemberSql(db, store, design, alice),
			);
			const sharing = sharingFor(racing, stack.identity);
			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "viewer",
					idempotencyKey: "alice-grants-carol",
				}),
			).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
			await expect(
				stack.sharing
					.forTenant({ tenantId: tenantA, actor: carol })
					.authorize({ resource: brandAssets, action: "read" }),
			).resolves.toMatchObject({ allowed: false });
		});

		test("a permission change that commits first makes the team member's mutation retry and fail", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, design, "manager");
			await addTeamMemberSql(db, store, design, alice);
			const racing = interleaveBeforeMutation(stack.adapter, async () => {
				const demoted = await stack.sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
					kind: "changeRole",
					resource: brandAssets,
					subject: design,
					role: "viewer",
					idempotencyKey: "demote-design",
				});
				expect(demoted.ok).toBe(true);
			});
			const sharing = sharingFor(racing, stack.identity);
			await expect(
				sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "viewer",
					idempotencyKey: "alice-grants-carol",
				}),
			).resolves.toMatchObject({ ok: false, code: "FORBIDDEN" });
		});

		test("a team deleted after the grant preflight fails the grant at the eligibility fence", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			const racing = interleaveBeforeMutation(stack.adapter, async () => {
				await db.query(
					store === "sql"
						? "DELETE FROM app.team WHERE id = $1"
						: `DELETE FROM app."team" WHERE "id" = $1`,
					[design.id],
				);
			});
			await expect(
				sharingFor(racing, stack.identity).forTenant({ tenantId: tenantA, actor: owner }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: design,
					role: "editor",
					idempotencyKey: "grant-deleted-team",
				}),
			).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		});

		test("candidate pages over several principals are complete and unique at limits 1, 2, and 128", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await addTeamMemberSql(db, store, design, alice);
			await addTeamMemberSql(db, store, marketing, alice);
			const reached: string[] = [];
			for (let index = 0; index < 40; index += 1) {
				const id = `asset_${String(index).padStart(3, "0")}`;
				await seedProjectSql(db, stack.adapter, id);
				const principals = [
					index % 2 === 0 ? alice : undefined,
					index % 3 === 0 ? design : undefined,
					index % 5 === 0 ? marketing : undefined,
				].filter((principal) => principal !== undefined);
				for (const principal of principals) await grantDirect(db, id, principal, "viewer");
				if (principals.length > 0) reached.push(id);
			}
			for (const limit of [1, 2, 128]) {
				const seen: string[] = [];
				let cursor: string | undefined;
				for (;;) {
					const page = await stack.adapter.listCandidates({
						tenantId: tenantA,
						principals: [alice, design, marketing],
						includeAllTenantResources: false,
						resourceIds: [],
						limit,
						...(cursor === undefined ? {} : { cursor }),
					});
					expect(page.candidates.length).toBeLessThanOrEqual(limit);
					seen.push(...page.candidates.map((candidate) => candidate.resourceId));
					if (page.exhausted) break;
					cursor = page.nextCursor;
				}
				expect(seen).toEqual(reached);
			}
			// Pairs are exact: (user, design) is not reached through (user, alice) and (team, design).
			await grantDirect(db, "asset_001", { type: "user", id: "design" }, "viewer");
			const crossed = await stack.adapter.listCandidates({
				tenantId: tenantA,
				principals: [alice, design],
				includeAllTenantResources: false,
				resourceIds: [],
				limit: 128,
			});
			expect(crossed.candidates.map((candidate) => candidate.resourceId)).not.toContain(
				"asset_001",
			);
		});

		test("teams are refused as owners at initialization and in the adapter", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await db.query("INSERT INTO app.project VALUES ($1, 'team_owned', '1')", [tenantA]);
			await expect(
				stack.adapter.initializeResource({
					tenantId: tenantA,
					resourceId: "team_owned",
					owner: design as never,
					actor: owner,
					occurredAt: new Date(),
				}),
			).resolves.toBe("group_owner");
			await expect(
				stack.adapter.readAccess({
					tenantId: tenantA,
					resourceId: "team_owned",
					requiredEligibleSubjects: [],
				}),
			).resolves.toBeUndefined();
		});

		test("team fences refuse team owners even when groupSubjectTypes misses the team type", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			const fence = stack.fences.lockEligibleSubjects;
			const eligible = { executor: stack.executor, tenantId: tenantA, subjects: [design] };
			await expect(fence(eligible)).resolves.toBe(true);
			await expect(fence({ ...eligible, ownerCandidates: [design] })).resolves.toBe(false);
			await expect(
				fence({ ...eligible, subjects: [owner], ownerCandidates: [owner] }),
			).resolves.toBe(true);

			// Misconfigured on purpose: the adapter's own group_owner backstop knows only "squad".
			const adapter = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource: projectDescriptorIn("app"),
				...stack.fences,
				groupSubjectTypes: ["squad"],
			});
			await db.query("INSERT INTO app.project VALUES ($1, 'team_owned', '1')", [tenantA]);
			await expect(
				adapter.initializeResource({
					tenantId: tenantA,
					resourceId: "team_owned",
					owner: design as never,
					actor: owner,
					occurredAt: new Date(),
				}),
			).resolves.toBe("identity_ineligible");
			const owners = await db.query<{ count: number }>(
				"SELECT count(*)::int AS count FROM project_rolebook_owner WHERE resource_id = 'team_owned'",
			);
			expect(owners.rows[0]?.count).toBe(0);

			await seedProjectSql(db, adapter, "owned");
			const before = await adapter.readAccess({
				tenantId: tenantA,
				resourceId: "owned",
				requiredEligibleSubjects: [],
			});
			await expect(
				adapter.applyMutation({
					tenantId: tenantA,
					resourceId: "owned",
					expectedResourceVersion: before?.resourceVersion ?? "",
					expectedSharingRevision: before?.sharingRevision ?? "",
					actor: owner,
					requiredEligibleSubjects: [owner, design],
					mutation: { kind: "transferOwnership", to: design },
					audit: {
						id: "transfer-to-team",
						tenantId: tenantA,
						resourceType: "project",
						resourceId: "owned",
						actor: owner,
						subject: design,
						action: "ownership.transferred",
						occurredAt: new Date(),
						idempotencyKey: "transfer-to-team",
					},
					idempotencyKey: "transfer-to-team",
					idempotencyFingerprint: "transfer-to-team",
				}),
			).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
			const after = await adapter.readAccess({
				tenantId: tenantA,
				resourceId: "owned",
				requiredEligibleSubjects: [],
			});
			expect(after?.ownership.subject).toEqual(owner);
			expect(after?.sharingRevision).toBe(before?.sharingRevision);
		});

		// Two fresh PGlite databases per store: 3-6 s in the local CI container, over the 5 s default.
		test("a move never retains a group owner, even with a fence that ignores ownerCandidates", async () => {
			for (const scenario of ["configured", "fence"] as const) {
				const db = await database(store);
				const stack = postgresTeamsStack(db, store);
				await seedProjectSql(db, stack.adapter, "moved");
				// Corrupted or legacy state: a team recorded as the owner.
				await db.query(
					"UPDATE project_rolebook_owner SET subject_type = 'team', subject_id = 'design' WHERE resource_id = 'moved'",
				);
				const adapter = createPostgresSharingAdapter({
					executor: pgliteExecutor(db),
					resource: projectDescriptorIn("app"),
					...(scenario === "configured"
						? // groupSubjectTypes names "team", so its own check refuses the owner first.
							{ lockEligibleSubjects: async () => true }
						: // groupSubjectTypes misses "team", so the team-aware fence must refuse it.
							{
								lockEligibleSubjects: stack.fences.lockEligibleSubjects,
								groupSubjectTypes: ["squad"],
							}),
				});
				let moved = false;
				const result = await adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(transaction, {
						fromTenantId: tenantA,
						toTenantId: tenantA,
						resourceId: "moved",
						expectedResourceVersion: "1",
						expectedSharingRevision: "0",
						resultingResourceVersion: "2",
						actor: owner,
						requiredEligibleSubjects: [],
						idempotencyKey: `move-${scenario}`,
						idempotencyFingerprint: `move-${scenario}`,
						occurredAt: new Date(),
						moveResource: async () => {
							moved = true;
							return "applied";
						},
					}),
				);
				expect(result).toBe("identity_ineligible");
				expect(moved).toBe(false);
			}
		}, 30_000);

		test("fences reject malformed team facts and delegate other facts", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await addTeamMemberSql(db, store, design, alice);
			const fence = stack.fences.revalidateAuthorizationFacts;
			// Tagged with the team its values name, as withTeams() emits it.
			const fact = (values: Record<string, string>, overrides: Record<string, unknown> = {}) => ({
				type: "rolebook.teams.team-member.v1",
				tenantId: tenantA,
				subject: alice,
				values,
				...(values.teamType && values.teamId
					? { group: { type: values.teamType, id: values.teamId } }
					: {}),
				...overrides,
			});
			// Membership facts travel with their subject's team set, as withTeams() emits them.
			const check = (facts: readonly ReturnType<typeof fact>[]) =>
				fence({
					executor: stack.executor,
					tenantId: tenantA,
					facts: [...facts, teamSetFact(alice, '["design"]')] as never,
				});
			await expect(check([fact({ teamType: "team", teamId: "design" })])).resolves.toBe(true);
			await expect(check([fact({ teamType: "team", teamId: "marketing" })])).resolves.toBe(false);
			await expect(check([fact({ teamType: "group", teamId: "design" })])).resolves.toBe(false);
			await expect(check([fact({ teamType: "team" })])).resolves.toBe(false);
			await expect(
				check([fact({ teamType: "team", teamId: "design" }, { tenantId: "tenant_b" })]),
			).resolves.toBe(false);
			await expect(
				check([fact({ teamType: "team", teamId: "design" }, { subject: design })]),
			).resolves.toBe(false);
			await expect(check([fact({}, { type: "workspace-role" })])).resolves.toBe(false);
			// The group tag must name exactly the team in the values, and must be present.
			await expect(
				check([fact({ teamType: "team", teamId: "design" }, { group: marketing })]),
			).resolves.toBe(false);
			await expect(
				check([fact({ teamType: "team", teamId: "design" }, { group: undefined })]),
			).resolves.toBe(false);
			await expect(
				check([
					fact({ teamType: "team", teamId: "design" }, { group: { type: "squad", id: "design" } }),
				]),
			).resolves.toBe(false);
			const eligibility = stack.fences.lockEligibleSubjects;
			await expect(
				eligibility({ executor: stack.executor, tenantId: tenantA, subjects: [design, alice] }),
			).resolves.toBe(true);
			await expect(
				eligibility({
					executor: stack.executor,
					tenantId: tenantA,
					subjects: [{ type: "team", id: "research" }],
				}),
			).resolves.toBe(false);
			await expect(
				eligibility({ executor: stack.executor, tenantId: tenantA, subjects: [design] }),
			).resolves.toBe(true);
			await expect(
				eligibility({
					executor: stack.executor,
					tenantId: tenantA,
					subjects: [{ type: "user", id: "stranger" }],
				}),
			).resolves.toBe(false);
		});

		test("the directory fails closed beyond the team bound", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			for (let index = 0; index < MAX_TEAMS_PER_SUBJECT + 1; index += 1) {
				const id = `bulk_${String(index).padStart(3, "0")}`;
				await db.query(
					store === "sql"
						? "INSERT INTO app.team VALUES ($1, $2)"
						: `INSERT INTO app."team" ("id", "name", "organizationId") VALUES ($2, $2, $1)`,
					[tenantA, id],
				);
				await addTeamMemberSql(db, store, { type: "team", id }, bob);
			}
			await expect(stack.directory.teamsOf({ tenantId: tenantA, subject: bob })).rejects.toThrow(
				TeamDirectoryError,
			);
			await expect(
				stack.directory.teamExists({ tenantId: tenantA, team: { type: "user", id: "design" } }),
			).resolves.toBe(false);
			await expect(
				sharingFor(stack.adapter, withTeams(baseIdentity, { teams: stack.directory }))
					.forTenant({ tenantId: tenantA, actor: bob })
					.authorize({ resource: brandAssets, action: "read" }),
			).rejects.toBeInstanceOf(TeamDirectoryError);
		});

		test("the directory answers no teams for a team and fails closed for an unknown subject type", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await addTeamMemberSql(db, store, design, alice);
			await expect(
				stack.directory.teamsOf({ tenantId: tenantA, subject: design }),
			).resolves.toEqual([]);
			// The application's individuals are "account"s, but the directory is configured for "user".
			const account = { type: "account", id: alice.id } as const;
			const unsupported = expect.objectContaining({ code: "UNSUPPORTED_SUBJECT_TYPE" });
			await expect(
				stack.directory.teamsOf({ tenantId: tenantA, subject: account }),
			).rejects.toThrow(unsupported);
			const accounts: TenantIdentityAdapter = {
				async resolvePrincipal(input) {
					return Object.freeze({
						eligible: input.tenantId === tenantA && input.subject.type === account.type,
						subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
						tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
						assignments: Object.freeze([]),
					});
				},
				matchesInvitationRecipient: async () => false,
			};
			const identity = withTeams(accounts, { teams: stack.directory });
			await expect(
				identity.resolvePrincipal({ tenantId: tenantA, subject: account }),
			).rejects.toThrow(unsupported);
			await expect(
				sharingFor(stack.adapter, identity)
					.forTenant({ tenantId: tenantA, actor: account })
					.authorize({ resource: brandAssets, action: "read" }),
			).rejects.toBeInstanceOf(TeamDirectoryError);
			// A directory whose individuals share the team type would answer [] for every individual.
			const tables = store === "sql" ? sqlTablesIn("app") : betterAuthTeamTables({ schema: "app" });
			expect(() =>
				createSqlTeamDirectory({
					executor: stack.executor,
					tables: { ...tables, subjectType: "team" },
				}),
			).toThrow(TypeError);
			expect(() =>
				createPostgresTeamFences({
					tables: { ...tables, subjectType: "squad", teamType: "squad" },
					eligibility: async () => true,
				}),
			).toThrow("subjectType");
		});
	});
}

/** Record what each `applyMutation` call sent and how the adapter answered. */
function recordMutations(adapter: SharingAdapter) {
	const sent: unknown[] = [];
	const outcomes: string[] = [];
	return {
		sent,
		outcomes,
		adapter: {
			...adapter,
			async applyMutation(input: Parameters<SharingAdapter["applyMutation"]>[0]) {
				sent.push(input.requiredAuthorizationFacts);
				const result = await adapter.applyMutation(input);
				outcomes.push(result.status);
				return result;
			},
		} satisfies SharingAdapter,
	};
}

async function memberRows(db: PGlite): Promise<readonly string[]> {
	const rows = await db.query<{ readonly member: string }>(
		"SELECT subject_type || ':' || subject_id || ':' || role AS member FROM project_rolebook_member ORDER BY 1",
	);
	return rows.rows.map((row) => row.member);
}

for (const store of ["sql", "better-auth"] as const) {
	describe(`PGlite team joins with the ${store} directory`, () => {
		/**
		 * Alice manages Brand Assets directly; Design holds the `blocked` role, which denies update,
		 * so a member of Design no longer covers `editor` and cannot hand it out.
		 */
		async function joinRace(options: { readonly alreadyIn?: boolean } = {}) {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, alice, "manager");
			await grantDirect(db, brandAssets.id, design, "blocked");
			if (options.alreadyIn) {
				// Marketing holds a membership too, so its membership fact travels with the team set.
				await grantDirect(db, brandAssets.id, marketing, "viewer");
				await addTeamMemberSql(db, store, marketing, alice);
			}
			// An administrator adds Alice to Design after her preflight, before her transaction.
			const recorded = recordMutations(
				interleaveBeforeMutation(stack.adapter, () => addTeamMemberSql(db, store, design, alice)),
			);
			const result = await sharingFor(recorded.adapter, stack.identity)
				.forTenant({ tenantId: tenantA, actor: alice })
				.execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "editor",
					idempotencyKey: "alice-grants-carol-editor",
				});
			return { db, stack, result, ...recorded };
		}

		test("a deny-carrying team joined after preflight by an actor with no teams restarts and refuses the mutation", async () => {
			const { db, result, sent, outcomes } = await joinRace();
			// The retry resolved Alice in Design, whose deny stops her handing out update.
			expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
			// With no teams, Alice sent only her empty team set, which the fence found changed.
			expect(sent[0]).toEqual([teamSetFact(alice, "[]")]);
			expect(outcomes).toEqual(["conflict"]);
			expect(await memberRows(db)).toEqual(["team:design:blocked", "user:alice:manager"]);
		});

		test("a deny-carrying team joined after preflight by an actor already in another team restarts and refuses the mutation", async () => {
			const { db, result, sent, outcomes } = await joinRace({ alreadyIn: true });
			expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(sent[0]).toEqual([
				{
					type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
					tenantId: tenantA,
					subject: alice,
					values: { teamType: "team", teamId: "marketing" },
					group: marketing,
				},
				teamSetFact(alice, '["marketing"]'),
			]);
			expect(outcomes).toEqual(["conflict"]);
			expect(await memberRows(db)).toEqual([
				"team:design:blocked",
				"team:marketing:viewer",
				"user:alice:manager",
			]);
		});

		test("a join that changes nothing the mutation needs only restarts it, and the retry applies", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, alice, "manager");
			const recorded = recordMutations(
				interleaveBeforeMutation(stack.adapter, () =>
					addTeamMemberSql(db, store, marketing, alice),
				),
			);
			await expect(
				sharingFor(recorded.adapter, stack.identity)
					.forTenant({ tenantId: tenantA, actor: alice })
					.execute({
						kind: "grantRole",
						resource: brandAssets,
						subject: carol,
						role: "editor",
						idempotencyKey: "alice-grants-carol-editor",
					}),
			).resolves.toMatchObject({ ok: true, code: "APPLIED" });
			expect(recorded.outcomes).toEqual(["conflict", "applied"]);
			expect(recorded.sent[1]).toEqual([teamSetFact(alice, '["marketing"]')]);
		});

		test("with retries exhausted by repeated joins, the mutation ends in CONFLICT and writes nothing", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, alice, "manager");
			const joins = ["design", "marketing", "j2", "j3", "j4", "j5"];
			for (const id of joins.slice(2))
				await db.query(
					store === "sql"
						? "INSERT INTO app.team VALUES ($1, $2)"
						: `INSERT INTO app."team" ("id", "name", "organizationId") VALUES ($2, $2, $1)`,
					[tenantA, id],
				);
			// Every attempt finds Alice in one more team than its preflight did.
			const joining = {
				...stack.adapter,
				async applyMutation(input: Parameters<SharingAdapter["applyMutation"]>[0]) {
					const next = joins.shift();
					if (next) await addTeamMemberSql(db, store, { type: "team", id: next }, alice);
					return stack.adapter.applyMutation(input);
				},
			} satisfies SharingAdapter;
			const recorded = recordMutations(joining);
			await expect(
				sharingFor(recorded.adapter, stack.identity)
					.forTenant({ tenantId: tenantA, actor: alice })
					.execute({
						kind: "grantRole",
						resource: brandAssets,
						subject: carol,
						role: "viewer",
						idempotencyKey: "alice-grants-carol-viewer",
					}),
			).resolves.toMatchObject({ ok: false, code: "CONFLICT" });
			// The default three retries: four attempts, each restarted by a newer join.
			expect(recorded.outcomes).toEqual(["conflict", "conflict", "conflict", "conflict"]);
			expect(await memberRows(db)).toEqual(["user:alice:manager"]);
		});

		test("the adapter answers a changed team set with conflict, not identity_ineligible, and writes nothing", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			const before = await stack.adapter.readAccess({
				tenantId: tenantA,
				resourceId: brandAssets.id,
				requiredEligibleSubjects: [],
			});
			const request = (teamIds: string) => ({
				tenantId: tenantA,
				resourceId: brandAssets.id,
				expectedResourceVersion: before?.resourceVersion ?? "",
				expectedSharingRevision: before?.sharingRevision ?? "",
				actor: alice,
				requiredEligibleSubjects: [alice, carol],
				requiredAuthorizationFacts: [teamSetFact(alice, teamIds)],
				mutation: { kind: "grantRole" as const, subject: carol, role: "viewer" },
				audit: {
					id: "alice-grants-carol",
					tenantId: tenantA,
					resourceType: "project",
					resourceId: brandAssets.id,
					actor: alice,
					subject: carol,
					action: "member.granted" as const,
					occurredAt: new Date("2026-01-02T00:00:00.000Z"),
					idempotencyKey: "alice-grants-carol",
				},
				idempotencyKey: "alice-grants-carol",
				idempotencyFingerprint: "alice-grants-carol",
			});
			await addTeamMemberSql(db, store, design, alice);
			const { executor } = stack;
			await expect(
				stack.fences.revalidateAuthorizationFacts({
					executor,
					tenantId: tenantA,
					facts: [teamSetFact(alice, "[]")],
				}),
			).resolves.toBe("conflict");
			await expect(stack.adapter.applyMutation(request("[]"))).resolves.toEqual({
				status: "conflict",
			});
			expect(await memberRows(db)).toEqual([]);
			const after = await stack.adapter.readAccess({
				tenantId: tenantA,
				resourceId: brandAssets.id,
				requiredEligibleSubjects: [],
			});
			expect(after?.sharingRevision).toBe(before?.sharingRevision);
			// The same key is not a replay: nothing of the conflicted attempt was recorded.
			await expect(stack.adapter.applyMutation(request('["design"]'))).resolves.toMatchObject({
				status: "applied",
			});
			expect(await memberRows(db)).toEqual(["user:carol:viewer"]);
		});

		test("team-membership facts without their subject's team-set fact are refused", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			await grantDirect(db, brandAssets.id, design, "manager");
			await addTeamMemberSql(db, store, design, alice);
			const membership = {
				type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: alice,
				values: { teamType: "team", teamId: design.id },
				group: design,
			};
			const check = (facts: readonly unknown[]) =>
				stack.fences.revalidateAuthorizationFacts({
					executor: stack.executor,
					tenantId: tenantA,
					facts: facts as never,
				});
			await expect(check([membership, teamSetFact(alice, '["design"]')])).resolves.toBe(true);
			await expect(check([membership])).resolves.toBe(false);
			// Another subject's team set does not cover Alice's memberships.
			await expect(check([membership, teamSetFact(bob, "[]")])).resolves.toBe(false);
			// A principal from an identity adapter that drops the team set (a stale or forged one) is
			// refused in the transaction even though Alice really is in Design.
			const stale: TenantIdentityAdapter = {
				async resolvePrincipal(input) {
					const principal = await stack.identity.resolvePrincipal(input);
					return {
						...principal,
						authorizationFacts: (principal.authorizationFacts ?? []).filter(
							(fact) => fact.type !== TEAM_SET_AUTHORIZATION_FACT,
						),
					};
				},
				matchesInvitationRecipient: stack.identity.matchesInvitationRecipient,
			};
			await expect(
				sharingFor(stack.adapter, stale).forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "viewer",
					idempotencyKey: "stale-principal",
				}),
			).resolves.toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
			expect(await memberRows(db)).toEqual(["team:design:manager"]);
			await expect(
				stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: carol,
					role: "viewer",
					idempotencyKey: "current-principal",
				}),
			).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		});

		test("the fence validates team-set facts and passes a delegated conflict through", async () => {
			const db = await database(store);
			const stack = postgresTeamsStack(db, store);
			await addTeamMemberSql(db, store, design, alice);
			const check = (facts: readonly unknown[], fences = stack.fences) =>
				fences.revalidateAuthorizationFacts({
					executor: stack.executor,
					tenantId: tenantA,
					facts: facts as never,
				});
			const valid = teamSetFact(alice, '["design"]');
			await expect(check([valid])).resolves.toBe(true);
			await expect(check([teamSetFact(carol, "[]")])).resolves.toBe(true);
			await expect(check([teamSetFact(carol, '["design"]')])).resolves.toBe("conflict");
			for (const malformed of [
				{ ...valid, tenantId: tenantB },
				{ ...valid, subject: { type: "account", id: alice.id } },
				{ ...valid, group: design },
				{ ...valid, values: { teamType: "squad", teamIds: '["design"]' } },
				{ ...valid, values: { teamType: "team" } },
				{ ...valid, values: { teamType: "team", teamIds: "design" } },
				{ ...valid, values: { teamType: "team", teamIds: '{"design":true}' } },
				{ ...valid, values: { teamType: "team", teamIds: '["design", "marketing"]' } },
				{ ...valid, values: { teamType: "team", teamIds: '["marketing","design"]' } },
				{ ...valid, values: { teamType: "team", teamIds: '["design","design"]' } },
				{ ...valid, values: { teamType: "team", teamIds: '[""]' } },
				{ ...valid, values: { teamType: "team", teamIds: "[7]" } },
				{
					...valid,
					values: {
						teamType: "team",
						teamIds: JSON.stringify(
							Array.from({ length: MAX_TEAMS_PER_SUBJECT + 1 }, (_, index) =>
								String(index).padStart(3, "0"),
							),
						),
					},
				},
			])
				await expect(check([malformed])).resolves.toBe(false);
			// A malformed fact fails closed even when another set has changed.
			await expect(
				check([teamSetFact(carol, '["design"]'), { ...valid, tenantId: tenantB }]),
			).resolves.toBe(false);

			const other = { type: "app.subject", tenantId: tenantA, subject: alice, values: {} };
			const eligibility = async () => true;
			const tables = store === "sql" ? sqlTablesIn("app") : betterAuthTeamTables({ schema: "app" });
			const delegating = (answer: unknown) =>
				createPostgresTeamFences({
					tables,
					eligibility,
					authorizationFacts: async () => answer as never,
				});
			await expect(check([valid, other], delegating(true))).resolves.toBe(true);
			await expect(check([valid, other], delegating("conflict"))).resolves.toBe("conflict");
			await expect(check([valid, other], delegating(false))).resolves.toBe(false);
			await expect(check([valid, other], delegating("true"))).resolves.toBe(false);
			// A refused delegated fact outranks a changed set: refusal, not a restart.
			await expect(
				check([teamSetFact(carol, '["design"]'), other], delegating(false)),
			).resolves.toBe(false);
			await expect(
				check([teamSetFact(carol, '["design"]'), other], delegating(true)),
			).resolves.toBe("conflict");

			// The team-set fact type is configurable, and must differ from the membership fact type.
			const custom = createPostgresTeamFences({
				tables,
				eligibility,
				teamSetFactType: "app.team-set",
			});
			await expect(check([{ ...valid, type: "app.team-set" }], custom)).resolves.toBe(true);
			await expect(check([valid], custom)).resolves.toBe(false);
			expect(() =>
				createPostgresTeamFences({
					tables,
					eligibility,
					teamSetFactType: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
				}),
			).toThrow("teamSetFactType");
		});
	});
}

const uuid = "6f1c2a3e-1b2c-4d5e-8f90-0123456789ab";

/** A team ID column type, the canonical text of the seeded team's ID, and other spellings of it. */
const idColumnCases: readonly {
	readonly store: TeamStore;
	readonly column: string;
	readonly id: string;
	readonly others: readonly string[];
}[] = [
	{ store: "sql", column: "text", id: "design", others: ["Design", "design "] },
	{
		store: "sql",
		column: "uuid",
		id: uuid,
		others: [uuid.toUpperCase(), `{${uuid}}`, uuid.replaceAll("-", ""), "not-a-uuid"],
	},
	{ store: "sql", column: "integer", id: "7", others: ["007", "+7", " 7 ", "seven"] },
	{ store: "sql", column: "citext", id: "Design", others: ["design", "DESIGN"] },
	{ store: "sql", column: "text COLLATE app.ci", id: "Design", others: ["design", "DESIGN"] },
	// Better Auth's ids are uuid with `generateId: "uuid"` and integer with `generateId: "serial"`.
	{ store: "better-auth", column: "uuid", id: uuid, others: [uuid.toUpperCase(), "not-a-uuid"] },
	{ store: "better-auth", column: "integer", id: "7", others: ["007", "+7"] },
];

/** The team schema with `column` as the type of every team ID column, and Alice in the team `id`. */
async function typedTeamDatabase(store: TeamStore, column: string, id: string): Promise<PGlite> {
	const db = new PGlite({ extensions: { citext } });
	pgliteDatabases.push(db);
	for (const statement of [
		"CREATE EXTENSION citext",
		"CREATE SCHEMA app",
		// A case-insensitive, nondeterministic collation: `::text` keeps it, so `=` still folds case.
		"CREATE COLLATION app.ci (provider = icu, locale = '@colStrength=secondary', deterministic = false)",
		"CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
		"CREATE TABLE app.member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))",
		...(store === "sql"
			? [
					`CREATE TABLE app.team (tenant_id text NOT NULL, id ${column} PRIMARY KEY, UNIQUE (tenant_id, id))`,
					`CREATE TABLE app.team_member (tenant_id text NOT NULL, team_id ${column} NOT NULL, user_id text NOT NULL, PRIMARY KEY (team_id, user_id), FOREIGN KEY (tenant_id, team_id) REFERENCES app.team (tenant_id, id) ON DELETE CASCADE)`,
				]
			: [
					`CREATE TABLE app."team" ("id" ${column} PRIMARY KEY, "name" text NOT NULL, "organizationId" text NOT NULL)`,
					`CREATE TABLE app."teamMember" ("id" text PRIMARY KEY, "teamId" ${column} NOT NULL REFERENCES app."team" ("id") ON DELETE CASCADE, "userId" text NOT NULL)`,
				]),
	])
		await db.query(statement);
	for (const migration of createResourceSharingMigrations(projectDescriptorIn("app")))
		await db.exec(migration.sql);
	for (const user of individuals)
		await db.query("INSERT INTO app.member VALUES ($1, $2)", [tenantA, user.id]);
	await db.query(
		store === "sql"
			? "INSERT INTO app.team VALUES ($1, $2)"
			: `INSERT INTO app."team" ("id", "name", "organizationId") VALUES ($2, 'Design', $1)`,
		[tenantA, id],
	);
	await addTeamMemberSql(db, store, { type: "team", id }, alice);
	return db;
}

describe("PGlite team IDs", () => {
	for (const { store, column, id, others } of idColumnCases) {
		test(`a ${column} team ID (${store}) is accepted only as the database's canonical text`, async () => {
			const db = await typedTeamDatabase(store, column, id);
			const stack = postgresTeamsStack(db, store);
			const team = { type: "team", id } as const;
			expect<unknown>(await stack.directory.teamsOf({ tenantId: tenantA, subject: alice })).toEqual(
				[team],
			);
			const fact = (teamId: string) => ({
				type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
				tenantId: tenantA,
				subject: alice,
				values: { teamType: "team", teamId },
				group: { type: "team", id: teamId },
			});
			for (const [spelling, accepted] of [
				[id, true],
				...others.map((other) => [other, false] as const),
			] as const) {
				const subject = { type: "team", id: spelling };
				const { executor } = stack;
				await expect(
					stack.directory.teamExists({ tenantId: tenantA, team: subject }),
				).resolves.toBe(accepted);
				await expect(
					stack.fences.lockEligibleSubjects({ executor, tenantId: tenantA, subjects: [subject] }),
				).resolves.toBe(accepted);
				await expect(
					stack.fences.revalidateAuthorizationFacts({
						executor,
						tenantId: tenantA,
						facts: [fact(spelling), teamSetFact(alice, JSON.stringify([id]))],
					}),
				).resolves.toBe(accepted);
			}

			// A deny granted under another spelling would be stored under it and never match the team
			// teamsOf() reports, so Alice's direct editor grant would still allow the update.
			await seedProjectSql(db, stack.adapter, brandAssets.id);
			const asOwner = stack.sharing.forTenant({ tenantId: tenantA, actor: owner });
			const asAlice = stack.sharing.forTenant({ tenantId: tenantA, actor: alice });
			const grant = (subject: { type: string; id: string }, role: string) =>
				asOwner.execute({
					kind: "grantRole",
					resource: brandAssets,
					subject,
					role,
					idempotencyKey: `${subject.type}:${subject.id}:${role}`,
				});
			await expect(grant(alice, "editor")).resolves.toMatchObject({ ok: true });
			await expect(grant({ type: "team", id: others[0] ?? "" }, "blocked")).resolves.toMatchObject({
				ok: false,
				code: "NOT_TENANT_MEMBER",
			});
			await expect(
				asAlice.authorize({ resource: brandAssets, action: "update" }),
			).resolves.toMatchObject({ allowed: true });
			await expect(grant(team, "blocked")).resolves.toMatchObject({ ok: true });
			await expect(
				asAlice.authorize({ resource: brandAssets, action: "update" }),
			).resolves.toMatchObject({ allowed: false });
		});
	}
});

describe("PGlite team tables configuration", () => {
	test("a membership table without a tenant column needs team IDs declared globally unique", async () => {
		// Team IDs unique only per tenant: both tenants have an "eng" team, and Alice is in tenant B's.
		const db = new PGlite();
		pgliteDatabases.push(db);
		for (const statement of [
			"CREATE SCHEMA app",
			"CREATE TABLE app.team (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id))",
			"CREATE TABLE app.team_member (tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (tenant_id, team_id, user_id), FOREIGN KEY (tenant_id, team_id) REFERENCES app.team (tenant_id, id))",
		])
			await db.query(statement);
		await db.query("INSERT INTO app.team VALUES ($1, 'eng'), ($2, 'eng')", [tenantA, tenantB]);
		await db.query("INSERT INTO app.team_member VALUES ($1, 'eng', $2)", [tenantB, alice.id]);
		const executor = pgliteExecutor(db);
		const eligibility = async () => true;
		const tables = sqlTablesIn("app");
		const { tenantColumn: _tenantColumn, ...untiedMember } = tables.member;
		for (const untied of [
			{ ...tables, member: untiedMember },
			{ ...tables, member: untiedMember, teamIdsGloballyUnique: false },
		]) {
			expect(() => createSqlTeamDirectory({ executor, tables: untied })).toThrow(TypeError);
			expect(() => createPostgresTeamFences({ tables: untied, eligibility })).toThrow(
				"member.tenantColumn",
			);
		}

		// With the membership tenant, tenant B's "eng" membership never satisfies tenant A's "eng".
		const eng = { type: "team", id: "eng" } as const;
		const directory = createSqlTeamDirectory({ executor, tables });
		await expect(directory.teamsOf({ tenantId: tenantA, subject: alice })).resolves.toEqual([]);
		expect<unknown>(await directory.teamsOf({ tenantId: tenantB, subject: alice })).toEqual([eng]);
		const fences = createPostgresTeamFences({ tables, eligibility });
		const fact = (tenantId: string) => ({
			type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
			tenantId,
			subject: alice,
			values: { teamType: "team", teamId: "eng" },
			group: eng,
		});
		const facts = (tenantId: string) => [fact(tenantId), teamSetFact(alice, '["eng"]', tenantId)];
		await expect(
			fences.revalidateAuthorizationFacts({ executor, tenantId: tenantA, facts: facts(tenantA) }),
		).resolves.toBe(false);
		await expect(
			fences.revalidateAuthorizationFacts({ executor, tenantId: tenantB, facts: facts(tenantB) }),
		).resolves.toBe(true);

		// The acknowledgment is accepted, and is the application's claim to keep true.
		const unique = { ...tables, member: untiedMember, teamIdsGloballyUnique: true };
		expect(() => createSqlTeamDirectory({ executor, tables: unique })).not.toThrow();
		expect(() => createPostgresTeamFences({ tables: unique, eligibility })).not.toThrow();
		// The shipped descriptions resolve it: the default tables carry the membership tenant, and
		// Better Auth's team table is keyed by its primary key `id` alone.
		expect(DEFAULT_SQL_TEAM_TABLES.member.tenantColumn).toBe("tenant_id");
		expect(betterAuthTeamTables()).toMatchObject({ teamIdsGloballyUnique: true });
		expect(betterAuthTeamTables().member.tenantColumn).toBeUndefined();
	});
});

describe("PGlite teams with a custom identity adapter", () => {
	test("a team that authorizes a mutation only through an assignment is fenced by the real team fence", async () => {
		const db = await database("sql");
		const executor = pgliteExecutor(db);
		const tables = sqlTablesIn("app");
		const fences = createPostgresTeamFences({
			tables,
			eligibility: createPostgresMembershipEligibilityFence({
				table: ["app", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
			// Alice's subject-scoped fact; only the team fact is under test here.
			authorizationFacts: async () => true,
		});
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: projectDescriptorIn("app"),
			...fences,
		});
		await seedProjectSql(db, adapter, brandAssets.id);
		// A custom adapter that reports Design with an assignment, not a stored membership. Alice is
		// not (or no longer) a member of Design in the authoritative team tables.
		const identity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				const principal = await baseIdentity.resolvePrincipal(input);
				if (input.subject.id !== alice.id) return principal;
				return {
					...principal,
					assignments: [
						{
							subject: design,
							role: "project_manager",
							scope: { resource: brandAssets, appliesTo: "self" },
						},
					],
					groups: [design],
					authorizationFacts: [
						{ type: "custom.subject", tenantId: tenantA, subject: alice, values: {} },
						{
							type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
							tenantId: tenantA,
							subject: alice,
							values: { teamType: "team", teamId: design.id },
							group: design,
						},
						teamSetFact(alice, '["design"]'),
					],
				};
			},
			matchesInvitationRecipient: baseIdentity.matchesInvitationRecipient,
		};
		const result = await sharingFor(adapter, identity)
			.forTenant({ tenantId: tenantA, actor: alice })
			.execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "alice-grants-carol-via-assignment",
			});
		expect(result).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		const members = await db.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM project_rolebook_member WHERE resource_id = $1",
			[brandAssets.id],
		);
		expect(members.rows[0]?.count).toBe(0);
	});
});

describe("PGlite teams at scale", () => {
	test("listing over thousands of resources and hundreds of teams stays bounded and complete", async () => {
		const db = await database("sql");
		const logged: string[] = [];
		const stack = postgresTeamsStack(db, "sql", (sql) => {
			logged.push(sql.replace(/\s+/g, " ").trim());
		});
		const resources = 3_000;
		const teams = 300;
		await db.query(
			`INSERT INTO app.project SELECT $1, 'asset_' || lpad(n::text, 5, '0'), '1' FROM generate_series(0, $2 - 1) AS n`,
			[tenantA, resources],
		);
		await db.query(
			`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT $1, id, 'user', 'team_owner', now(), 'user', 'team_owner' FROM app.project WHERE workspace_id = $1`,
			[tenantA],
		);
		await db.query(
			`INSERT INTO app.team SELECT $1, 'scale_' || lpad(n::text, 3, '0') FROM generate_series(0, $2 - 1) AS n`,
			[tenantA, teams],
		);
		// Every team holds ten resources; alice belongs to the maximum number of teams.
		await db.query(
			`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
SELECT $1, 'asset_' || lpad(((t * 10 + k) % $2)::text, 5, '0'), 'team', 'scale_' || lpad(t::text, 3, '0'), 'viewer', now(), 'user', 'team_owner'
FROM generate_series(0, $3 - 1) AS t, generate_series(0, 9) AS k`,
			[tenantA, resources, teams],
		);
		await db.query(
			`INSERT INTO app.team_member SELECT $1, 'scale_' || lpad(n::text, 3, '0'), 'alice' FROM generate_series(0, $2 - 1) AS n`,
			[tenantA, MAX_TEAMS_PER_SUBJECT],
		);
		const expected = MAX_TEAMS_PER_SUBJECT * 10;
		// PGlite offers no strict listing page: this bound is the canonical scan's, exercised through
		// the TEST-ONLY unfenced stub (never strict-page evidence; strict refusal is asserted in
		// contract.test.ts).
		const tenant = stack.legacyListingSharing.forTenant({ tenantId: tenantA, actor: alice });
		const seen = new Set<string>();
		let cursor: string | undefined;
		let pages = 0;
		const pageStatements: string[][] = [];
		for (;;) {
			const before = logged.length;
			const page = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 100,
				...(cursor === undefined ? {} : { cursor }),
			});
			pageStatements.push(logged.slice(before));
			pages += 1;
			expect(page.resources.length).toBeLessThanOrEqual(100);
			for (const entry of page.resources) {
				expect(seen.has(entry.resource.id)).toBe(false);
				seen.add(entry.resource.id);
			}
			if (page.exhausted) break;
			cursor = page.nextCursor;
		}
		expect(seen.size).toBe(expected);
		expect(pages).toBeLessThanOrEqual(Math.ceil(expected / 100) + 1);
		// Raw listCandidates adds one checked snapshot: isolation SHOW, to_regclass, and the
		// group-graph absence row. That overhead is 3. Populated pages keep the previous
		// 12-statement budget (15 total). Fewer data queries still pass. Empty pages keep the
		// previous 4 (5 total) and do not hydrate.
		const showsIsolation = (sql: string) => sql === "SHOW transaction_isolation";
		const readsGraphRelation = (sql: string) => sql === "SELECT to_regclass($1) AS relation";
		const readsGraphRow = (sql: string) => sql.includes('"rolebook_control_group_graph"');
		const candidateSnapshotOverhead = 3;
		for (const statements of pageStatements) {
			expect(statements.length).toBeLessThanOrEqual(12 + candidateSnapshotOverhead);
			expect(statements.length - candidateSnapshotOverhead).toBeLessThanOrEqual(12);
			expect(statements.some(showsIsolation)).toBe(true);
			expect(statements.some(readsGraphRelation)).toBe(true);
			expect(statements.some(readsGraphRow)).toBe(true);
		}
		const emptyAt = logged.length;
		await expect(
			stack.legacyListingSharing
				.forTenant({ tenantId: tenantA, actor: carol })
				.listAccessible({ type: "project", action: "read", limit: 100 }),
		).resolves.toEqual({ resources: [], exhausted: true });
		const empty = logged.slice(emptyAt);
		const emptyOverhead = empty.filter(
			(sql) => showsIsolation(sql) || readsGraphRelation(sql) || readsGraphRow(sql),
		).length;
		expect(empty.some(showsIsolation)).toBe(true);
		expect(empty.some(readsGraphRelation)).toBe(true);
		expect(empty.some(readsGraphRow)).toBe(true);
		expect(emptyOverhead).toBeLessThanOrEqual(candidateSnapshotOverhead);
		expect(empty.length).toBeLessThanOrEqual(4 + candidateSnapshotOverhead);
		expect(empty.length - emptyOverhead).toBeLessThanOrEqual(4);
		expect(empty.some((sql) => sql.includes("descriptor_profile"))).toBe(false);
	}, 120_000);
});
