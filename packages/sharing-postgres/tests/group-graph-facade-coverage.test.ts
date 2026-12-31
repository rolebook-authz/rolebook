/**
 * The command facade on PGlite: first-party construction, committed control outcomes,
 * and the state-only confirmation transaction.
 */
import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { canonicalPolicyJson, definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "@rolebook/sharing";
import {
	defineGroupGraphCommands,
	groupGraphControlConfigurationIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	confirmPostgresGroupGraphIntegrity,
	createPostgresGroupGraphControl,
	createPostgresGroupGraphFacade,
} from "../src/group-graph-commands.js";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPostgresPolicyStore,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresGroupGraphFacadeOptions,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import {
	createPostgresLocalIdentityProjection,
	postgresLocalProjectionIssuer,
} from "../src/local-identity-projection.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { quoteIdentifier } from "../src/schema.js";

const TENANT = "tgraph";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const ADMIN: ResourceRef = { type: "tenant_admin", id: "admin" };
const CHILD: ResourceRef = { type: "team", id: "design" };
const PARENT: ResourceRef = { type: "team", id: "product" };
const PROFILE = { schema: "public", prefix: "rolebook_control" } as const;
const POLICY_STORE = { schema: "public", tablePrefix: "rolebook" } as const;
const INVITATION_KEY = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const ACTIONS = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

function graphPolicy() {
	return definePolicy({
		resources: {
			tenant_admin: { actions: [...ACTIONS] },
			folder: { actions: ["read", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: ACTIONS.map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			folder_owner: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:delete" },
					{ effect: "allow" as const, permission: "folder:move" },
					{ effect: "allow" as const, permission: "folder:manage" },
				],
			},
			folder_member: {
				scope: "folder",
				rules: [{ effect: "allow" as const, permission: "folder:read" }],
			},
		},
	});
}

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			} satisfies SqlResult<TRow>;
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

function commandsFor(policy: ReturnType<typeof graphPolicy>) {
	return defineGroupGraphCommands(policy, {
		bootstrapType: "tenant_admin",
		actions: {
			activate: "tenant_admin:graph_activate",
			link: "tenant_admin:graph_link",
			unlink: "tenant_admin:graph_unlink",
			repairUnlink: "tenant_admin:graph_repair_unlink",
			heightRepair: "tenant_admin:graph_height_repair",
			release: "tenant_admin:graph_release",
		},
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: [],
	});
}

