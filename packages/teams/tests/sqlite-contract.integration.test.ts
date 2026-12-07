import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteAuthorizationFactFence,
	type SqliteEligibilityFence,
	type SqliteResourceDescriptor,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import {
	type SharingTeamsContractFixture,
	sharingTeamsContract,
	sharingTeamsContractSubjects,
	sharingTeamsContractTeams,
	sharingTeamsContractTenants,
} from "@rolebook/sharing-testkit";
import { unfencedPages } from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	encodeTeamSet,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	TEAM_SUBJECT_TYPE,
	type TeamRef,
	type TeamRegistry,
	teamRefsFromIds,
	withTeams,
} from "../src/index.js";

function memoryDatabase(): Database {
	return new Database(":memory:");
}

function applyStatements(database: Database, statements: readonly string[]): void {
	for (const statement of statements) database.run(statement);
}

function bunExecutor(database: Database) {
	return createBunSqliteExecutor(database);
}

/*
 * The teams contract on SQLite. @rolebook/teams ships PostgreSQL fences only, so the team
 * directory and the two team fences here are fixture-local equivalents of createSqlTeamDirectory
 * and createPostgresTeamFences: plain reads of the application's team tables, run inside the
 * adapter's BEGIN IMMEDIATE transaction, where the database write lock serializes them with every
 * other writer.
 *
 * These fences are test fixtures, not a reviewed public API, and must not be promoted to a shipped
 * fence unchanged. In particular `sqliteTeamFacts` rejects every non-team fact outright, whereas
 * createPostgresTeamFences() delegates non-team facts (such as mapped workspace roles) to its
 * `authorizationFacts` option; a shipped SQLite fence needs that composition too.
 */

const { primary: tenantA, secondary: tenantB } = sharingTeamsContractTenants;
const individuals: readonly ResourceRef[] = Object.values(sharingTeamsContractSubjects);
const { owner } = sharingTeamsContractSubjects;
const { design } = sharingTeamsContractTeams;

const TEAMS_SCHEMA = [
	"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
	"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	"CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (id), UNIQUE (tenant_id, id))",
	"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (team_id, user_id), FOREIGN KEY (tenant_id, team_id) REFERENCES team (tenant_id, id) ON DELETE CASCADE)",
] as const;

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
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
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:update" }],
		},
	},
});

const descriptor = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			[{ type: "workspace", id: String(row.workspace_id) }],
			{},
		),
} as const satisfies SqliteResourceDescriptor;

function sharingFor(adapter: SharingAdapter, identity: TenantIdentityAdapter) {
	return createSharing<SharingResourceConfigurations>({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						viewer: "project_viewer",
						editor: "project_editor",
						manager: "project_manager",
						blocked: "project_blocked",
					},
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						update: "project:update",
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
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_Uu_bQW2VExG6RlhfxWRyCDSM6wb4Z2tyFvwO8P6kcBwhGjCIv",
		),
		mutationBackoffMs: () => 0,
	});
}

