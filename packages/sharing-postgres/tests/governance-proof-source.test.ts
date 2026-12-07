import { expect, test } from "bun:test";
import { GovernanceLockRestart } from "@rolebook/sharing/internal/transaction-runtime";
import {
	bindPostgresGovernanceEffect,
	registerPostgresGovernanceResource,
	postgresGovernanceSourceProfiles,
} from "../src/governance-effect-binding.js";
import {
	postgresGovernancePrincipalClosure,
	postgresGovernanceProjection,
} from "../src/governance-proof-source.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";

const carol = { type: "user", id: "carol" } as const;
const now = 5_000;

test("group and identity sources are unavailable only when the caller says they are unbound", async () => {
	expect(
		await postgresGovernancePrincipalClosure({} as never, {
			schema: "app",
			tenantId: "w",
			subject: carol,
			groupSubjectTypes: new Set(["team"]),
		}),
	).toBe("unavailable");
	expect(
		await postgresGovernancePrincipalClosure({} as never, {
			schema: "app",
			tenantId: "w",
			subject: carol,
			groupSubjectTypes: [],
		}),
	).toEqual([carol]);
	expect(
		await postgresGovernancePrincipalClosure({} as never, {
			schema: "app",
			tenantId: "w",
			subject: carol,
		}),
	).toEqual([carol]);
	const base = {
		schema: "app",
		tenantId: "w",
		resourceType: "project",
		now,
		memberTable: "project_rolebook_member",
		ownerTable: "project_rolebook_owner",
		memberRoles: {},
	};
	let queries = 0;
	const empty = {
		query: async () => {
			queries += 1;
			return { rows: [] };
		},
	};
	expect(
		await postgresGovernanceProjection({} as never, {
			...base,
			identitySource: "none",
			lockedResource: "unbound",
		}),
	).toBe("unavailable");
	expect(queries).toBe(0);
	const absent = await postgresGovernanceProjection(empty as never, {
		...base,
		identitySource: "none",
	});
	expect(absent).toMatchObject({ identityAssignments: [], memberships: [], owners: [] });
	expect(queries).toBeGreaterThan(0);
});

test("source profiles keep identical ids on their own type and role map", async () => {
	const tables: Record<string, Record<string, unknown>[]> = {
		project_member: [
			{
				resource_id: "same",
				subject_type: "user",
				subject_id: "ada",
				role: "viewer",
				expires_at: null,
			},
		],
		project_owner: [{ resource_id: "same", subject_type: "user", subject_id: "ada" }],
		document_member: [
			{
				resource_id: "same",
				subject_type: "user",
				subject_id: "bea",
				role: "viewer",
				expires_at: null,
			},
		],
		document_owner: [{ resource_id: "same", subject_type: "user", subject_id: "bea" }],
	};
	const tx = {
		query: async (sql: string) => {
			const table = /FROM\s+(\S+)\s+WHERE/.exec(sql)?.[1]?.replaceAll('"', "") ?? "";
			return { rows: tables[table] ?? [] };
		},
	};
	const input = {
		schema: "app",
		tenantId: "w",
		resourceType: "project",
		now,
		memberTable: "project_member",
		ownerTable: "project_owner",
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		sourceProfiles: [
			{
				resourceType: "document",
				memberTable: "document_member",
				ownerTable: "document_owner",
				memberRoles: { viewer: "document_viewer" },
				ownershipRole: "document_owner",
			},
		],
	};
	const lockedResource = {
		parents: [{ type: "document", id: "same" }],
		attributes: {},
		hierarchyRevision: "r1",
	};
	expect(
		await postgresGovernanceProjection(tx as never, {
			...input,
			lockedResource,
			sourceProfiles: [],
		}),
	).toBe("unavailable");
	const postgres = await postgresGovernanceProjection(tx as never, { ...input, lockedResource });
	expect(postgres).toMatchObject({
		memberships: [
			{
				scope: { type: "project", id: "same" },
				subject: { type: "user", id: "ada" },
				policyRole: "project_viewer",
			},
			{
				scope: { type: "document", id: "same" },
				subject: { type: "user", id: "bea" },
				policyRole: "document_viewer",
			},
		],
		owners: [
			{
				scope: { type: "project", id: "same" },
				subject: { type: "user", id: "ada" },
				ownershipRole: "project_owner",
			},
			{
				scope: { type: "document", id: "same" },
				subject: { type: "user", id: "bea" },
				ownershipRole: "document_owner",
			},
		],
		identityAssignments: [],
		resourceType: "project",
	});
	if (postgres === "unavailable") throw new Error("missing projection");
	expect(Object.keys(postgres).sort()).toEqual([
		"identityAssignments",
		"lockedResource",
		"memberships",
		"owners",
		"resourceType",
	]);
	const shared = {
		query: async () => {
			throw new Error("shared table must be refused before a query");
		},
	};
	expect(
		await postgresGovernanceProjection(shared as never, {
			...input,
			sourceProfiles: [
				{
					resourceType: "document",
					memberTable: "project_member",
					ownerTable: "document_owner",
					memberRoles: { viewer: "document_viewer" },
					ownershipRole: "document_owner",
				},
			],
		}),
	).toBe("unavailable");
});

