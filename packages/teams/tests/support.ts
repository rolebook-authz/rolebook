import { PGlite, type Transaction } from "@electric-sql/pglite";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type ConsistentPage,
	type ConsistentPageInput,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type SharingClock,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	asSerializablePostgresTransaction,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "@rolebook/sharing-postgres";
import {
	type SharingTeamsContractFactory,
	type SharingTeamsContractFixture,
	sharingTeamsContractSubjects,
	sharingTeamsContractTenants,
} from "@rolebook/sharing-testkit";
import { createBetterAuthTeamDirectory, createBetterAuthTeamFences } from "../src/better-auth.js";
import {
	encodeTeamSet,
	resolveTeams,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	type TeamRef,
	type TeamRegistry,
	teamRefsFromIds,
	withTeams,
} from "../src/index.js";
import {
	createPostgresTeamFences,
	createSqlTeamDirectory,
	type PostgresTeamFences,
} from "../src/sql.js";

export const tenantA: string = sharingTeamsContractTenants.primary;
export const tenantB: string = sharingTeamsContractTenants.secondary;
export const individuals: readonly ResourceRef[] = Object.values(sharingTeamsContractSubjects);
export const { owner } = sharingTeamsContractSubjects;

/** The canonical teams-contract policy. */
export const policy = definePolicy({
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

export function sharingFor(
	adapter: SharingAdapter,
	identity: TenantIdentityAdapter,
	clock?: SharingClock,
) {
	const definition = defineSharing({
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
	});
	return createSharing<SharingResourceConfigurations>({
		definition,
		identity,
		...(clock && { clock }),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_TLXjsWMuqrNCSIBdfb6HIDlwd3FuHGCmMuh9hb0vEcwLg1-nB",
		),
		mutationBackoffMs: () => 0,
	});
}

export function projectSnapshot(id: string) {
	return trustedResource({ type: "project", id }, [{ type: "workspace", id: tenantA }], {});
}

/** Individuals eligible in tenant_a only; tenant assignments are empty. */
/**
 * TEST-ONLY: `adapter` with its strict page replaced by one with NO snapshot. Each read goes to the
 * live adapter, the principal is resolved once through `resolvePrincipal`, and `evaluatedAt` is the
 * JS clock: exactly the evidence the strict listing contract rejects. Only for profiles that cannot
 * offer strict pages (PGlite, a teams stack without page evidence), so their contract reads and the
 * canonical scan stay exercised. Never strict-page evidence; never an opt-out.
 */
export function unfencedPages<TAdapter extends SharingAdapter>(adapter: TAdapter): TAdapter {
	return {
		...adapter,
		async runConsistentPage<T>(
			input: ConsistentPageInput,
			operation: (page: ConsistentPage) => Promise<T>,
		): Promise<T> {
			const principal = await input.identity.resolvePrincipal({
				tenantId: input.tenantId,
				subject: input.subject,
			});
			return operation(
				Object.freeze({
					evaluatedAt: new Date().toISOString(),
					principal,
					listCandidates: (request: Parameters<SharingAdapter["listCandidates"]>[0]) =>
						adapter.listCandidates(request),
					readAccessBatch: (request: Parameters<SharingAdapter["readAccessBatch"]>[0]) =>
						adapter.readAccessBatch(request),
				}),
			);
		},
	};
}

/**
 * Bracketed strict-page evidence for an in-process team identity whose base never changes: one
 * epoch for the fixture and the registry's never-repeating revision, which advances on every team
 * change. The bracket also compares the complete principal of both reads.
 */
export function bracketedTeamIdentity(
	identity: TenantIdentityAdapter,
	teams: { readonly revision: number },
): TenantIdentityAdapter {
	const epoch = `teams-fixture-${Math.random().toString(36).slice(2)}`;
	return {
		resolvePrincipal: (input) => identity.resolvePrincipal(input),
		matchesInvitationRecipient: (input) => identity.matchesInvitationRecipient(input),
		async resolvePagePrincipal(input) {
			const before = teams.revision;
			const principal = await identity.resolvePrincipal(input);
			const after = teams.revision;
			// A change while resolving pairs no single revision with the principal: report a revision
			// no stable read ever reports, so the bracket can never match it.
			return {
				principal,
				expiryDependencies: [],
				epoch,
				revision: before === after ? String(before) : `${before}-${after}`,
			};
		},
	};
}

export const baseIdentity: TenantIdentityAdapter = Object.freeze({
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

/** Authoritative in-memory teams, keyed by tenant. */
export class MemoryTeams implements TeamRegistry {
	readonly teams = new Map<string, Map<string, Set<string>>>([
		[
			tenantA,
			new Map([
				["design", new Set<string>()],
				["marketing", new Set<string>()],
			]),
		],
		[tenantB, new Map([["research", new Set<string>()]])],
	]);

	async teamsOf(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<readonly TeamRef[]> {
		if (input.subject.type !== "user") return Object.freeze([]);
		const ids = [...(this.teams.get(input.tenantId) ?? new Map()).entries()]
			.filter(([, members]) => members.has(input.subject.id))
			.map(([id]) => id);
		return teamRefsFromIds(ids);
	}

	async teamExists(input: { readonly tenantId: string; readonly team: ResourceRef }) {
		return (
			input.team.type === "team" && this.teams.get(input.tenantId)?.has(input.team.id) === true
		);
	}

	/**
	 * Advances on every change to team membership or existence, and never repeats: the revision the
	 * fixture's bracketed strict-page evidence reports.
	 */
	revision = 1;

	add(team: ResourceRef, user: ResourceRef, tenantId = tenantA): void {
		this.revision += 1;
		this.teams.get(tenantId)?.get(team.id)?.add(user.id);
	}

	remove(team: ResourceRef, user: ResourceRef): void {
		this.revision += 1;
		for (const tenant of this.teams.values()) tenant.get(team.id)?.delete(user.id);
	}

	delete(team: ResourceRef): void {
		this.revision += 1;
		for (const tenant of this.teams.values()) tenant.delete(team.id);
	}

	/** The synchronous fact check the memory adapter's fence uses. */
	isMember(tenantId: string, teamId: string, userId: string): boolean {
		return this.teams.get(tenantId)?.get(teamId)?.has(userId) === true;
	}

	/** The user's current team set in the tenant, encoded as a team-set fact carries it. */
	teamSet(tenantId: string, userId: string): string {
		const ids = [...(this.teams.get(tenantId) ?? new Map()).entries()]
			.filter(([, members]) => members.has(userId))
			.map(([id]) => id);
		return encodeTeamSet(ids);
	}
}

export function memoryTeamsFactory(): SharingTeamsContractFactory & {
	createWithTeams(): SharingTeamsContractFixture & { readonly teams: MemoryTeams };
} {
	const createWithTeams = () => {
		const teams = new MemoryTeams();
		const eligible = (tenantId: string, subject: ResourceRef) =>
			subject.type === "team"
				? teams.teams.get(tenantId)?.has(subject.id) === true
				: tenantId === tenantA &&
					individuals.some((known) => known.type === subject.type && known.id === subject.id);
		// The memory adapter has no transactions and no conflict outcome, so a changed team set is
		// refused here; the PostgreSQL fence restarts the mutation instead.
		const factFence = (tenantId: string, facts: readonly TransactionalAuthorizationFact[]) =>
			facts.every(
				(fact) =>
					fact.tenantId === tenantId &&
					(fact.type === TEAM_SET_AUTHORIZATION_FACT
						? fact.values.teamIds === teams.teamSet(tenantId, fact.subject.id)
						: fact.type === TEAM_MEMBERSHIP_AUTHORIZATION_FACT &&
							typeof fact.values.teamId === "string" &&
							teams.isMember(tenantId, fact.values.teamId, fact.subject.id)),
			);
		const adapter = createMemorySharingAdapter({
			fenceEligibleSubjects: ({ tenantId, subjects }) =>
				subjects.every((subject) => eligible(tenantId, subject)),
			// Strict pages read the same time-free rule as evidence.
			readEligibleSubjects: ({ tenantId, subjects }) => ({
				eligible: subjects.every((subject) => eligible(tenantId, subject)),
				expiryDependencies: [],
			}),
			revalidateAuthorizationFacts: ({ tenantId, facts }) => factFence(tenantId, facts),
		});
		const sharing = sharingFor(
			adapter,
			bracketedTeamIdentity(withTeams(baseIdentity, { teams }), teams),
		);
		return {
			teams,
			sharing,
			adapter,
			seed(id: string, memberships = []) {
				adapter.seed({
					tenantId: tenantA,
					resourceId: id,
					resource: projectSnapshot(id),
					owner,
					memberships,
				});
			},
			addTeamMember: (team: ResourceRef, user: ResourceRef, tenantId?: string) =>
				teams.add(team, user, tenantId),
			removeTeamMember: (team: ResourceRef, user: ResourceRef) => teams.remove(team, user),
			deleteTeam: (team: ResourceRef) => teams.delete(team),
		};
	};
	return { create: createWithTeams, createWithTeams };
}

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
	onQuery?: (sql: string) => void,
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			onQuery?.(sql);
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

export function pgliteExecutor(
	database: PGlite,
	onQuery?: (sql: string) => void,
): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async (_options, operation) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("Nested transactions are not supported by the test executor");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested, onQuery)));
		});
	return queryExecutor(database, transaction, onQuery);
}

