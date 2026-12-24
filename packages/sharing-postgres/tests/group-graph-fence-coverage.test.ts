/**
 * Admission and confirmation branches the command integration test does not enter:
 * a flat profile, a quarantined graph, and a confirmation that fails closed.
 */
import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	groupGraphControlConfigurationIdentity,
	structuralGraphCorrupt,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import {
	admitPostgresGroupGraph,
	confirmAfterGraphCorruption,
	expandPostgresLineagePrincipals,
	expandPostgresLineageRead,
	fencePostgresGroupLineage,
	qualifyPostgresGraphPrincipal,
	qualifyPostgresResolvedPrincipal,
	lockPostgresGraphMembership,
	lockPostgresGraphSubjects,
	postgresGraphHeld,
	refusePostgresGraphLifecycle,
	registerGraphCorruptionConfirmation,
} from "../src/group-graph-fence.js";
import { postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	quoteIdentifier,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";

const TENANT = "tenantfence";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const TEAM: ResourceRef = { type: "team", id: "design" };
const PROFILE = { schema: "public", prefix: "rolebook_control" } as const;

function graphControl(policyStoreId: string, profileId: string) {
	const commands = {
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
		providers: [
			{
				id: "local",
				graphIndependent: true as const,
				factPaths: ["z", "a"],
				factTypes: ["local", "beta"],
			},
		],
	};
	const projection = {
		engine: "postgres" as const,
		factType: "rolebook.postgres.local-projection.v1",
		source: "coverage-projection",
		groupSubjectTypes: ["team"],
	};
	const configurationId = groupGraphControlConfigurationIdentity({
		profileId,
		teamType: "team",
		identityStability: "registry_incarnation",
		commands,
		projection,
	});
	const reordered = groupGraphControlConfigurationIdentity({
		profileId,
		teamType: "team",
		identityStability: "registry_incarnation",
		commands: {
			...commands,
			providers: [
				{
					id: "local",
					graphIndependent: true,
					factPaths: ["a", "z"],
					factTypes: ["beta", "local"],
				},
			],
		},
		projection,
	});
	return {
		configurationId,
		reordered,
		control: {
			bootstrapType: "tenant_admin",
			bootstrapId: "admin",
			bootstrapIncarnation: "1",
			policyStoreId,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			configurationId,
		},
	};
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

function directory() {
	return {
		async readDirectTeams(input: { readonly subject: ResourceRef }) {
			return input.subject.id === ACTOR.id ? [TEAM] : [];
		},
		async readEndpoint() {
			return { present: true as const, incarnation: "1" };
		},
	};
}

describe("the membership lock before the snapshot", () => {
	const contextOf = (groupDirectory: object) =>
		({
			options: { groupGraph: { directory: groupDirectory } },
		}) as unknown as Parameters<typeof lockPostgresGraphMembership>[0];

	test("a query after BEGIN is refused, and SET LOCAL is not", async () => {
		const database = new PGlite();
		await database.exec("CREATE TABLE team_member (team_id text NOT NULL)");
		const executor = pgliteExecutor(database);
		const context = contextOf({
			...directory(),
			async lockMembership(input: { readonly executor: ParameterizedSqlExecutor }) {
				await input.executor.query("LOCK TABLE team_member IN SHARE MODE");
			},
		});
		const after = (statement: string) =>
			executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.query(statement);
				await lockPostgresGraphMembership(context, tx);
				return (await tx.query("SELECT current_setting('app.tenant_id', true) AS tenant")).rows[0]
					?.tenant;
			});
		await expect(after("SELECT set_config('app.tenant_id', 'acme', true)")).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
			reason: "unsupported_isolation",
		});
		expect(await after("SET LOCAL app.tenant_id = 'acme'")).toBe("acme");
		await database.close();
	});

	test("a query after BEGIN is refused when only the governance direct table is locked", async () => {
		const database = new PGlite();
		await database.exec("CREATE TABLE gov_direct_group (subject_id text NOT NULL)");
		const executor = pgliteExecutor(database);
		const context = { options: {} } as unknown as Parameters<typeof lockPostgresGraphMembership>[0];
		const after = (statement: string) =>
			executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.query(statement);
				await lockPostgresGraphMembership(context, tx, "gov_direct_group");
				return "locked";
			});
		await expect(after("SELECT 1")).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
			reason: "unsupported_isolation",
		});
		expect(await after("SET LOCAL app.tenant_id = 'acme'")).toBe("locked");
		await database.close();
	});

	test("a directory without the lock works, and is reported once", async () => {
		const statements: string[] = [];
		const tx = {
			async query(sql: string) {
				statements.push(sql);
				return { rows: [], rowCount: 0 };
			},
		} as unknown as ParameterizedSqlExecutor;
		const original = console.warn;
		const warnings: unknown[] = [];
		console.warn = (message: unknown) => {
			warnings.push(message);
			throw new Error("a broken console must not fail the write");
		};
		try {
			const context = contextOf(directory());
			await lockPostgresGraphMembership(context, tx);
			await lockPostgresGraphMembership(context, tx);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("lockMembership");
			await lockPostgresGraphMembership(contextOf(directory()), tx);
			expect(warnings).toHaveLength(2);
		} finally {
			console.warn = original;
		}
		expect(statements).toEqual([]);
	});
});