test("owner and member tables are acquired in physical order for either primary", async () => {
	const tables: Record<string, Record<string, unknown>[]> = {
		alpha_member: [
			{
				resource_id: "same",
				subject_type: "user",
				subject_id: "ann",
				role: "viewer",
				expires_at: null,
			},
		],
		alpha_owner: [{ resource_id: "same", subject_type: "user", subject_id: "ann" }],
		mid_member: [
			{
				resource_id: "same",
				subject_type: "user",
				subject_id: "mo",
				role: "viewer",
				expires_at: null,
			},
		],
		mid_owner: [{ resource_id: "same", subject_type: "user", subject_id: "mo" }],
		zeta_member: [
			{
				resource_id: "same",
				subject_type: "user",
				subject_id: "zed",
				role: "viewer",
				expires_at: null,
			},
		],
		zeta_owner: [{ resource_id: "same", subject_type: "user", subject_id: "zed" }],
	};
	const seen: string[] = [];
	const sqls: string[] = [];
	const tx = {
		query: async (sql: string) => {
			sqls.push(sql);
			const table = /FROM\s+(\S+)\s+WHERE/.exec(sql)?.[1]?.replaceAll('"', "") ?? "";
			seen.push(table);
			return { rows: tables[table] ?? [] };
		},
	};
	const physical = [
		"alpha_owner",
		"mid_owner",
		"zeta_owner",
		"alpha_member",
		"mid_member",
		"zeta_member",
	];
	const source = (resourceType: "alpha" | "mid" | "zeta") => ({
		resourceType,
		memberTable: `${resourceType}_member`,
		ownerTable: `${resourceType}_owner`,
		memberRoles: { viewer: `${resourceType}_viewer` },
		ownershipRole: `${resourceType}_owner`,
	});
	const project = async (
		resourceType: "alpha" | "mid" | "zeta",
		sourceProfiles: ReturnType<typeof source>[],
	) => {
		seen.length = 0;
		sqls.length = 0;
		return postgresGovernanceProjection(tx as never, {
			schema: "app",
			tenantId: "w",
			resourceType,
			now,
			memberTable: `${resourceType}_member`,
			ownerTable: `${resourceType}_owner`,
			memberRoles: { viewer: `${resourceType}_viewer` },
			ownershipRole: `${resourceType}_owner`,
			sourceProfiles,
		});
	};
	const zetaPrimary = await project("zeta", [source("mid"), source("alpha")]);
	expect(seen).toEqual(physical);
	expect(zetaPrimary).toMatchObject({
		resourceType: "zeta",
		memberships: [
			{
				scope: { type: "zeta", id: "same" },
				subject: { type: "user", id: "zed" },
				policyRole: "zeta_viewer",
			},
			{
				scope: { type: "mid", id: "same" },
				subject: { type: "user", id: "mo" },
				policyRole: "mid_viewer",
			},
			{
				scope: { type: "alpha", id: "same" },
				subject: { type: "user", id: "ann" },
				policyRole: "alpha_viewer",
			},
		],
		owners: [
			{
				scope: { type: "zeta", id: "same" },
				subject: { type: "user", id: "zed" },
				ownershipRole: "zeta_owner",
			},
			{
				scope: { type: "mid", id: "same" },
				subject: { type: "user", id: "mo" },
				ownershipRole: "mid_owner",
			},
			{
				scope: { type: "alpha", id: "same" },
				subject: { type: "user", id: "ann" },
				ownershipRole: "alpha_owner",
			},
		],
	});
	for (const sql of sqls) {
		expect(sql).toContain("FOR UPDATE");
		if (sql.includes("_owner")) {
			expect(sql).toContain("ORDER BY resource_id, subject_type, subject_id");
			expect(sql.includes(", role")).toBe(false);
		}
		if (sql.includes("_member"))
			expect(sql).toContain("ORDER BY resource_id, subject_type, subject_id, role");
	}
	const alphaPrimary = await project("alpha", [source("zeta"), source("mid")]);
	expect(seen).toEqual(physical);
	expect(alphaPrimary).toMatchObject({
		resourceType: "alpha",
		memberships: [
			{
				scope: { type: "alpha", id: "same" },
				subject: { type: "user", id: "ann" },
				policyRole: "alpha_viewer",
			},
			{
				scope: { type: "zeta", id: "same" },
				subject: { type: "user", id: "zed" },
				policyRole: "zeta_viewer",
			},
			{
				scope: { type: "mid", id: "same" },
				subject: { type: "user", id: "mo" },
				policyRole: "mid_viewer",
			},
		],
		owners: [
			{
				scope: { type: "alpha", id: "same" },
				subject: { type: "user", id: "ann" },
				ownershipRole: "alpha_owner",
			},
			{
				scope: { type: "zeta", id: "same" },
				subject: { type: "user", id: "zed" },
				ownershipRole: "zeta_owner",
			},
			{
				scope: { type: "mid", id: "same" },
				subject: { type: "user", id: "mo" },
				ownershipRole: "mid_owner",
			},
		],
	});
});