export function projectDescriptorIn(schema: string) {
	return { ...projectDescriptor, table: [schema, "project"] } as const;
}

export const projectDescriptor = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) => projectSnapshot(String(row.id)),
} as const;

export type TeamStore = "sql" | "better-auth";

/** Create the application, workspace-member, and team schema for one team store. */
/** The subset of a database client the schema helpers use: PGlite or a `pg` client. */
export interface SqlRunner {
	query(sql: string, values?: unknown[]): Promise<unknown>;
}

export async function createTeamSchema(
	database: SqlRunner,
	store: TeamStore,
	schema = "app",
): Promise<void> {
	const app = `"${schema}"`;
	for (const statement of [
		`CREATE SCHEMA ${app}`,
		`CREATE TABLE ${app}.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
		`CREATE TABLE ${app}.member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
		...(store === "sql"
			? [
					`CREATE TABLE ${app}.team (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (id), UNIQUE (tenant_id, id))`,
					`CREATE TABLE ${app}.team_member (tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (team_id, user_id), FOREIGN KEY (tenant_id, team_id) REFERENCES ${app}.team (tenant_id, id) ON DELETE CASCADE)`,
					`CREATE INDEX team_member_user_idx ON ${app}.team_member (tenant_id, user_id)`,
				]
			: [
					`CREATE TABLE ${app}."team" ("id" text PRIMARY KEY, "name" text NOT NULL, "organizationId" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now())`,
					`CREATE TABLE ${app}."teamMember" ("id" text PRIMARY KEY, "teamId" text NOT NULL REFERENCES ${app}."team" ("id") ON DELETE CASCADE, "userId" text NOT NULL, "createdAt" timestamptz)`,
				]),
	])
		await database.query(statement);
	// Migrations hold several statements: PGlite runs those through exec(), `pg` through query().
	for (const migration of createResourceSharingMigrations(projectDescriptorIn(schema))) {
		if (database instanceof PGlite) await database.exec(migration.sql);
		else await database.query(migration.sql);
	}
	for (const user of individuals)
		await database.query(`INSERT INTO ${app}.member VALUES ($1, $2)`, [tenantA, user.id]);
	const teams: readonly (readonly [string, string])[] = [
		[tenantA, "design"],
		[tenantA, "marketing"],
		[tenantB, "research"],
	];
	for (const [tenantId, id] of teams) {
		if (store === "sql")
			await database.query(`INSERT INTO ${app}.team VALUES ($1, $2)`, [tenantId, id]);
		else
			await database.query(
				`INSERT INTO ${app}."team" ("id", "name", "organizationId") VALUES ($1, $1, $2)`,
				[id, tenantId],
			);
	}
}

