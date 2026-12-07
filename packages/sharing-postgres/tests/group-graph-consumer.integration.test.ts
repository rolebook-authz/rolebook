/**
 * Installed public entry for the PostgreSQL graph facade. Imports only the package root:
 * no branded authority cast and no internal command compiler. PGlite is the in-process driver.
 * `createPostgresGroupGraphControl` is published from the package index. The hierarchy control
 * actor factory is source-module-only and is not used here. Release is called with the tenant
 * only; the facade has no receipt argument.
 */
import { expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
} from "@rolebook/sharing";
import {
	asSerializablePostgresTransaction,
	createHierarchyControlMigrations,
	createPolicyCatalogRegistrationMigrations,
	createPolicyStoreMigrations,
	createPostgresGroupGraphControl,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	hierarchyControlTables,
	quoteIdentifier,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "@rolebook/sharing-postgres";

const tenant = "t-consumer";
const actor: ResourceRef = { type: "user", id: "ada" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };
const root: ResourceRef = { type: "team", id: "root" };
const profile = { schema: "public", prefix: "rolebook_control" } as const;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

const policy = definePolicy({
	resources: {
		tenant_admin: { actions: [...graphActions] },
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: [
				{ effect: "allow" as const, permission: "tenant_admin:graph_activate" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_link" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_unlink" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_repair_unlink" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_height_repair" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_release" },
			],
		},
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_member: {
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
	},
});

const actions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

const longPaths = Array.from(
	{ length: 180 },
	(_, index) => `custom.field.${String(index).padStart(4, "0")}`,
);

const project = {
	resourceType: "project",
	table: ["public", "project"] as const,
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	hierarchyControl: profile,
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
};

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("nested");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

async function refused(operation: Promise<unknown>): Promise<unknown> {
	try {
		await operation;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the graph operation to be refused");
}

test("the public postgres entry activates a graph facade and quarantines a malformed structural row", async () => {
	const database = new PGlite();
	try {
		await database.exec(`CREATE TABLE public.project (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await database.exec(`CREATE TABLE public.tenant_admin (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await database.exec(`CREATE TABLE public.team (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
		await database.exec(`CREATE TABLE public.identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
		for (const migration of createResourceSharingMigrations(project))
			await database.exec(migration.sql);
		for (const migration of createHierarchyControlMigrations(profile))
			await database.exec(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
		for (const migration of createPolicyCatalogRegistrationMigrations({
			policyStore: { schema: "public", tablePrefix: "rolebook" },
			profiles: [profile],
		}))
			await database.exec(migration.sql);
		const executor = pgliteExecutor(database);
		await executor.query(
			`INSERT INTO public.project (workspace_id, id, version, visibility) VALUES ($1, 'project-a', 'v1', 'private')`,
			[tenant],
		);
		await executor.query(
			`INSERT INTO public.tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
			[tenant],
		);
		await executor.query(
			`INSERT INTO public.team (tenant_id, id, incarnation) VALUES ($1, 'child', '1'), ($2, 'parent', '1'), ($3, 'root', '1')`,
			[tenant, tenant, tenant],
		);
		await executor.query(
			`INSERT INTO public.identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[
				tenant,
				JSON.stringify([
					{
						subject: actor,
						role: "control",
						scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
					},
				]),
			],
		);
		const store = createPostgresPolicyStore({ executor, schema: "public" });
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
						ownershipRole: "project_owner",
						memberRoles: { member: "project_member" },
						actions: { read: "project:read", delete: "project:delete", move: "project:move" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const identity = createPostgresLocalIdentityProjection({
			table: ["public", "identity_projection"],
		});
		const bootstrap = {
			policyStore: { schema: "public", tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				schema: "public",
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		} as const;
		const registry = (tx: ParameterizedSqlExecutor) => ({
			async readEndpoint(group: ResourceRef) {
				const result = await tx.query<{ incarnation: string }>(
					`SELECT incarnation FROM public.team WHERE tenant_id = $1 AND id = $2`,
					[tenant, group.id],
				);
				const row = result.rows[0];
				return row
					? { present: true as const, incarnation: row.incarnation }
					: { present: false as const };
			},
		});
		const controlFor = (
			boundActions: {
				readonly activate: string;
				readonly link: string;
				readonly unlink: string;
				readonly repairUnlink: string;
				readonly heightRepair: string;
				readonly release: string;
			},
			factPaths: readonly string[],
			factTypes: readonly string[],
		) =>
			createPostgresGroupGraphControl({
				executor,
				profile,
				teamType: "team",
				identityStability: "registry_incarnation",
				actor,
				policy,
				bootstrapType: "tenant_admin",
				actions: boundActions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				providers: [{ id: "local", graphIndependent: true, factPaths, factTypes }],
				policyStore: store,
				sharing,
				identity,
				bootstrap,
				registry,
			});
		const admitted = controlFor(actions, ["z", "a", ...longPaths], ["local", "beta"]);
		expect(await admitted.facade.activate(tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const tables = hierarchyControlTables(profile);
		const graphTable = quoteIdentifier([profile.schema, tables.names.groupGraph]);
		const nodeTable = quoteIdentifier([profile.schema, tables.names.groupNode]);
		const edgeTable = quoteIdentifier([profile.schema, tables.names.groupEdge]);
		const stored = await executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${graphTable} WHERE tenant_id = $1`,
			[tenant],
		);
		expect(stored.rows[0]?.control_configuration).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(stored.rows[0]?.control_configuration.length).toBe(71);
		const equivalent = controlFor(actions, [...longPaths].reverse().concat(["a", "z"]), [
			"beta",
			"local",
		]);
		expect(await equivalent.facade.link(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		for (const id of ["n0", "n1", "n2", "n3", "n4", "n5"]) {
			await executor.query(
				`INSERT INTO public.team (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
				[tenant, id],
			);
		}
		const chain = (id: string) => ({ type: "team" as const, id });
		for (let index = 1; index <= 4; index += 1) {
			expect(
				await admitted.facade.link(tenant, chain(`n${index}`), chain(`n${index - 1}`)),
			).toMatchObject({ status: "applied", effect: "change" });
		}
		expect(await admitted.facade.link(tenant, chain("n5"), chain("n4"))).toMatchObject({
			status: "refused",
		});
		const edges = async () => {
			const result = await executor.query<{ count: string | number }>(
				`SELECT count(*) AS count FROM ${edgeTable} WHERE tenant_id = $1`,
				[tenant],
			);
			return Number(result.rows[0]?.count ?? 0);
		};
		const before = await edges();
		const swapped = controlFor(
			{ ...actions, link: actions.unlink, unlink: actions.link },
			["a", "z"],
			["local"],
		);
		expect(await refused(swapped.facade.link(tenant, parent, root))).toMatchObject({
			reason: "profile_mismatch",
		});
		expect(await edges()).toBe(before);
		await executor.query(`ALTER TABLE ${nodeTable} ALTER COLUMN parent_set_revision DROP NOT NULL`);
		await executor.query(
			`UPDATE ${nodeTable} SET parent_set_revision = NULL WHERE tenant_id = $1 AND group_id = $2`,
			[tenant, "child"],
		);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: async () => true,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity: admitted.integrity,
				directory: {
					async readDirectTeams() {
						return [child];
					},
					async readEndpoint() {
						return { present: true as const, incarnation: "1" };
					},
				},
			},
		});
		const failure = await refused(
			adapter.readAccess({
				tenantId: tenant,
				resourceId: "project-a",
				requiredEligibleSubjects: [actor],
				requestingPrincipals: [actor],
			}),
		);
		expect(failure).toBeInstanceOf(HierarchyUnavailableError);
		expect(failure).toMatchObject({ reason: "graph_corrupt" });
		const state = await executor.query<{ state: string }>(
			`SELECT state FROM ${graphTable} WHERE tenant_id = $1`,
			[tenant],
		);
		expect(state.rows[0]?.state).toBe("quarantined");
	} finally {
		await database.close();
	}
});

const projectResource = { type: "project", id: "project-a" } as const;
const bea: ResourceRef = { type: "user", id: "bea" };
const zed: ResourceRef = { type: "user", id: "zed" };
const teamActor: ResourceRef = { type: "team", id: "parent" };

function controlAssignment(subject: ResourceRef): string {
	return JSON.stringify([
		{
			subject,
			role: "control",
			scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
		},
	]);
}

interface RepairProgress {
	readonly phase: string;
	readonly lifecycleGeneration: string;
	readonly structuralAllocator: string;
	readonly profileId: string;
}

async function repairUntilComplete(
	facade: {
		repairBatch(
			tenantId: string,
			start: boolean,
			limit: number,
		): Promise<{ readonly status: string; readonly progress?: RepairProgress }>;
	},
	start: boolean,
): Promise<RepairProgress> {
	let progress: RepairProgress | undefined;
	let resume = start;
	for (let step = 0; step < 48; step += 1) {
		const batch = await facade.repairBatch(tenant, resume, 32);
		resume = false;
		expect(batch.status).toBe("applied");
		if (batch.status !== "applied" || batch.progress === undefined)
			throw new Error("repair batch did not report progress");
		progress = batch.progress;
		if (progress.phase === "complete" || progress.phase === "failed") break;
	}
	expect(progress?.phase).toBe("complete");
	if (progress === undefined) throw new Error("repair progress missing");
	return progress;
}

async function openPgliteGraph() {
	const database = new PGlite();
	await database.exec(`CREATE TABLE public.project (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	await database.exec(`CREATE TABLE public.tenant_admin (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	await database.exec(`CREATE TABLE public.team (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
	await database.exec(`CREATE TABLE public.team_member (
  tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	await database.exec(`CREATE TABLE public.identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	for (const migration of createResourceSharingMigrations(project))
		await database.exec(migration.sql);
	for (const migration of createHierarchyControlMigrations(profile))
		await database.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
	for (const migration of createPolicyCatalogRegistrationMigrations({
		policyStore: { schema: "public", tablePrefix: "rolebook" },
		profiles: [profile],
	}))
		await database.exec(migration.sql);
	const executor = pgliteExecutor(database);
	await executor.query(
		`INSERT INTO public.project (workspace_id, id, version, visibility) VALUES
  ($1, 'project-a', 'v1', 'private'), ($2, 'project-b', 'v1', 'private')`,
		[tenant, tenant],
	);
	await executor.query(
		`INSERT INTO public.tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[tenant],
	);
	await executor.query(
		`INSERT INTO public.team (tenant_id, id, incarnation) VALUES ($1, 'child', '1'), ($2, 'parent', '1')`,
		[tenant, tenant],
	);
	await executor.query(
		`INSERT INTO public.team_member (tenant_id, team_id, user_id) VALUES ($1, 'child', 'bea')`,
		[tenant],
	);
	const identityRow = `INSERT INTO public.identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $4::text::jsonb, $5::text::jsonb, '{}'::jsonb, NULL)`;
	await executor.query(identityRow, [tenant, "user", "ada", controlAssignment(actor), "[]"]);
	await executor.query(identityRow, [
		tenant,
		"user",
		"bea",
		"[]",
		JSON.stringify([{ type: "team", id: "child" }]),
	]);
	await executor.query(identityRow, [tenant, "user", "zed", "[]", "[]"]);
	await executor.query(identityRow, [tenant, "team", "parent", "[]", "[]"]);
	const store = createPostgresPolicyStore({ executor, schema: "public" });
	const projection = createPostgresLocalIdentityProjection({
		table: ["public", "identity_projection"],
	});
	const controlSharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
					ownershipRole: "project_owner",
					memberRoles: { member: "project_member" },
					actions: { read: "project:read", delete: "project:delete", move: "project:move" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
				},
			},
		}),
		policyStore: store,
		identity: {
			async resolvePrincipal() {
				throw new Error("External identity forbidden");
			},
			async matchesInvitationRecipient() {
				throw new Error("External identity forbidden");
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const bootstrap = {
		policyStore: { schema: "public", tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			schema: "public",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	} as const;
	const admitted = createPostgresGroupGraphControl({
		executor,
		profile,
		teamType: "team",
		identityStability: "registry_incarnation",
		actor,
		policy,
		bootstrapType: "tenant_admin",
		actions,
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: [{ id: "local", graphIndependent: true, factPaths: ["a"], factTypes: ["local"] }],
		policyStore: store,
		sharing: controlSharing,
		identity: projection,
		bootstrap,
		registry: (tx) => ({
			async readEndpoint(group: ResourceRef) {
				const result = await tx.query<{ incarnation: string }>(
					`SELECT incarnation FROM public.team WHERE tenant_id = $1 AND id = $2`,
					[tenant, group.id],
				);
				const row = result.rows[0];
				return row
					? { present: true as const, incarnation: row.incarnation }
					: { present: false as const };
			},
		}),
	});
	const directory = {
		async readDirectTeams(input: {
			readonly executor: ParameterizedSqlExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}) {
			const result = await input.executor.query<{ team_id: string }>(
				`SELECT team_id FROM public.team_member WHERE tenant_id = $1 AND user_id = $2 ORDER BY team_id`,
				[input.tenantId, input.subject.id],
			);
			return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
		},
		async readEndpoint(input: {
			readonly executor: ParameterizedSqlExecutor;
			readonly tenantId: string;
			readonly group: ResourceRef;
		}) {
			const result = await input.executor.query<{ incarnation: string }>(
				`SELECT incarnation FROM public.team WHERE tenant_id = $1 AND id = $2`,
				[input.tenantId, input.group.id],
			);
			const row = result.rows[0];
			return row
				? { present: true as const, incarnation: row.incarnation }
				: { present: false as const };
		},
	};
	const projectAdapter = createPostgresSharingAdapter({
		executor,
		resource: project,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		fencePolicy: createPostgresPolicyFence({ schema: "public" }),
		groupGraph: {
			teamType: "team",
			identityStability: "registry_incarnation",
			integrity: admitted.integrity,
			directory,
		},
	});
	expect(
		await projectAdapter.initializeResource({
			tenantId: tenant,
			resourceId: "project-a",
			owner: actor,
			actor,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		}),
	).toBe("applied");
	expect(await admitted.facade.activate(tenant)).toMatchObject({
		status: "applied",
		effect: "activated",
	});
	expect(await admitted.facade.link(tenant, child, parent)).toMatchObject({
		status: "applied",
		effect: "change",
	});
	const decisions = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					adapter: projectAdapter,
					ownershipRole: "project_owner",
					memberRoles: { member: "project_member" },
					actions: { read: "project:read", delete: "project:delete", move: "project:move" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
				},
			},
		}),
		policyStore: store,
		identity: {
			async resolvePrincipal(input) {
				const resolved = await projection.identity.resolvePrincipalInTransaction({
					executor,
					tenantId: input.tenantId,
					subject: input.subject,
				});
				return resolved.principal;
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const names = admitted.tables.names;
	const nodeTable = quoteIdentifier([profile.schema, names.groupNode]);
	const graphTable = quoteIdentifier([profile.schema, names.groupGraph]);
	const state = async () => {
		const result = await executor.query<{ state: string }>(
			`SELECT state FROM ${graphTable} WHERE tenant_id = $1`,
			[tenant],
		);
		return result.rows[0]?.state;
	};
	const auditCount = async () => {
		const result = await executor.query<{ count: string | number }>(
			`SELECT count(*) AS count FROM public.project_rolebook_audit WHERE tenant_id = $1`,
			[tenant],
		);
		return Number(result.rows[0]?.count ?? 0);
	};
	const memberCount = async () => {
		const result = await executor.query<{ count: string | number }>(
			`SELECT count(*) AS count FROM public.project_rolebook_member WHERE tenant_id = $1`,
			[tenant],
		);
		return Number(result.rows[0]?.count ?? 0);
	};
	const owners = async (resourceId: string) => {
		const result = await executor.query<{ subject_type: string; subject_id: string }>(
			`SELECT subject_type, subject_id FROM public.project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2`,
			[tenant, resourceId],
		);
		return result.rows;
	};
	return {
		executor,
		facade: admitted.facade,
		projectAdapter,
		decisions,
		nodeTable,
		state,
		auditCount,
		memberCount,
		owners,
		close: () => database.close(),
	};
}

test("a held repair result cannot release after a later run, and a fresh verified repair can", async () => {
	const world = await openPgliteGraph();
	try {
		await world.executor.query(
			`INSERT INTO public.team_member (tenant_id, team_id, user_id) VALUES ($1, 'child', 'ada')`,
			[tenant],
		);
		await world.executor.query(
			`UPDATE ${world.nodeTable} SET down = 9 WHERE tenant_id = $1 AND group_id = $2`,
			[tenant, "child"],
		);
		const failure = await refused(
			world.projectAdapter.readAccess({
				tenantId: tenant,
				resourceId: "project-a",
				requiredEligibleSubjects: [actor],
				requestingPrincipals: [actor],
			}),
		);
		expect(failure).toBeInstanceOf(HierarchyUnavailableError);
		expect(failure).toMatchObject({ reason: "graph_corrupt" });
		expect(await world.state()).toBe("quarantined");
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		expect(await world.state()).toBe("quarantined");

		const held = await repairUntilComplete(world.facade, true);
		const cached = JSON.parse(JSON.stringify(held)) as {
			phase: string;
			lifecycleGeneration: string;
		};
		cached.phase = "complete";
		cached.lifecycleGeneration = "999";
		const restarted = await world.facade.repairBatch(tenant, true, 32);
		expect(restarted.status).toBe("applied");
		if (restarted.status !== "applied" || restarted.progress === undefined)
			throw new Error("restarted repair did not report progress");
		expect(restarted.progress.phase).not.toBe("complete");
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		expect(await world.state()).toBe("quarantined");
		expect(cached.phase).toBe("complete");
		expect(cached.lifecycleGeneration).toBe("999");
		expect(held.phase).toBe("complete");

		const current = await repairUntilComplete(world.facade, false);
		expect(current.lifecycleGeneration).not.toBe(held.lifecycleGeneration);
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "applied",
			effect: "released",
		});
		expect(await world.state()).toBe("active");
	} finally {
		await world.close();
	}
}, 30_000);

test("an active graph lets a member of a child team read and never lets that team act or own", async () => {
	const world = await openPgliteGraph();
	try {
		await world.executor.query(
			`INSERT INTO public.project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'project-a', 'team', 'parent', 'member', now(), 'user', 'ada')`,
			[tenant],
		);
		const tenantApi = (subject: ResourceRef) =>
			world.decisions.forTenant({ tenantId: tenant, actor: subject });
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: true });
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "delete" }),
		).toMatchObject({ allowed: false });
		expect(
			await tenantApi(zed).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: false });

		const owners = await world.owners("project-a");
		const members = await world.memberCount();
		const audits = await world.auditCount();
		expect(
			await tenantApi(teamActor).authorize({ resource: projectResource, action: "read" }),
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		expect(
			await tenantApi(teamActor).execute({
				kind: "grantRole",
				resource: projectResource,
				subject: zed,
				role: "member",
				idempotencyKey: "team-acts",
			}),
		).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect(
			await tenantApi(actor).execute({
				kind: "transferOwnership",
				resource: projectResource,
				to: teamActor,
				idempotencyKey: "team-owns",
			}),
		).toMatchObject({ ok: false, code: "GROUP_CANNOT_OWN" });
		expect(
			await world.projectAdapter.initializeResource({
				tenantId: tenant,
				resourceId: "project-b",
				owner: teamActor,
				actor,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		).toBe("group_owner");
		expect(await world.owners("project-a")).toEqual(owners);
		expect(await world.owners("project-b")).toEqual([]);
		expect(await world.memberCount()).toBe(members);
		expect(await world.auditCount()).toBe(audits);
		expect(await world.state()).toBe("active");

		expect(await world.facade.unlink(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: false });
		expect(await world.memberCount()).toBe(members);
		expect(await world.owners("project-a")).toEqual(owners);
	} finally {
		await world.close();
	}
}, 30_000);
