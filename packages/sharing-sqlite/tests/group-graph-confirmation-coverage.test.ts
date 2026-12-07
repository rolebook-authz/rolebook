import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import {
	applyGroupGraphActivation,
	groupGraphControlConfigurationIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	admitSqliteGroupGraph,
	confirmAfterGraphCorruption,
	expandSqliteLineagePrincipals,
	expandSqliteLineageRead,
	qualifySqliteResolvedPrincipal,
	registerGraphCorruptionConfirmation,
} from "../src/group-graph-fence.js";
import { sqliteGroupGraphStore } from "../src/group-graph-sql.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	sqliteHierarchySession,
} from "../src/hierarchy-store.js";
import { createSqliteSharingAdapter } from "../src/index.js";
import { quoteIdentifier } from "../src/schema.js";

const TENANT = "tenantconfirm";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const TEAM: ResourceRef = { type: "team", id: "design" };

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
		engine: "sqlite" as const,
		factType: "rolebook.sqlite.local-projection.v1",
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

describe("sqlite graph confirmation coverage", () => {
	test("no control profile and no graph option stays a flat admission", async () => {
		const executor = createBunSqliteExecutor(new Database(":memory:"));
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			const gate = await admitSqliteGroupGraph(
				{
					writerBarrier: undefined,
					groupSubjectTypes: new Set<string>(),
					options: {},
				} as unknown as Parameters<typeof admitSqliteGroupGraph>[0],
				tx,
				TENANT,
			);
			expect(gate).toEqual({ kind: "flat" });
		});
	});

	test("structural corruption is confirmed once, and a failed confirmation makes no claim", async () => {
		const database = new Database(":memory:");
		const tables = hierarchyControlTables();
		for (const migration of createHierarchyControlMigrations()) database.run(migration.sql);
		const executor = createBunSqliteExecutor(database);
		const integrity = createSqliteBootstrapIntegrity({
			controlPrefix: tables.prefix,
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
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
			groupType: "team",
			identityStability: "registry_incarnation" as const,
		};
		const bound = graphControl("store", tables.profileId);
		expect(bound.reordered).toBe(bound.configurationId);
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier(TENANT, "exclusive");
			const store = sqliteGroupGraphStore(tx, tables, profile);
			expect(
				await applyGroupGraphActivation(
					{
						store,
						profile,
						held: Object.freeze({
							barrier: "exclusive" as const,
							graph: "exclusive" as const,
							authorizedAction: "activate" as const,
						}),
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
				down: 5,
				parentSetRevision: "1",
				registryIncarnation: "1",
			});
		});
		const stored = await executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			[TENANT],
		);
		expect(stored.rows[0]?.control_configuration).toBe(bound.configurationId);

		const source = directory();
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
		} as unknown as Parameters<typeof expandSqliteLineagePrincipals>[0];

		const corrupt = async (
			context: Parameters<typeof expandSqliteLineagePrincipals>[0],
		): Promise<unknown> => {
			try {
				await executor.transaction({ behavior: "immediate" }, (tx) =>
					expandSqliteLineagePrincipals(context, tx, TENANT, [ACTOR]),
				);
			} catch (error) {
				return error;
			}
			throw new Error("expected structural corruption");
		};

		const mismatch = await corrupt(hand);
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
		const failing = {
			...hand,
			options: failingOptions,
		} as unknown as Parameters<typeof expandSqliteLineagePrincipals>[0];
		let failed = 0;
		registerGraphCorruptionConfirmation(failingOptions, async () => {
			failed += 1;
			throw new Error("confirmation store unavailable");
		});
		await expect(
			confirmAfterGraphCorruption(failingOptions, await corrupt(failing)),
		).resolves.toBeUndefined();
		expect(failed).toBe(1);

		const recordedOptions = {
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				directory: source,
			},
		};
		const recorded = {
			...hand,
			options: recordedOptions,
		} as unknown as Parameters<typeof expandSqliteLineagePrincipals>[0];
		const seen: ResourceRef[][] = [];
		registerGraphCorruptionConfirmation(recordedOptions, async (_tenantId, starts) => {
			seen.push([...starts]);
		});
		await confirmAfterGraphCorruption(recordedOptions, await corrupt(recorded));
		expect(seen).toEqual([[TEAM]]);
		await confirmAfterGraphCorruption(recordedOptions, mismatch);
		expect(seen).toEqual([[TEAM]]);

		const project = {
			resourceType: "project",
			table: "project",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: () => {
				throw new Error("unused");
			},
		} as const;
		const adapter = createSqliteSharingAdapter({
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
		const authority = getSqliteAdapterAuthority(adapter);
		if (!authority) throw new Error("adapter authority missing");
		await confirmAfterGraphCorruption(authority.options, await corrupt(authority));
		const state = database
			.query<{ state: string }, [string]>(
				`SELECT state FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			)
			.get(TENANT);
		expect(state?.state).toBe("quarantined");
	});

	test("a resolution without an eligible principal is unchanged, and a group principal is not expanded", async () => {
		const context = {
			options: {
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation" as const,
				},
			},
		} as Parameters<typeof qualifySqliteResolvedPrincipal>[0];
		const tx = {} as Parameters<typeof qualifySqliteResolvedPrincipal>[1];
		expect(await qualifySqliteResolvedPrincipal(context, tx, TENANT, null)).toBeNull();
		const bare = { note: "no principal" };
		expect(await qualifySqliteResolvedPrincipal(context, tx, TENANT, bare)).toBe(bare);
		const ineligible = { principal: { eligible: false, subject: ACTOR } };
		expect(await qualifySqliteResolvedPrincipal(context, tx, TENANT, ineligible)).toBe(ineligible);
		const group = {
			principal: {
				eligible: true,
				group: true,
				subject: TEAM,
				tenantScope: { type: "tenant", id: TENANT },
				assignments: [],
			},
		};
		expect(await qualifySqliteResolvedPrincipal(context, tx, TENANT, group)).toBe(group);
	});

	test("expansion selects an inspected member target without treating it as lineage or actor cap", async () => {
		const database = new Database(":memory:");
		const tables = hierarchyControlTables();
		for (const migration of createHierarchyControlMigrations()) database.run(migration.sql);
		const executor = createBunSqliteExecutor(database);
		const integrity = createSqliteBootstrapIntegrity({
			controlPrefix: tables.prefix,
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		});
		const bound = graphControl("store", tables.profileId);
		const kept = { type: "user", id: "kept" };
		const ops = { type: "org", id: "ops" };
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier(TENANT, "exclusive");
			const store = sqliteGroupGraphStore(tx, tables, {
				tenantId: TENANT,
				profileId: tables.profileId,
				groupType: "team",
				identityStability: "registry_incarnation",
			});
			expect(
				await applyGroupGraphActivation(
					{
						store,
						profile: {
							tenantId: TENANT,
							profileId: tables.profileId,
							groupType: "team",
							identityStability: "registry_incarnation",
						},
						held: Object.freeze({
							barrier: "exclusive" as const,
							graph: "exclusive" as const,
							authorizedAction: "activate" as const,
						}),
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
			const context = {
				writerBarrier: tables,
				groupSubjectTypes: new Set(["team"]),
				options: {
					groupGraph: {
						teamType: "team",
						identityStability: "registry_incarnation" as const,
						directory: directory(),
						integrity,
					},
				},
			} as unknown as Parameters<typeof expandSqliteLineagePrincipals>[0];
			// ROLEBOOK-111: a read target joins the row selection and is attested, never lineage.
			const read = await expandSqliteLineageRead(context, tx, TENANT, [ACTOR, ops], kept);
			expect(read.principals).toEqual([ACTOR, ops, TEAM, kept]);
			expect(read.decision?.groups).toEqual([TEAM]);
			expect(read.decision?.inspected).toEqual(kept);
			expect(Object.isFrozen(read.decision?.inspected)).toBe(true);
			// A target already selected (the subject, a lineage group) adds no row but is attested.
			for (const target of [ACTOR, TEAM]) {
				const selected = await expandSqliteLineageRead(context, tx, TENANT, [ACTOR, ops], target);
				expect(selected.principals).toEqual([ACTOR, ops, TEAM]);
				expect(selected.decision?.inspected).toEqual(target);
			}
			expect(await expandSqliteLineagePrincipals(context, tx, TENANT, [ACTOR, ops])).toEqual([
				ACTOR,
				ops,
				TEAM,
			]);
			const all = await expandSqliteLineageRead(context, tx, TENANT, [ACTOR], "all");
			expect(all.principals).toEqual([ACTOR, TEAM]);
			expect(all.decision?.inspected).toBe("all");
			expect(
				(await expandSqliteLineageRead(context, tx, TENANT, [ACTOR])).decision,
			).not.toHaveProperty("inspected");
			// 64 effective directory teams plus one separately inspected target must not trip
			// `principal_cap`; an extra non-team actor group (65 effective actor groups) still must.
			const sixtyFour = Array.from({ length: 64 }, (_, index) => ({
				type: "team",
				id: `g-${String(index).padStart(2, "0")}`,
			}));
			const fullActorContext = {
				writerBarrier: tables,
				groupSubjectTypes: new Set(["team"]),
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
						integrity,
					},
				},
			} as unknown as Parameters<typeof expandSqliteLineagePrincipals>[0];
			const sixtyFourRead = await expandSqliteLineageRead(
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
				expandSqliteLineageRead(fullActorContext, tx, TENANT, [ACTOR, ops], kept),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		});
		database.close();
	});
});