export function sqlTablesIn(schema: string) {
	return Object.freeze({
		team: Object.freeze({ table: [schema, "team"], idColumn: "id", tenantColumn: "tenant_id" }),
		member: Object.freeze({
			table: [schema, "team_member"],
			teamIdColumn: "team_id",
			subjectIdColumn: "user_id",
			tenantColumn: "tenant_id",
		}),
	});
}

/** A PostgreSQL adapter, team directory, and fences over one PGlite database. */
export function postgresTeamsStack(
	database: PGlite,
	store: TeamStore,
	onQuery?: (sql: string) => void,
) {
	return teamsStackOver(pgliteExecutor(database, onQuery), store);
}

/** The same stack over any executor, with application tables in `schema`. */
export function teamsStackOver(
	executor: ParameterizedSqlExecutor,
	store: TeamStore,
	schema = "app",
	wrapFences: (fences: PostgresTeamFences) => PostgresTeamFences = (fences) => fences,
) {
	const sqlTables = sqlTablesIn(schema);
	const eligibility = createPostgresMembershipEligibilityFence({
		table: [schema, "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const directory =
		store === "sql"
			? createSqlTeamDirectory({ executor, tables: sqlTables })
			: createBetterAuthTeamDirectory({ executor, schema });
	const fences = wrapFences(
		store === "sql"
			? createPostgresTeamFences({ tables: sqlTables, eligibility })
			: createBetterAuthTeamFences({ schema, eligibility }),
	);
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: projectDescriptorIn(schema),
		...fences,
	});
	const identity = withTeams(baseIdentity, { teams: directory });
	return {
		executor,
		directory,
		fences,
		adapter,
		identity,
		// Production wiring: a `withTeams` identity over a SQL team directory reads teams outside any
		// page snapshot and the team fences carry no strict-page evidence, so strict listing pages
		// refuse (asserted in the contract suites).
		sharing: sharingFor(adapter, identity),
		/**
		 * TEST-ONLY: the same stack listing through the `unfencedPages` stub (no snapshot), so the
		 * team contract's reads and canonical scan stay exercised on PostgreSQL. Never strict-page
		 * evidence.
		 */
		legacyListingSharing: sharingFor(unfencedPages(adapter), identity),
	};
}

export async function addTeamMemberSql(
	database: SqlRunner,
	store: TeamStore,
	team: ResourceRef,
	user: ResourceRef,
	tenantId = tenantA,
	schema = "app",
): Promise<void> {
	if (store === "sql")
		await database.query(`INSERT INTO "${schema}".team_member VALUES ($1, $2, $3)`, [
			tenantId,
			team.id,
			user.id,
		]);
	else
		await database.query(
			`INSERT INTO "${schema}"."teamMember" ("id", "teamId", "userId") VALUES ($1, $2, $3)`,
			[`${team.id}:${user.id}`, team.id, user.id],
		);
}

export function removeTeamMemberStatement(store: TeamStore, schema = "app"): string {
	return store === "sql"
		? `DELETE FROM "${schema}".team_member WHERE team_id = $1 AND user_id = $2`
		: `DELETE FROM "${schema}"."teamMember" WHERE "teamId" = $1 AND "userId" = $2`;
}

export async function removeTeamMemberSql(
	database: SqlRunner,
	store: TeamStore,
	team: ResourceRef,
	user: ResourceRef,
	schema = "app",
): Promise<void> {
	await database.query(removeTeamMemberStatement(store, schema), [team.id, user.id]);
}

export async function deleteTeamSql(
	database: SqlRunner,
	store: TeamStore,
	team: ResourceRef,
	schema = "app",
): Promise<void> {
	await database.query(
		store === "sql"
			? `DELETE FROM "${schema}".team WHERE id = $1`
			: `DELETE FROM "${schema}"."team" WHERE "id" = $1`,
		[team.id],
	);
}

export async function seedProjectSql(
	database: SqlRunner,
	adapter: ReturnType<typeof postgresTeamsStack>["adapter"],
	id: string,
	memberships: readonly { readonly subject: ResourceRef; readonly role: string }[] = [],
	schema = "app",
): Promise<void> {
	await database.query(`INSERT INTO "${schema}".project VALUES ($1, $2, '1')`, [tenantA, id]);
	const initialized = await adapter.initializeResource({
		tenantId: tenantA,
		resourceId: id,
		owner,
		actor: owner,
		occurredAt: new Date("2026-01-01T00:00:00.000Z"),
	});
	if (initialized !== "applied") throw new Error(`could not initialize ${id}: ${initialized}`);
	for (const membership of memberships)
		await database.query(
			`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, now(), 'user', $6)`,
			[tenantA, id, membership.subject.type, membership.subject.id, membership.role, owner.id],
		);
}

export const pgliteDatabases: PGlite[] = [];

export function pgliteTeamsFactory(store: TeamStore): SharingTeamsContractFactory {
	return {
		async create() {
			const database = new PGlite();
			pgliteDatabases.push(database);
			await createTeamSchema(database, store);
			const stack = postgresTeamsStack(database, store);
			return {
				sharing: stack.legacyListingSharing,
				adapter: stack.adapter,
				seed: (id, memberships) => seedProjectSql(database, stack.adapter, id, memberships),
				addTeamMember: (team, user, tenantId) =>
					addTeamMemberSql(database, store, team, user, tenantId),
				removeTeamMember: (team, user) => removeTeamMemberSql(database, store, team, user),
				deleteTeam: (team) => deleteTeamSql(database, store, team),
			};
		},
	};
}

export { resolveTeams };