test("driver timestamps expire memberships and a later row is the observed witness", async () => {
	let role = "viewer";
	const tx = {
		query: async (sql: string) => {
			const table = /FROM\s+(\S+)\s+WHERE/.exec(sql)?.[1]?.replaceAll('"', "") ?? "";
			if (table !== "project_member") return { rows: [] };
			return {
				rows: [
					{
						resource_id: "p1",
						subject_type: "user",
						subject_id: "ada",
						role,
						expires_at: new Date(9_000),
					},
					{
						resource_id: "p1",
						subject_type: "user",
						subject_id: "bea",
						role: "viewer",
						expires_at: new Date(1_000),
					},
				],
			};
		},
	};
	const input = {
		schema: "app",
		tenantId: "w",
		resourceType: "project",
		now,
		memberTable: "project_member",
		ownerTable: "project_owner",
		memberRoles: { viewer: "project_viewer", editor: "project_editor" },
	};
	const live = await postgresGovernanceProjection(tx as never, input);
	if (live === "unavailable") throw new Error("missing projection");
	expect(live.memberships).toEqual([
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "ada" },
			policyRole: "project_viewer",
			expiresAt: 9_000,
		},
	]);
	expect(Object.keys(live).sort()).toEqual([
		"identityAssignments",
		"memberships",
		"owners",
		"resourceType",
	]);
	role = "editor";
	const changed = await postgresGovernanceProjection(tx as never, input);
	if (changed === "unavailable") throw new Error("missing projection");
	expect(changed.memberships).toEqual([
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "ada" },
			policyRole: "project_editor",
			expiresAt: 9_000,
		},
	]);
	const malformed = {
		query: async () => ({
			rows: [
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "ada",
					role: "viewer",
					expires_at: { seconds: 1 },
				},
			],
		}),
	};
	expect(await postgresGovernanceProjection(malformed as never, input)).toBe("unavailable");
});

test("a decimal expiry string stays live and projection errors reach the orchestrator", async () => {
	const input = {
		schema: "app",
		tenantId: "w",
		resourceType: "project",
		now,
		memberTable: "project_member",
		ownerTable: "project_owner",
		memberRoles: { viewer: "project_viewer" },
	};
	const tx = {
		query: async (sql: string) => {
			const table = /FROM\s+(\S+)\s+WHERE/.exec(sql)?.[1]?.replaceAll('"', "") ?? "";
			if (table !== "project_member") return { rows: [] };
			return {
				rows: [
					{
						resource_id: "p1",
						subject_type: "user",
						subject_id: "ada",
						role: "viewer",
						expires_at: "9000",
					},
				],
			};
		},
	};
	const live = await postgresGovernanceProjection(tx as never, input);
	if (live === "unavailable") throw new Error("missing projection");
	expect(live.memberships).toEqual([
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "ada" },
			policyRole: "project_viewer",
			expiresAt: 9_000,
		},
	]);
	const fail = (error: unknown) =>
		({
			query: async () => {
				throw error;
			},
		}) as never;
	expect(await postgresGovernanceProjection(fail(new Error("relation missing")), input)).toBe(
		"unavailable",
	);
	const restart = new GovernanceLockRestart("G:w");
	await expect(postgresGovernanceProjection(fail(restart), input)).rejects.toBe(restart);
	const serialization = Object.assign(new Error("could not serialize access"), { code: "40001" });
	await expect(postgresGovernanceProjection(fail(serialization), input)).rejects.toBe(
		serialization,
	);
});