async function openWorld(groups = "[]") {
	const database = new PGlite();
	const policy = graphPolicy();
	const tables = hierarchyControlTables(PROFILE);
	await database.exec(`CREATE TABLE public.project (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	const resource = {
		resourceType: "project",
		table: ["public", "project"] as const,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		hierarchyControl: PROFILE,
		resourceFromRow: () => {
			throw new Error("unused");
		},
	} as const;
	for (const migration of createResourceSharingMigrations(resource))
		await database.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
	for (const migration of createPolicyCatalogRegistrationMigrations({
		policyStore: POLICY_STORE,
		profiles: [PROFILE],
	}))
		await database.exec(migration.sql);
	await database.exec(`CREATE TABLE public.tenant_admin (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	await database.query(
		`INSERT INTO public.tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[TENANT],
	);
	await database.exec(`CREATE TABLE public.identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	await database.query(
		`INSERT INTO public.identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::jsonb, $3::jsonb, '{}'::jsonb, NULL)`,
		[
			TENANT,
			JSON.stringify([
				{ subject: ACTOR, role: "control", scope: { resource: ADMIN, appliesTo: "self" } },
			]),
			groups,
		],
	);
	const executor = pgliteExecutor(database);
	const store = createPostgresPolicyStore({ executor, ...POLICY_STORE });
	const digest = policyDigest(policy);
	const at = new Date("2026-01-01T00:00:00.000Z");
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: ACTOR },
		audit: {
			id: "00000000-0000-4000-8000-000000000011",
			action: "policy.version_saved",
			digest,
			actor: ACTOR,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	expect(
		await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: ACTOR,
			audit: {
				id: "00000000-0000-4000-8000-000000000012",
				action: "policy.activated",
				digest,
				actor: ACTOR,
				occurredAt: at,
			},
		}),
	).toMatchObject({ status: "activated" });
	const integrity = createPostgresBootstrapIntegrity({
		profile: PROFILE,
		policyStore: POLICY_STORE,
		descriptor: {
			resourceType: "tenant_admin",
			schema: "public",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	const identity = createPostgresLocalIdentityProjection({
		table: ["public", "identity_projection"],
	});
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				folder: {
					adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
					ownershipRole: "folder_owner",
					memberRoles: { member: "folder_member" },
					actions: { read: "folder:read", delete: "folder:delete", move: "folder:move" },
					management: {
						members: "folder:manage",
						invitations: "folder:manage",
						ownership: "folder:manage",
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
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		seed: "require-active",
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const commands = commandsFor(policy);
	const authority = {
		actor: ACTOR,
		commands,
		integrity,
		policyStore: store,
		sharing,
		identity,
		registry: () => ({
			async readEndpoint(group: ResourceRef) {
				return group.id === "missing"
					? { present: false as const }
					: { present: true as const, incarnation: "1" };
			},
		}),
	};
	const options: PostgresGroupGraphFacadeOptions = {
		executor,
		tables,
		teamType: "team",
		identityStability: "registry_incarnation",
		authority,
		serializableRetry: { attempts: 3 },
	};
	const confirmation = {
		executor,
		tables,
		teamType: "team" as const,
		identityStability: "registry_incarnation" as const,
		integrity,
		serializableRetry: { attempts: 3 },
	};
	return {
		database,
		executor,
		tables,
		integrity,
		store,
		sharing,
		commands,
		identity,
		policy,
		facade: createPostgresGroupGraphFacade(options),
		options,
		confirmation,
	};
}

describe("postgres group graph facade coverage", () => {
	test("construction rejects a foreign integrity, store, identity, actor, or command object", async () => {
		const world = await openWorld();
		const base = world.options;
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: { ...base.authority, integrity: {} as never },
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				tables: hierarchyControlTables({ schema: "public", prefix: "other_control" }),
			}),
		).toThrow(TypeError);
		const otherStore = createPostgresPolicyStore({
			executor: world.executor,
			schema: "public",
			tablePrefix: "rolebook",
		});
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: { ...base.authority, policyStore: otherStore },
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: {
					...base.authority,
					integrity: createPostgresBootstrapIntegrity({
						profile: PROFILE,
						policyStore: { schema: "public", tablePrefix: "otherstore" },
						descriptor: {
							resourceType: "tenant_admin",
							schema: "public",
							table: "tenant_admin",
							tenantColumn: "workspace_id",
							idColumn: "id",
							versionColumn: "version",
							incarnationColumn: "incarnation",
						},
					}),
				},
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: { ...base.authority, identity: {} as never },
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: { ...base.authority, actor: { type: "user", id: "" } },
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresGroupGraphFacade({
				...base,
				authority: {
					...base.authority,
					commands: { ...base.authority.commands, providers: undefined as never },
				},
			}),
		).toThrow(TypeError);
		const withProvider = createPostgresGroupGraphFacade({
			...base,
			authority: {
				...base.authority,
				commands: {
					...base.authority.commands,
					providers: [
						{
							id: "local",
							graphIndependent: true,
							factPaths: ["subject.attribute"],
							factTypes: ["attribute"],
						},
					],
				},
			},
		});
		expect(typeof withProvider.activate).toBe("function");
		await expect(
			confirmPostgresGroupGraphIntegrity(
				{ ...world.options, integrity: {} as never },
				{ tenantId: TENANT, starts: [] },
			),
		).rejects.toThrow(TypeError);
		await expect(
			confirmPostgresGroupGraphIntegrity(world.confirmation, { tenantId: "", starts: [] }),
		).rejects.toMatchObject({ reason: "profile_unbound" });
		await expect(
			confirmPostgresGroupGraphIntegrity(world.confirmation, {
				tenantId: TENANT,
				starts: Array.from({ length: 65 }, (_, index) => ({ type: "team", id: `t${index}` })),
			}),
		).rejects.toMatchObject({ reason: "budget" });
		await expect(
			confirmPostgresGroupGraphIntegrity(world.confirmation, {
				tenantId: TENANT,
				starts: [{ type: "team", id: "" }],
			}),
		).rejects.toMatchObject({ reason: "graph_corrupt" });
		await expect(
			confirmPostgresGroupGraphIntegrity(
				{
					...world.confirmation,
					tables: hierarchyControlTables({ schema: "public", prefix: "other_control" }),
				},
				{ tenantId: TENANT, starts: [] },
			),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		await world.database.close();
	});

	test("activates, links through an empty endpoint, and refuses the wrong lifecycle", async () => {
		const world = await openWorld();
		expect(await world.facade.activate(TENANT)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		await expect(world.facade.activate(TENANT)).rejects.toMatchObject({
			reason: "profile_mismatch",
		});
		expect(await world.facade.link(TENANT, CHILD, PARENT)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(await world.facade.link(TENANT, CHILD, { type: "team", id: "missing" })).toMatchObject({
			status: "refused",
		});
		expect(await world.facade.unlink(TENANT, CHILD, PARENT)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		await expect(world.facade.repairUnlink(TENANT, CHILD, PARENT)).rejects.toMatchObject({
			reason: "lifecycle_mismatch",
		});
		await expect(world.facade.repairBatch(TENANT, true, 10)).rejects.toMatchObject({
			reason: "lifecycle_mismatch",
		});
		await expect(world.facade.release(TENANT)).rejects.toMatchObject({
			reason: "lifecycle_mismatch",
		});
		const fresh = await openWorld();
		await expect(fresh.facade.link(TENANT, CHILD, PARENT)).rejects.toMatchObject({
			reason: "profile_unbound",
		});
		expect(
			await confirmPostgresGroupGraphIntegrity(fresh.confirmation, {
				tenantId: TENANT,
				starts: [CHILD],
			}),
		).toMatchObject({ status: "applied", effect: "unchanged" });
		await fresh.database.close();
		await world.database.close();
	});

	test("seals both control reads after the graph lock token advances", async () => {
		const world = await openWorld();
		try {
			await world.facade.activate(TENANT);
			const executor: ParameterizedSqlExecutor = {
				...world.executor,
				transaction: (options, work) =>
					world.executor.transaction(options, async (tx) => {
						await tx.query(
							"UPDATE identity_projection SET expires_at = transaction_timestamp() + interval '1 hour'",
						);
						let advanced = false;
						return work(
							asSerializablePostgresTransaction({
								...tx,
								query(sql, values) {
									if (sql.includes("SET lock_token = lock_token + 1")) advanced = true;
									if (sql.includes("clock_timestamp()")) {
										expect(advanced).toBe(true);
										expect(values?.[0]).toHaveLength(2);
										sql = sql.replace(
											"clock_timestamp()",
											"transaction_timestamp() + interval '1 hour'",
										);
									}
									return tx.query(sql, values);
								},
							}),
						);
					}),
			};
			const facade = createPostgresGroupGraphFacade({ ...world.options, executor });
			await expect(facade.link(TENANT, CHILD, PARENT)).rejects.toMatchObject({
				reason: "identity_unavailable",
			});
			expect(await world.facade.link(TENANT, CHILD, PARENT)).toMatchObject({ effect: "change" });
		} finally {
			await world.database.close();
		}
	});

	test("an ineligible actor is denied, and confirmation then repair and release run", async () => {
		const world = await openWorld();
		expect(await world.facade.activate(TENANT)).toMatchObject({ effect: "activated" });
		expect(await world.facade.link(TENANT, CHILD, PARENT)).toMatchObject({ effect: "change" });
		await world.database.query(
			`UPDATE public.identity_projection SET eligible = false, revision = revision + 1 WHERE id = 'ada'`,
		);
		expect(await world.facade.link(TENANT, CHILD, PARENT)).toMatchObject({ status: "denied" });
		await world.database.query(
			`UPDATE public.identity_projection SET eligible = true, revision = revision + 1 WHERE id = 'ada'`,
		);
		const wrongDigest = `sha256:${"cd".repeat(32)}`;
		await world.database.query(
			`UPDATE ${quoteIdentifier(world.tables.groupGraph)} SET bootstrap_descriptor = $2 WHERE tenant_id = $1`,
			[TENANT, wrongDigest],
		);
		await expect(
			confirmPostgresGroupGraphIntegrity(world.confirmation, { tenantId: TENANT, starts: [CHILD] }),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		await world.database.query(
			`UPDATE ${quoteIdentifier(world.tables.groupGraph)} SET bootstrap_descriptor = $2 WHERE tenant_id = $1`,
			[TENANT, world.integrity.descriptorDigest],
		);
		await world.database.query(
			`UPDATE ${quoteIdentifier(world.tables.groupNode)} SET down = 9 WHERE group_id = 'design'`,
		);
		expect(
			await confirmPostgresGroupGraphIntegrity(world.confirmation, {
				tenantId: TENANT,
				starts: [CHILD],
			}),
		).toMatchObject({ status: "applied", effect: "quarantined" });
		await expect(world.facade.link(TENANT, CHILD, PARENT)).rejects.toMatchObject({
			reason: "graph_quarantined",
		});
		expect(await world.facade.repairUnlink(TENANT, CHILD, PARENT)).toMatchObject({
			status: "applied",
		});
		expect(await world.facade.repairBatch(TENANT, true, 10)).toMatchObject({ status: "applied" });
		expect(await world.facade.repairBatch(TENANT, false, 10)).toMatchObject({ status: "applied" });
		expect(await world.facade.release(TENANT)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		await world.database.close();
	});

	test("an admitted hierarchy is rechecked and activation raises its protocol floor", async () => {
		const world = await openWorld();
		const active = await world.database.query<{ digest: string }>(
			`SELECT digest FROM public.rolebook_policy_active`,
		);
		const catalog = await world.database.query<{ generation: string }>(
			`SELECT catalog_generation::text AS generation FROM public.rolebook_policy_header`,
		);
		const digest = active.rows[0]?.digest;
		const generation = catalog.rows[0]?.generation;
		if (!digest || !generation) throw new Error("policy identity missing");
		await world.database.query(
			`UPDATE ${quoteIdentifier(world.tables.tenantKeyCodec)} SET state = 'bound', codec = 'text' WHERE profile_id = $1`,
			[world.tables.profileId],
		);
		await world.database.query(
			`INSERT INTO ${quoteIdentifier(world.tables.barrier)} (tenant_id) VALUES ($1)`,
			[TENANT],
		);
		const admission = quoteIdentifier(world.tables.admission);
		await world.database.query(
			`INSERT INTO ${admission} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation,
  policy_generation, tenant_roles_revision, enrolled_types, inheriting_types, bootstrap_type, bootstrap_id,
  bootstrap_incarnation, bootstrap_descriptor_digest, policy_store_id, policy_control_profile_id,
  policy_active_digest, policy_catalog_generation
) VALUES (
  $1, 'building', 1, 'epoch-1', 1, 'cfg-1', 0, 0, '[]', '[]', 'tenant_admin', 'admin', '1', $2, $3, $4, $5, $6::bigint
)`,
			[
				TENANT,
				world.integrity.descriptorDigest,
				world.integrity.policyStoreId,
				world.tables.profileId,
				digest,
				generation,
			],
		);
		await expect(world.facade.activate(TENANT)).rejects.toMatchObject({ reason: "building" });
		await world.database.query(
			`UPDATE ${admission} SET state = 'quarantined', resumes_state = 'building', quarantine_reason = 'malformed_row' WHERE tenant_id = $1`,
			[TENANT],
		);
		await expect(world.facade.activate(TENANT)).rejects.toMatchObject({ reason: "quarantined" });
		await world.database.close();

		const mismatch = await openWorld();
		await mismatch.database.query(
			`UPDATE ${quoteIdentifier(mismatch.tables.tenantKeyCodec)} SET state = 'bound', codec = 'text' WHERE profile_id = $1`,
			[mismatch.tables.profileId],
		);
		await mismatch.database.query(
			`INSERT INTO ${quoteIdentifier(mismatch.tables.barrier)} (tenant_id) VALUES ($1)`,
			[TENANT],
		);
		await mismatch.database.query(
			`INSERT INTO ${quoteIdentifier(mismatch.tables.admission)} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation,
  policy_generation, tenant_roles_revision, enrolled_types, inheriting_types, bootstrap_type, bootstrap_id,
  bootstrap_incarnation, bootstrap_descriptor_digest, policy_store_id, policy_control_profile_id,
  policy_active_digest, policy_catalog_generation
) VALUES (
  $1, 'active', 1, 'epoch-1', 1, 'cfg-1', 0, 0, '[]', '[]', 'tenant_admin', 'admin', '1', $2, $3, $4, $5, $6::bigint
)`,
			[
				TENANT,
				`sha256:${"cd".repeat(32)}`,
				mismatch.integrity.policyStoreId,
				mismatch.tables.profileId,
				digest,
				generation,
			],
		);
		await expect(
			confirmPostgresGroupGraphIntegrity(mismatch.confirmation, { tenantId: TENANT, starts: [] }),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		await mismatch.database.close();

		const raised = await openWorld();
		await raised.database.query(
			`UPDATE ${quoteIdentifier(raised.tables.tenantKeyCodec)} SET state = 'bound', codec = 'text' WHERE profile_id = $1`,
			[raised.tables.profileId],
		);
		await raised.database.query(
			`INSERT INTO ${quoteIdentifier(raised.tables.barrier)} (tenant_id) VALUES ($1)`,
			[TENANT],
		);
		await raised.database.query(
			`INSERT INTO ${quoteIdentifier(raised.tables.admission)} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation,
  policy_generation, tenant_roles_revision, enrolled_types, inheriting_types, bootstrap_type, bootstrap_id,
  bootstrap_incarnation, bootstrap_descriptor_digest, policy_store_id, policy_control_profile_id,
  policy_active_digest, policy_catalog_generation
) VALUES (
  $1, 'active', 1, 'epoch-1', 1, 'cfg-1', 0, 0, '[]', '[]', 'tenant_admin', 'admin', '1', $2, $3, $4, $5, $6::bigint
)`,
			[
				TENANT,
				raised.integrity.descriptorDigest,
				raised.integrity.policyStoreId,
				raised.tables.profileId,
				digest,
				generation,
			],
		);
		expect(await raised.facade.activate(TENANT)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const floor = await raised.database.query<{ protocol_floor: number }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(raised.tables.admission)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(Number(floor.rows[0]?.protocol_floor)).toBe(2);
		await raised.database.close();
	});

	test("a team-typed group and a sticky enrollment refuse before the command", async () => {
		const grouped = await openWorld(JSON.stringify([{ type: "team", id: "design" }]));
		await expect(grouped.facade.activate(TENANT)).rejects.toMatchObject({
			reason: "identity_unavailable",
		});
		await grouped.database.close();

		const world = await openWorld();
		await world.database.query(
			`UPDATE ${quoteIdentifier(world.tables.barrier)} SET enrollment_lifecycle = 1 WHERE tenant_id = $1`,
			[TENANT],
		);
		const inserted = await world.database.query(
			`INSERT INTO ${quoteIdentifier(world.tables.barrier)} (tenant_id, enrollment_lifecycle)
VALUES ($1, 1) ON CONFLICT (tenant_id) DO UPDATE SET enrollment_lifecycle = 1`,
			[TENANT],
		);
		expect(inserted.affectedRows ?? inserted.rows.length).toBeGreaterThanOrEqual(0);
		await expect(world.facade.activate(TENANT)).rejects.toMatchObject({ reason: "corrupt" });
		await world.database.close();
	});

	test("activation stores one configuration digest, and a reordered provider list stays that binding", async () => {
		const world = await openWorld();
		const actions = {
			activate: "tenant_admin:graph_activate",
			link: "tenant_admin:graph_link",
			unlink: "tenant_admin:graph_unlink",
			repairUnlink: "tenant_admin:graph_repair_unlink",
			heightRepair: "tenant_admin:graph_height_repair",
			release: "tenant_admin:graph_release",
		} as const;
		const providers = [
			{
				id: "local",
				graphIndependent: true as const,
				factPaths: ["z", "a"],
				factTypes: ["local", "beta"],
			},
		];
		const bootstrap = {
			policyStore: POLICY_STORE,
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
		const issuer = postgresLocalProjectionIssuer(world.identity.identity);
		if (!issuer) throw new Error("missing projection");
		const projection = {
			engine: issuer.engine,
			factType: issuer.factType,
			source: issuer.source,
			groupSubjectTypes: issuer.groupSubjectTypes,
		};
		const commandInput = {
			bootstrapType: "tenant_admin",
			actions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers,
		} as const;
		const configurationId = groupGraphControlConfigurationIdentity({
			profileId: world.tables.profileId,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: defineGroupGraphCommands(world.policy, commandInput),
			projection,
		});
		const reordered = groupGraphControlConfigurationIdentity({
			profileId: world.tables.profileId,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: defineGroupGraphCommands(world.policy, {
				...commandInput,
				providers: [
					{
						id: "local",
						graphIndependent: true,
						factPaths: ["a", "z"],
						factTypes: ["beta", "local"],
					},
				],
			}),
			projection,
		});
		expect(reordered).toBe(configurationId);
		const control = {
			executor: world.executor,
			profile: PROFILE,
			teamType: "team" as const,
			identityStability: "registry_incarnation" as const,
			actor: ACTOR,
			policy: world.policy,
			bootstrapType: "tenant_admin",
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			policyStore: world.store,
			sharing: world.sharing,
			identity: world.identity,
			bootstrap,
			registry: world.options.authority.registry,
		};
		const admitted = createPostgresGroupGraphControl({ ...control, actions, providers });
		expect(await admitted.facade.activate(TENANT)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const stored = await world.executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${quoteIdentifier(admitted.tables.groupGraph)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(stored.rows[0]?.control_configuration).toBe(configurationId);
		expect(stored.rows[0]?.control_configuration).toHaveLength(71);
		const equivalent = createPostgresGroupGraphControl({
			...control,
			actions,
			providers: [
				{
					id: "local",
					graphIndependent: true,
					factPaths: ["a", "z"],
					factTypes: ["beta", "local"],
				},
			],
		});
		expect(await equivalent.facade.link(TENANT, CHILD, PARENT)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		const swapped = createPostgresGroupGraphControl({
			...control,
			actions: { ...actions, link: actions.unlink, unlink: actions.link },
			providers,
		});
		await expect(
			swapped.facade.link(TENANT, CHILD, { type: "team", id: "other" }),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		const edges = await world.executor.query<{ child_id: string }>(
			`SELECT child_id FROM ${quoteIdentifier(admitted.tables.groupEdge)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(edges.rows).toEqual([{ child_id: CHILD.id }]);
		await world.database.close();
	});
});