/** Individuals eligible in tenant_a only; tenant assignments are empty. */
const baseIdentity: TenantIdentityAdapter = Object.freeze({
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		const known = individuals.some(
			(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
		);
		return Object.freeze({
			eligible: known && input.tenantId === tenantA,
			subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	},
	async matchesInvitationRecipient(
		input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
	) {
		return (
			input.tenantId === tenantA &&
			input.recipient.type === "subject" &&
			input.recipient.subject.type === input.principal.subject.type &&
			input.recipient.subject.id === input.principal.subject.id
		);
	},
});

/** A user's teams in the explicit tenant, one row past the bound: the directory's and fence's read. */
async function readTeams(
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	userId: string,
	teamType: string,
): Promise<readonly TeamRef[]> {
	const result = await executor.query<{ readonly team_id?: unknown }>(
		`SELECT DISTINCT team.id AS team_id FROM team_member AS membership
JOIN team ON team.id = membership.team_id AND membership.tenant_id = team.tenant_id
WHERE team.tenant_id = ? AND membership.user_id = ? ORDER BY team_id LIMIT ?`,
		[tenantId, userId, 65],
	);
	return teamRefsFromIds(
		result.rows.map((row) => row.team_id),
		teamType,
	);
}

/** The team directory: the caller's teams in the explicit tenant. */
function sqliteTeamDirectory(
	executor: ParameterizedSqliteExecutor,
	teamType: string = TEAM_SUBJECT_TYPE,
): TeamRegistry {
	return Object.freeze({
		async teamsOf(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<readonly TeamRef[]> {
			if (input.subject.type !== "user") return Object.freeze([]);
			return readTeams(executor, input.tenantId, input.subject.id, teamType);
		},
		async teamExists(input: { readonly tenantId: string; readonly team: ResourceRef }) {
			if (input.team.type !== teamType) return false;
			const result = await executor.query(
				"SELECT 1 FROM team WHERE tenant_id = ? AND id = ? LIMIT 1",
				[input.tenantId, input.team.id],
			);
			return result.rows.length === 1;
		},
	});
}

/** A team grant target must be a team of the tenant; every other subject is a workspace member. */
function sqliteTeamEligibility(
	eligibility: SqliteEligibilityFence,
	teamType: string = TEAM_SUBJECT_TYPE,
): SqliteEligibilityFence {
	return async (input) => {
		// A team never owns, whatever the adapter's groupSubjectTypes says.
		if (input.ownerCandidates?.some((candidate) => candidate.type === teamType)) return false;
		const others = input.subjects.filter((subject) => subject.type !== teamType);
		for (const subject of input.subjects) {
			if (subject.type !== teamType) continue;
			const result = await input.executor.query(
				"SELECT 1 FROM team WHERE tenant_id = ? AND id = ?",
				[input.tenantId, subject.id],
			);
			if (result.rows.length !== 1) return false;
		}
		return others.length === 0 || (await eligibility({ ...input, subjects: others })) === true;
	};
}

/**
 * Every team-membership fact must still hold under the write lock, and every team-set fact must
 * equal the subject's team set read again here; a changed set restarts the mutation. Under
 * BEGIN IMMEDIATE the read sees every committed join. Other facts are rejected.
 */
const sqliteTeamFacts =
	(teamType: string = TEAM_SUBJECT_TYPE): SqliteAuthorizationFactFence =>
	async (input) => {
		let changed = false;
		for (const fact of input.facts) {
			if (fact.type === TEAM_SET_AUTHORIZATION_FACT) {
				const { teamType: factTeamType, teamIds } = fact.values;
				if (
					fact.tenantId !== input.tenantId ||
					fact.subject.type !== "user" ||
					fact.group !== undefined ||
					factTeamType !== teamType ||
					typeof teamIds !== "string"
				)
					return false;
				const current = await readTeams(input.executor, input.tenantId, fact.subject.id, teamType);
				if (encodeTeamSet(current.map((team) => team.id)) !== teamIds) changed = true;
				continue;
			}
			const { teamType: factTeamType, teamId } = fact.values;
			if (
				fact.type !== TEAM_MEMBERSHIP_AUTHORIZATION_FACT ||
				// A membership fact without its subject's team set is stale or forged.
				!input.facts.some(
					(other) =>
						other.type === TEAM_SET_AUTHORIZATION_FACT &&
						other.subject.type === fact.subject.type &&
						other.subject.id === fact.subject.id,
				) ||
				fact.tenantId !== input.tenantId ||
				fact.subject.type !== "user" ||
				factTeamType !== teamType ||
				typeof teamId !== "string" ||
				fact.group === undefined ||
				fact.group.type !== teamType ||
				fact.group.id !== teamId
			)
				return false;
			const result = await input.executor.query(
				`SELECT 1 FROM team_member AS membership
JOIN team ON team.id = membership.team_id AND membership.tenant_id = team.tenant_id
WHERE team.tenant_id = ? AND team.id = ? AND membership.user_id = ?`,
				[input.tenantId, teamId, fact.subject.id],
			);
			if (result.rows.length !== 1) return false;
		}
		return changed ? "conflict" : true;
	};

async function sqliteTeamsStack(
	options: {
		readonly teamType?: string;
		readonly groupSubjectTypes?: readonly string[];
		readonly wrapFacts?: (fence: SqliteAuthorizationFactFence) => SqliteAuthorizationFactFence;
		/**
		 * TEST-ONLY: list through the `unfencedPages` stub. This stack is an in-memory database with
		 * a team directory read outside any page snapshot, so strict listing is capability_missing
		 * here (asserted below); the stub keeps the team contract's reads and canonical scan
		 * exercised. Never strict-page evidence.
		 */
		readonly unfencedListing?: boolean;
	} = {},
) {
	const teamType = options.teamType ?? TEAM_SUBJECT_TYPE;
	const database = memoryDatabase();
	database.run("PRAGMA foreign_keys = ON");
	applyStatements(database, TEAMS_SCHEMA);
	const executor = bunExecutor(database);
	await applyResourceSharingMigrations(executor, descriptor);
	for (const user of individuals)
		await executor.query("INSERT INTO member VALUES (?, ?)", [tenantA, user.id]);
	for (const [tenantId, id] of [
		[tenantA, "design"],
		[tenantA, "marketing"],
		[tenantB, "research"],
	] as const)
		await executor.query("INSERT INTO team VALUES (?, ?)", [tenantId, id]);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: sqliteTeamEligibility(
			createSqliteMembershipEligibilityFence({
				table: "member",
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
			teamType,
		),
		revalidateAuthorizationFacts: (options.wrapFacts ?? ((fence) => fence))(
			sqliteTeamFacts(teamType),
		),
		...(options.groupSubjectTypes ? { groupSubjectTypes: options.groupSubjectTypes } : {}),
	});
	const identity = withTeams(baseIdentity, {
		teams: sqliteTeamDirectory(executor, teamType),
		teamType,
	});
	return {
		executor,
		adapter,
		identity,
		sharing: sharingFor(options.unfencedListing ? unfencedPages(adapter) : adapter, identity),
	};
}

function sqliteTeamsFactory() {
	return {
		async create(): Promise<SharingTeamsContractFixture> {
			const { executor, adapter, sharing } = await sqliteTeamsStack({ unfencedListing: true });
			return {
				sharing,
				adapter,
				async seed(id, memberships = []) {
					await executor.query(
						"INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')",
						[tenantA, id],
					);
					const initialized = await adapter.initializeResource({
						tenantId: tenantA,
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: new Date("2026-01-01T00:00:00.000Z"),
					});
					if (initialized !== "applied") throw new Error(`could not initialize ${id}`);
					for (const membership of memberships)
						await executor.query(
							`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, ?, ?, ?, ?, ?, 'user', ?)`,
							[
								tenantA,
								id,
								membership.subject.type,
								membership.subject.id,
								membership.role,
								Date.parse("2026-01-01T00:00:00.000Z"),
								owner.id,
							],
						);
				},
				async addTeamMember(team, user, tenantId = tenantA) {
					await executor.query("INSERT INTO team_member VALUES (?, ?, ?)", [
						tenantId,
						team.id,
						user.id,
					]);
				},
				async removeTeamMember(team, user) {
					await executor.query("DELETE FROM team_member WHERE team_id = ? AND user_id = ?", [
						team.id,
						user.id,
					]);
				},
				async deleteTeam(team) {
					await executor.query("DELETE FROM team WHERE id = ?", [team.id]);
				},
			};
		},
	};
}

describe("teams contract: SQLite adapter", () => {
	for (const contract of sharingTeamsContract(sqliteTeamsFactory())) {
		test(contract.name, contract.run);
	}
});

describe("SQLite teams strict listing profile", () => {
	test("an in-memory team stack refuses strict listing as capability_missing", async () => {
		const { sharing } = await sqliteTeamsStack();
		const tenant = sharing.forTenant({ tenantId: tenantA, actor: individuals[0] as ResourceRef });
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
	});
});

describe("SQLite group principals", () => {
	test("teams are refused as owners at initialization and on transfer", async () => {
		const { executor, adapter } = await sqliteTeamsStack();
		await executor.query(
			"INSERT INTO project (workspace_id, id, version) VALUES (?, 'team_owned', '1')",
			[tenantA],
		);
		await expect(
			adapter.initializeResource({
				tenantId: tenantA,
				resourceId: "team_owned",
				owner: design as never,
				actor: owner,
				occurredAt: new Date(),
			}),
		).resolves.toBe("group_owner");
		const ownerRows = await executor.query("SELECT 1 FROM project_rolebook_owner");
		expect(ownerRows.rows).toHaveLength(0);
		await expect(
			adapter.readAccess({
				tenantId: tenantA,
				resourceId: "team_owned",
				requiredEligibleSubjects: [],
			}),
		).resolves.toBeUndefined();

		await executor.query(
			"INSERT INTO project (workspace_id, id, version) VALUES (?, 'owned', '1')",
			[tenantA],
		);
		await expect(
			adapter.initializeResource({
				tenantId: tenantA,
				resourceId: "owned",
				owner,
				actor: owner,
				occurredAt: new Date(),
			}),
		).resolves.toBe("applied");
		const before = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "owned",
			requiredEligibleSubjects: [],
		});
		expect(before).toBeDefined();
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
		).resolves.toEqual({ status: "invalid", reason: "group_owner" });
		const after = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "owned",
			requiredEligibleSubjects: [],
		});
		expect(after?.ownership.subject).toEqual(owner);
		expect(after?.sharingRevision).toBe(before?.sharingRevision);
	});

	test("a resource reached through several principals is listed once with one advancing cursor", async () => {
		const { executor, adapter } = await sqliteTeamsStack();
		const alice = sharingTeamsContractSubjects.alice;
		const marketing = sharingTeamsContractTeams.marketing;
		for (const id of ["p1", "p2", "p3", "p4"]) {
			await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
				tenantA,
				id,
			]);
			await adapter.initializeResource({
				tenantId: tenantA,
				resourceId: id,
				owner: id === "p1" ? alice : owner,
				actor: owner,
				occurredAt: new Date(),
			});
		}
		const member = (id: string, subject: ResourceRef) =>
			executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, ?, ?, ?, 'viewer', 0, 'user', ?)`,
				[tenantA, id, subject.type, subject.id, owner.id],
			);
		// p1: owned by alice and shared to design. p2: shared to alice, design, and marketing.
		// p3: shared to marketing only. p4: shared to (user, design), which must never match the
		// principals (user, alice) and (team, design). Later pages also hint p2, already reached.
		await member("p1", design);
		await member("p2", alice);
		await member("p2", design);
		await member("p2", marketing);
		await member("p3", marketing);
		await member("p4", { type: "user", id: "design" });
		const principals = [alice, design, marketing];
		const pages: string[][] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 10; page += 1) {
			const result = await adapter.listCandidates({
				tenantId: tenantA,
				principals,
				includeAllTenantResources: false,
				resourceIds: page === 0 ? [] : ["p2"],
				...(cursor === undefined ? {} : { cursor }),
				limit: 1,
			});
			pages.push(result.candidates.map(({ resourceId }) => resourceId));
			if (result.exhausted) break;
			expect(result.nextCursor).toBe(result.candidates.at(-1)?.cursor);
			cursor = result.nextCursor;
		}
		expect(pages.flat()).toEqual(["p1", "p2", "p3"]);

		const unrelated = await adapter.listCandidates({
			tenantId: tenantA,
			principals: [alice, design],
			includeAllTenantResources: false,
			resourceIds: [],
			limit: 10,
		});
		expect(unrelated.candidates.map(({ resourceId }) => resourceId)).toEqual(["p1", "p2"]);
	});

	test("a projected read compares exact principal pairs, never a type and an ID separately", async () => {
		const { executor, adapter } = await sqliteTeamsStack();
		const alice = sharingTeamsContractSubjects.alice;
		await executor.query(
			"INSERT INTO project (workspace_id, id, version) VALUES (?, 'pairs', '1')",
			[tenantA],
		);
		await adapter.initializeResource({
			tenantId: tenantA,
			resourceId: "pairs",
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		for (const subject of [
			alice,
			design,
			{ type: "user", id: "design" },
			{ type: "team", id: "alice" },
		])
			await executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'pairs', ?, ?, 'viewer', 0, 'user', ?)`,
				[tenantA, subject.type, subject.id, owner.id],
			);
		const keys = (snapshot: {
			readonly memberships: readonly { readonly subject: ResourceRef }[];
		}) => snapshot.memberships.map(({ subject }) => `${subject.type}:${subject.id}`);
		const scalar = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "pairs",
			requiredEligibleSubjects: [],
			requestingPrincipals: [alice, design],
		});
		expect(scalar && keys(scalar)).toEqual(["team:design", "user:alice"]);
		const [batch] = await adapter.readAccessBatch({
			tenantId: tenantA,
			resourceIds: ["pairs"],
			requiredEligibleSubjects: [],
			requestingPrincipals: [alice, design],
		});
		expect(batch && keys(batch)).toEqual(["team:design", "user:alice"]);
	});

	test("with groupSubjectTypes missing withTeams' teamType, a team still never becomes owner", async () => {
		// Misconfigured on purpose: teams are "group" subjects, but the adapter only knows "squad".
		const { executor, adapter, sharing } = await sqliteTeamsStack({
			teamType: "group",
			groupSubjectTypes: ["squad"],
		});
		const group = { type: "group", id: "design" } as const;
		await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p', '1')", [
			tenantA,
		]);
		await adapter.initializeResource({
			tenantId: tenantA,
			resourceId: "p",
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const before = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "p",
			requiredEligibleSubjects: [],
		});
		// The sharing module refuses from the resolved principal (group: true), whatever the adapter
		// is configured with, so ownership and the revision are unchanged.
		const transfer = await sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
			kind: "transferOwnership",
			resource: { type: "project", id: "p" },
			to: group,
			idempotencyKey: "transfer-to-group",
		});
		expect(transfer).toMatchObject({ ok: false, code: "GROUP_CANNOT_OWN" });
		const after = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "p",
			requiredEligibleSubjects: [],
		});
		expect(after?.ownership.subject).toEqual(owner);
		expect(after?.sharingRevision).toBe(before?.sharingRevision);
		// Called directly, the adapter's group_owner backstop does not know "group", so the team-aware
		// eligibility fence refuses the team as an owner candidate: initialization and transfer both
		// fail closed with no write.
		const transferred = await adapter.applyMutation({
			tenantId: tenantA,
			resourceId: "p",
			expectedResourceVersion: before?.resourceVersion ?? "",
			expectedSharingRevision: before?.sharingRevision ?? "",
			actor: owner,
			requiredEligibleSubjects: [owner, group],
			mutation: { kind: "transferOwnership", to: group },
			audit: {
				id: "direct-transfer-to-group",
				tenantId: tenantA,
				resourceType: "project",
				resourceId: "p",
				actor: owner,
				subject: group,
				action: "ownership.transferred",
				occurredAt: new Date(),
				idempotencyKey: "direct-transfer-to-group",
			},
			idempotencyKey: "direct-transfer-to-group",
			idempotencyFingerprint: "direct-transfer-to-group",
		});
		expect(transferred).toEqual({ status: "invalid", reason: "identity_ineligible" });
		const unchanged = await adapter.readAccess({
			tenantId: tenantA,
			resourceId: "p",
			requiredEligibleSubjects: [],
		});
		expect(unchanged?.ownership.subject).toEqual(owner);
		expect(unchanged?.sharingRevision).toBe(before?.sharingRevision);
		await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'q', '1')", [
			tenantA,
		]);
		await expect(
			adapter.initializeResource({
				tenantId: tenantA,
				resourceId: "q",
				owner: group as never,
				actor: owner,
				occurredAt: new Date(),
			}),
		).resolves.toBe("identity_ineligible");
		const owners = await executor.query(
			"SELECT 1 FROM project_rolebook_owner WHERE resource_id = 'q'",
		);
		expect(owners.rows).toHaveLength(0);
	});

	test("the team fact fence requires the fact's group tag to name its team", async () => {
		const { executor } = await sqliteTeamsStack();
		const alice = sharingTeamsContractSubjects.alice;
		await executor.query("INSERT INTO team_member VALUES (?, ?, ?)", [
			tenantA,
			design.id,
			alice.id,
		]);
		const fence = sqliteTeamFacts();
		const fact = (group?: ResourceRef) => ({
			type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
			tenantId: tenantA,
			subject: alice,
			values: { teamType: "team", teamId: design.id },
			...(group ? { group } : {}),
		});
		const teamSet = (teamIds: string, overrides: Record<string, unknown> = {}) => ({
			type: TEAM_SET_AUTHORIZATION_FACT,
			tenantId: tenantA,
			subject: alice,
			values: { teamType: "team", teamIds },
			...overrides,
		});
		const check = (facts: readonly object[]) =>
			fence({ executor, tenantId: tenantA, facts: facts as never });
		const current = teamSet('["design"]');
		await expect(check([fact(design), current])).resolves.toBe(true);
		await expect(check([fact(), current])).resolves.toBe(false);
		await expect(check([fact(sharingTeamsContractTeams.marketing), current])).resolves.toBe(false);
		// Membership facts need their subject's team set; a changed set restarts the mutation.
		await expect(check([fact(design)])).resolves.toBe(false);
		await expect(check([fact(design), teamSet("[]")])).resolves.toBe("conflict");
		await expect(check([teamSet('["design"]', { group: design })])).resolves.toBe(false);
	});

	test("a deny-carrying team joined after preflight restarts the mutation, which is then refused", async () => {
		const { executor, adapter, identity } = await sqliteTeamsStack();
		const { alice, carol } = sharingTeamsContractSubjects;
		await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p', '1')", [
			tenantA,
		]);
		await adapter.initializeResource({
			tenantId: tenantA,
			resourceId: "p",
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		for (const [subject, role] of [
			[alice, "manager"],
			[design, "blocked"],
		] as const)
			await executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'p', ?, ?, ?, 0, 'user', ?)`,
				[tenantA, subject.type, subject.id, role, owner.id],
			);
		const outcomes: string[] = [];
		let join = true;
		const racing: SharingAdapter = {
			...adapter,
			async applyMutation(input) {
				// Alice joins Design after her preflight, before her write transaction.
				if (join)
					await executor.query("INSERT INTO team_member VALUES (?, ?, ?)", [
						tenantA,
						design.id,
						alice.id,
					]);
				join = false;
				const result = await adapter.applyMutation(input);
				outcomes.push(result.status);
				return result;
			},
		};
		const result = await sharingFor(racing, identity)
			.forTenant({ tenantId: tenantA, actor: alice })
			.execute({
				kind: "grantRole",
				resource: { type: "project", id: "p" },
				subject: carol,
				role: "editor",
				idempotencyKey: "alice-grants-carol-editor",
			});
		expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(outcomes).toEqual(["conflict"]);
		const carolRows = await executor.query(
			"SELECT 1 FROM project_rolebook_member WHERE subject_id = ?",
			[carol.id],
		);
		expect(carolRows.rows).toHaveLength(0);
	});

	test("a conflict from a custom fact fence restarts the mutation rather than refusing it", async () => {
		let calls = 0;
		const { executor, adapter, sharing } = await sqliteTeamsStack({
			wrapFacts: (fence) => async (input) => {
				calls += 1;
				return calls === 1 ? "conflict" : fence(input);
			},
		});
		await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p', '1')", [
			tenantA,
		]);
		await adapter.initializeResource({
			tenantId: tenantA,
			resourceId: "p",
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		await expect(
			sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "p" },
				subject: sharingTeamsContractSubjects.carol,
				role: "viewer",
				idempotencyKey: "owner-grants-carol",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(calls).toBe(2);
	});

	test("a move never retains a group owner, even with a fence that ignores ownerCandidates", async () => {
		for (const scenario of ["configured", "fence"] as const) {
			const { executor } = await sqliteTeamsStack();
			await executor.query(
				"INSERT INTO project (workspace_id, id, version) VALUES (?, 'moved', 'v1')",
				[tenantA],
			);
			const seeding = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await seeding.initializeResource({
				tenantId: tenantA,
				resourceId: "moved",
				owner,
				actor: owner,
				occurredAt: new Date(),
			});
			// Corrupted or legacy state: a team recorded as the owner.
			await executor.query(
				"UPDATE project_rolebook_owner SET subject_type = 'team', subject_id = 'design' WHERE resource_id = 'moved'",
			);
			const adapter =
				scenario === "configured"
					? // groupSubjectTypes names "team", so its own check refuses the owner first.
						createSqliteSharingAdapter({
							executor,
							resource: descriptor,
							lockEligibleSubjects: async () => true,
						})
					: // groupSubjectTypes misses "team", so the team-aware fence must refuse it.
						createSqliteSharingAdapter({
							executor,
							resource: descriptor,
							groupSubjectTypes: ["squad"],
							lockEligibleSubjects: sqliteTeamEligibility(async () => true),
						});
			let moved = false;
			const result = await adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					actor: owner,
					requiredEligibleSubjects: [],
					idempotencyKey: `move-${scenario}`,
					idempotencyFingerprint: `move-${scenario}`,
					occurredAt: new Date(),
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					fromTenantId: tenantA,
					toTenantId: tenantA,
					resourceId: "moved",
					resultingResourceVersion: "v2",
					moveResource: async () => {
						moved = true;
						return "applied";
					},
				}),
			);
			expect(result).toBe("identity_ineligible");
			expect(moved).toBe(false);
		}
	});

	test("listCandidates rejects an empty, oversized, or malformed principal set before querying", async () => {
		const { adapter } = await sqliteTeamsStack();
		const base = {
			tenantId: tenantA,
			includeAllTenantResources: false,
			resourceIds: [],
			limit: 10,
		};
		const oversized = Array.from({ length: 66 }, (_, index) => ({
			type: "team",
			id: `t${index}`,
		}));
		for (const principals of [[], oversized, [{ type: "", id: "alice" }], "alice"]) {
			await expect(
				adapter.listCandidates({ ...base, principals: principals as never }),
			).rejects.toBeInstanceOf(RangeError);
			await expect(
				adapter.listCandidates({
					...base,
					includeAllTenantResources: true,
					principals: principals as never,
				}),
			).rejects.toBeInstanceOf(RangeError);
		}
	});
});