test("group lineage errors reach the orchestrator", async () => {
	const input = {
		schema: "app",
		tenantId: "w",
		subject: carol,
		group: {
			tables: hierarchyControlTables({ schema: "app", prefix: "ctl" }),
			teamType: "team",
			identityStability: "registry_incarnation" as const,
			directTable: "direct_member",
		},
	};
	const fail = (error: unknown) =>
		({
			query: async () => {
				throw error;
			},
		}) as never;
	expect(
		await postgresGovernancePrincipalClosure(fail(new Error("lineage read failed")), input),
	).toBe("unavailable");
	const restart = new GovernanceLockRestart("G:w");
	await expect(postgresGovernancePrincipalClosure(fail(restart), input)).rejects.toBe(restart);
	const serialization = Object.assign(new Error("could not serialize access"), { code: "40001" });
	await expect(postgresGovernancePrincipalClosure(fail(serialization), input)).rejects.toBe(
		serialization,
	);
});

function boundContext(
	executor: object,
	gate: object,
	resourceType: string,
	memberTable: string,
	ownerTable: string,
) {
	return {
		sql: executor,
		options: { executor, governanceGate: gate },
		descriptor: { resourceType },
		memberTable,
		ownerTable,
		groupSubjectTypes: new Set(["team"]),
		resourceSqlType: resourceType === "document" ? "uuid" : "text",
	} as never;
}

test("a binding with no other resource type has no source profiles", () => {
	expect(
		postgresGovernanceSourceProfiles({ executor: {}, identity: {} } as never, "project"),
	).toEqual([]);
});

test("bound profiles keep each resource type's tables and role map", () => {
	const executor = {};
	const identity = {};
	const binding = { executor, policyFence: undefined, identity };
	const projectGate = {};
	const documentGate = {};
	registerPostgresGovernanceResource(binding as never, {
		resourceType: "project",
		gate: projectGate as never,
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
	});
	registerPostgresGovernanceResource(binding as never, {
		resourceType: "document",
		gate: documentGate as never,
		memberRoles: { viewer: "document_viewer" },
		ownershipRole: "document_owner",
	});
	bindPostgresGovernanceEffect(
		binding as never,
		boundContext(executor, projectGate, "project", "project_member", "project_owner"),
	);
	bindPostgresGovernanceEffect(
		binding as never,
		boundContext(executor, documentGate, "document", "document_member", "document_owner"),
	);
	expect(postgresGovernanceSourceProfiles(binding as never, "project")).toEqual([
		{
			resourceType: "document",
			memberTable: "document_member",
			ownerTable: "document_owner",
			memberRoles: { viewer: "document_viewer" },
			ownershipRole: "document_owner",
			groupSubjectTypes: new Set(["team"]),
			resourceSqlType: "uuid",
		},
	]);
	registerPostgresGovernanceResource(binding as never, {
		resourceType: "document",
		gate: {} as never,
		memberRoles: { viewer: "document_reader" },
		ownershipRole: "document_owner",
	});
	expect(postgresGovernanceSourceProfiles(binding as never, "project")).toBe("unavailable");
});

test("a claimed resource with no adapter is not an empty profile list", () => {
	const executor = {};
	const binding = { executor, policyFence: undefined, identity: {} };
	const projectGate = {};
	registerPostgresGovernanceResource(binding as never, {
		resourceType: "project",
		gate: projectGate as never,
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
	});
	registerPostgresGovernanceResource(binding as never, {
		resourceType: "document",
		gate: {} as never,
		memberRoles: { viewer: "document_viewer" },
		ownershipRole: "document_owner",
	});
	bindPostgresGovernanceEffect(
		binding as never,
		boundContext(executor, projectGate, "project", "project_member", "project_owner"),
	);
	expect(postgresGovernanceSourceProfiles(binding as never, "project")).toBe("unavailable");
});