describe("postgres group graph fence coverage", () => {
	test("admission stays flat until a profile and a graph option both exist", async () => {
		const database = new PGlite();
		const executor = pgliteExecutor(database);
		const bare = {
			writerBarrier: undefined,
			groupSubjectTypes: new Set<string>(),
			options: {},
		} as unknown as Parameters<typeof admitPostgresGroupGraph>[0];
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(await admitPostgresGroupGraph(bare, tx, TENANT)).toEqual({ kind: "flat" });
			expect(
				await fencePostgresGroupLineage(bare, tx, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
					facts: [],
				}),
			).toBe("ok");
			await expect(
				admitPostgresGroupGraph(
					{
						...bare,
						options: {
							groupGraph: {
								teamType: "team",
								identityStability: "registry_incarnation",
								directory: directory(),
							},
						},
					} as unknown as Parameters<typeof admitPostgresGroupGraph>[0],
					tx,
					TENANT,
				),
			).rejects.toMatchObject({ reason: "profile_unbound" });
		});
		await database.close();
	});

	test("a present graph without the option is a mismatch, and quarantine refuses the read", async () => {
		const database = new PGlite();
		const tables = hierarchyControlTables(PROFILE);
		for (const migration of createHierarchyControlMigrations(PROFILE))
			await database.exec(migration.sql);
		const executor = pgliteExecutor(database);
		const integrity = createPostgresBootstrapIntegrity({
			profile: PROFILE,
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
		});
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team" as const,
			identityStability: "registry_incarnation" as const,
		};
		const bound = graphControl("store", tables.profileId);
		expect(bound.reordered).toBe(bound.configurationId);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await postgresHierarchySession(tx, tables).ensureBarrier(TENANT, "exclusive");
			expect(
				await applyGroupGraphActivation(
					{
						store: postgresGroupGraphStore(tx, tables, profile),
						profile,
						held: {
							barrier: "exclusive",
							graph: "exclusive",
							authorizedAction: "activate",
						},
					},
					{
						bootstrapDescriptor: integrity.descriptorDigest,
						control: bound.control,
					},
				),
			).toMatchObject({ effect: "activated" });
		});
		const stored = await executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(stored.rows[0]?.control_configuration).toBe(bound.configurationId);
		const unbound = {
			writerBarrier: tables,
			groupSubjectTypes: new Set(["team"]),
			options: {},
		} as unknown as Parameters<typeof admitPostgresGroupGraph>[0];
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(await admitPostgresGroupGraph(unbound, tx, "other-tenant")).toEqual({ kind: "flat" });
		});
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				admitPostgresGroupGraph(unbound, tx, TENANT),
			),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		const held = {
			writerBarrier: tables,
			groupSubjectTypes: new Set(["team"]),
			options: {
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation" as const,
					directory: directory(),
				},
			},
		} as unknown as Parameters<typeof admitPostgresGroupGraph>[0];
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(await postgresGraphHeld(held, tx, "other-tenant")).toBe(false);
			await refusePostgresGraphLifecycle(held, tx, ["other-tenant"]);
			await expect(
				fencePostgresGroupLineage(held, tx, {
					tenantId: TENANT,
					actor: TEAM,
					subjects: [],
					facts: [],
				}),
			).rejects.toMatchObject({ reason: "lineage_invalid" });
		});
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await postgresGroupGraphStore(tx, tables, profile).setState("quarantined");
		});
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				admitPostgresGroupGraph(held, tx, TENANT),
			),
		).rejects.toMatchObject({ reason: "graph_quarantined" });
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				refusePostgresGraphLifecycle(held, tx, [TENANT]),
			),
		).rejects.toMatchObject({ reason: "graph_quarantined" });
		await database.close();
	});

	test("structural corruption is confirmed once, and a failed confirmation makes no claim", async () => {
		const database = new PGlite();
		const tables = hierarchyControlTables(PROFILE);
		for (const migration of createHierarchyControlMigrations(PROFILE))
			await database.exec(migration.sql);
		const executor = pgliteExecutor(database);
		const integrity = createPostgresBootstrapIntegrity({
			profile: PROFILE,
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
		});
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team" as const,
			identityStability: "registry_incarnation" as const,
		};
		const bound = graphControl(integrity.policyStoreId, tables.profileId);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await postgresHierarchySession(tx, tables).ensureBarrier(TENANT, "exclusive");
			const store = postgresGroupGraphStore(tx, tables, profile);
			expect(
				await applyGroupGraphActivation(
					{
						store,
						profile,
						held: { barrier: "exclusive", graph: "exclusive", authorizedAction: "activate" },
					},
					{
						bootstrapDescriptor: integrity.descriptorDigest,
						control: bound.control,
					},
				),
			).toMatchObject({ effect: "activated" });
			await store.insertNode({
				tenantId: TENANT,
				profileId: tables.profileId,
				groupType: TEAM.type,
				groupId: TEAM.id,
				down: 0,
				parentSetRevision: "1",
				registryIncarnation: "1",
			});
		});
		const stored = await executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(stored.rows[0]?.control_configuration).toBe(bound.configurationId);
		const source = directory();
		const healthy = {
			writerBarrier: tables,
			groupSubjectTypes: new Set(["team"]),
			options: {
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation" as const,
					directory: source,
				},
			},
		} as unknown as Parameters<typeof expandPostgresLineagePrincipals>[0];
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const gate = await admitPostgresGroupGraph(healthy, tx, TENANT);
			if (gate.kind !== "nested" || gate.row === null) throw new Error("expected a live graph");
			const expanded = await expandPostgresLineagePrincipals(healthy, tx, TENANT, [
				ACTOR,
				{ type: "aaa", id: "1" },
				{ type: "aaa", id: "1" },
				{ type: "zzz", id: "1" },
			]);
			expect(expanded.map((principal) => principal.id)).toEqual(["ada", "1", "design", "1"]);
			// ROLEBOOK-111: a read target joins the row selection and is attested, never lineage.
			const kept = { type: "user", id: "kept" };
			const retained = await expandPostgresLineageRead(
				healthy,
				tx,
				TENANT,
				[ACTOR, { type: "user", id: "extra" }],
				kept,
			);
			expect(retained.principals.map((principal) => principal.id)).toEqual([
				"ada",
				"design",
				"extra",
				"kept",
			]);
			expect(retained.decision?.groups).toEqual([TEAM]);
			expect(retained.decision?.inspected).toEqual(kept);
			for (const target of [ACTOR, TEAM]) {
				const selected = await expandPostgresLineageRead(healthy, tx, TENANT, [ACTOR], target);
				expect(selected.principals).toEqual([ACTOR, TEAM]);
				expect(selected.decision?.inspected).toEqual(target);
			}
			const all = await expandPostgresLineageRead(healthy, tx, TENANT, [ACTOR], "all");
			expect(all.principals).toEqual([ACTOR, TEAM]);
			expect(all.decision?.inspected).toBe("all");
			expect(
				(await expandPostgresLineageRead(healthy, tx, TENANT, [ACTOR])).decision,
			).not.toHaveProperty("inspected");
			// 64 effective directory teams plus one separately inspected target must not trip
			// `principal_cap`; an extra non-team actor group (65 effective actor groups) still must.
			const sixtyFour = Array.from({ length: 64 }, (_, index) => ({
				type: "team",
				id: `g-${String(index).padStart(2, "0")}`,
			}));
			const fullActorContext = {
				...healthy,
				options: {
					groupGraph: {
						teamType: "team",
						identityStability: "registry_incarnation" as const,
						directory: {
							async readDirectTeams() {
								return sixtyFour;
							},
							async readEndpoint() {
								return { present: true as const, incarnation: "1" };
							},
						},
					},
				},
			} as unknown as Parameters<typeof expandPostgresLineageRead>[0];
			const sixtyFourRead = await expandPostgresLineageRead(
				fullActorContext,
				tx,
				TENANT,
				[ACTOR],
				kept,
			);
			expect(sixtyFourRead.principals).toHaveLength(66);
			expect(sixtyFourRead.decision?.groups).toHaveLength(64);
			expect(sixtyFourRead.decision?.inspected).toEqual(kept);
			await expect(
				expandPostgresLineageRead(
					fullActorContext,
					tx,
					TENANT,
					[ACTOR, { type: "org", id: "ops" }],
					kept,
				),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
			const principal = {
				eligible: true,
				subject: ACTOR,
				tenantScope: { type: "tenant", id: TENANT },
				assignments: [],
			};
			const ineligible = { ...principal, eligible: false };
			const grouped = { ...principal, subject: TEAM, group: true as const };
			expect(await qualifyPostgresGraphPrincipal(healthy, tx, TENANT, ineligible)).toBe(ineligible);
			expect(await qualifyPostgresGraphPrincipal(healthy, tx, TENANT, grouped)).toBe(grouped);
			const flat = {
				...healthy,
				options: {},
			} as unknown as Parameters<typeof qualifyPostgresGraphPrincipal>[0];
			expect(await qualifyPostgresGraphPrincipal(flat, tx, TENANT, principal)).toBe(principal);
			const qualified = await qualifyPostgresGraphPrincipal(healthy, tx, TENANT, principal);
			expect(qualified.groups?.map((group) => group.id)).toEqual(["design"]);
			expect(qualified.authorizationFacts).toHaveLength(2);
			expect(await qualifyPostgresResolvedPrincipal(healthy, tx, TENANT, null)).toBeNull();
			expect(await qualifyPostgresResolvedPrincipal(healthy, tx, TENANT, { note: true })).toEqual({
				note: true,
			});
			expect(
				await qualifyPostgresResolvedPrincipal(healthy, tx, TENANT, { principal: ineligible }),
			).toEqual({
				principal: ineligible,
			});
			expect(await qualifyPostgresResolvedPrincipal(flat, tx, TENANT, { principal })).toEqual({
				principal,
			});
			expect(
				await qualifyPostgresResolvedPrincipal(healthy, tx, TENANT, { principal }),
			).toMatchObject({
				principal: { subject: { id: ACTOR.id }, groups: [{ id: TEAM.id }] },
			});
			const throwing = {
				writerBarrier: tables,
				groupSubjectTypes: new Set(["team"]),
				options: {
					groupGraph: {
						teamType: "team",
						identityStability: "registry_incarnation" as const,
						directory: {
							async readDirectTeams() {
								return [TEAM];
							},
							readEndpoint() {
								throw structuralGraphCorrupt();
							},
						},
					},
				},
			} as unknown as Parameters<typeof expandPostgresLineagePrincipals>[0];
			await expect(
				expandPostgresLineagePrincipals(throwing, tx, TENANT, [ACTOR]),
			).rejects.toMatchObject({ reason: "graph_corrupt" });
			await lockPostgresGraphSubjects(healthy, tx, gate, {
				tenantId: TENANT,
				actor: ACTOR,
				subjects: [],
			});
			await tx.query(
				`UPDATE public.rolebook_control_group_node SET down = 5 WHERE tenant_id = $1 AND group_id = $2`,
				[TENANT, TEAM.id],
			);
			await expect(
				lockPostgresGraphSubjects(healthy, tx, gate, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
				}),
			).rejects.toMatchObject({ reason: "graph_corrupt" });
		});
		const handOptions = {
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				directory: source,
			},
		};
		const hand = {
			writerBarrier: tables,
			groupSubjectTypes: new Set(["team"]),
			options: handOptions,
		} as unknown as Parameters<typeof expandPostgresLineagePrincipals>[0];
		const corrupt = async (
			context: Parameters<typeof expandPostgresLineagePrincipals>[0],
		): Promise<unknown> => {
			try {
				await executor.transaction({ isolationLevel: "serializable" }, (tx) =>
					expandPostgresLineagePrincipals(context, tx, TENANT, [ACTOR]),
				);
			} catch (error) {
				return error;
			}
			throw new Error("expected structural corruption");
		};
		const mismatch = await corrupt(hand);
		expect(mismatch).toBeInstanceOf(HierarchyUnavailableError);
		let mismatched = false;
		registerGraphCorruptionConfirmation(handOptions, async () => {
			mismatched = true;
		});
		await confirmAfterGraphCorruption({ other: true }, mismatch);
		await confirmAfterGraphCorruption(handOptions, null);
		await confirmAfterGraphCorruption(handOptions, "untagged");
		expect(mismatched).toBe(false);

		const failingOptions = {
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				directory: source,
			},
		};
		let failed = 0;
		registerGraphCorruptionConfirmation(failingOptions, async () => {
			failed += 1;
			throw new Error("confirmation store unavailable");
		});
		await expect(
			confirmAfterGraphCorruption(
				failingOptions,
				await corrupt({
					...hand,
					options: failingOptions,
				} as unknown as Parameters<typeof expandPostgresLineagePrincipals>[0]),
			),
		).resolves.toBeUndefined();
		expect(failed).toBe(1);
		registerGraphCorruptionConfirmation(failingOptions, async () => {
			failed += 10;
		});

		const project = {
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
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: async () => true,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				directory: source,
				integrity,
			},
		});
		const authority = getPostgresAdapterAuthority(adapter);
		await confirmAfterGraphCorruption(authority.options, await corrupt(authority));
		const state = await database.query<{ state: string }>(
			`SELECT state FROM public.rolebook_control_group_graph WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(state.rows[0]?.state).toBe("quarantined");
		await database.close();
	});
});
