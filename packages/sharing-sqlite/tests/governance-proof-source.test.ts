import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	GovernanceLockRestart,
	governanceProjectionPlan,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	bindSqliteGovernanceEffect,
	registerSqliteGovernanceResource,
	sqliteGovernanceSourceProfiles,
} from "../src/governance-effect-binding.js";
import {
	sqliteGovernancePrincipalClosure,
	sqliteGovernanceProjection,
} from "../src/governance-proof-source.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import type { ParameterizedSqliteExecutor, SqlValue } from "../src/sql.js";

const carol = { type: "user", id: "carol" } as const;
const now = 5_000;

test("group and identity sources are unavailable only when the caller says they are unbound", async () => {
	expect(
		await sqliteGovernancePrincipalClosure({} as never, {
			tenantId: "w",
			subject: carol,
			groupSubjectTypes: ["team"],
		}),
	).toBe("unavailable");
	expect(
		await sqliteGovernancePrincipalClosure({} as never, {
			tenantId: "w",
			subject: carol,
			groupSubjectTypes: [],
		}),
	).toEqual([carol]);
	expect(
		await sqliteGovernancePrincipalClosure({} as never, { tenantId: "w", subject: carol }),
	).toEqual([carol]);
	const base = {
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
		await sqliteGovernanceProjection({} as never, { ...base, identitySource: "unbound" }),
	).toBe("unavailable");
	expect(queries).toBe(0);
	const absent = await sqliteGovernanceProjection(empty as never, {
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
		await sqliteGovernanceProjection(tx as never, { ...input, lockedResource, sourceProfiles: [] }),
	).toBe("unavailable");
	const sqlite = await sqliteGovernanceProjection(tx as never, { ...input, lockedResource });
	expect(sqlite).toMatchObject({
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
	if (sqlite === "unavailable") throw new Error("missing projection");
	expect(Object.keys(sqlite).sort()).toEqual([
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
		await sqliteGovernanceProjection(shared as never, {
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
		return sqliteGovernanceProjection(tx as never, {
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
		expect(sql.includes("FOR UPDATE")).toBe(false);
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
		tenantId: "w",
		resourceType: "project",
		now,
		memberTable: "project_member",
		ownerTable: "project_owner",
		memberRoles: { viewer: "project_viewer", editor: "project_editor" },
	};
	const live = await sqliteGovernanceProjection(tx as never, input);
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
	const changed = await sqliteGovernanceProjection(tx as never, input);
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
	expect(await sqliteGovernanceProjection(malformed as never, input)).toBe("unavailable");
});

test("a decimal expiry string stays live and projection errors reach the orchestrator", async () => {
	const input = {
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
	const live = await sqliteGovernanceProjection(tx as never, input);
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
	expect(await sqliteGovernanceProjection(fail(new Error("relation missing")), input)).toBe(
		"unavailable",
	);
	const restart = new GovernanceLockRestart("G:w");
	await expect(sqliteGovernanceProjection(fail(restart), input)).rejects.toBe(restart);
	const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
	await expect(sqliteGovernanceProjection(fail(busy), input)).rejects.toBe(busy);
});

test("group lineage errors reach the orchestrator", async () => {
	const input = {
		tenantId: "w",
		subject: carol,
		group: {
			tables: hierarchyControlTables("ctl"),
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
		await sqliteGovernancePrincipalClosure(fail(new Error("lineage read failed")), input),
	).toBe("unavailable");
	const restart = new GovernanceLockRestart("G:w");
	await expect(sqliteGovernancePrincipalClosure(fail(restart), input)).rejects.toBe(restart);
	const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
	await expect(sqliteGovernancePrincipalClosure(fail(busy), input)).rejects.toBe(busy);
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
	} as never;
}

test("a binding with no other resource type has no source profiles", () => {
	expect(
		sqliteGovernanceSourceProfiles({ executor: {}, identity: {} } as never, "project"),
	).toEqual([]);
});

test("bound profiles keep each resource type's tables and role map", () => {
	const executor = {};
	const identity = {};
	const binding = { executor, policyFence: undefined, identity };
	const projectGate = {};
	const documentGate = {};
	registerSqliteGovernanceResource(binding as never, {
		resourceType: "project",
		gate: projectGate as never,
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
	});
	registerSqliteGovernanceResource(binding as never, {
		resourceType: "document",
		gate: documentGate as never,
		memberRoles: { viewer: "document_viewer" },
		ownershipRole: "document_owner",
	});
	bindSqliteGovernanceEffect(
		binding as never,
		boundContext(executor, projectGate, "project", "project_member", "project_owner"),
	);
	bindSqliteGovernanceEffect(
		binding as never,
		boundContext(executor, documentGate, "document", "document_member", "document_owner"),
	);
	expect(sqliteGovernanceSourceProfiles(binding as never, "project")).toEqual([
		{
			resourceType: "document",
			memberTable: "document_member",
			ownerTable: "document_owner",
			memberRoles: { viewer: "document_viewer" },
			ownershipRole: "document_owner",
			groupSubjectTypes: new Set(["team"]),
		},
	]);
	registerSqliteGovernanceResource(binding as never, {
		resourceType: "document",
		gate: {} as never,
		memberRoles: { viewer: "document_reader" },
		ownershipRole: "document_owner",
	});
	expect(sqliteGovernanceSourceProfiles(binding as never, "project")).toBe("unavailable");
});

test("a claimed resource with no adapter is not an empty profile list", () => {
	const executor = {};
	const binding = { executor, policyFence: undefined, identity: {} };
	const projectGate = {};
	registerSqliteGovernanceResource(binding as never, {
		resourceType: "project",
		gate: projectGate as never,
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
	});
	registerSqliteGovernanceResource(binding as never, {
		resourceType: "document",
		gate: {} as never,
		memberRoles: { viewer: "document_viewer" },
		ownershipRole: "document_owner",
	});
	bindSqliteGovernanceEffect(
		binding as never,
		boundContext(executor, projectGate, "project", "project_member", "project_owner"),
	);
	expect(sqliteGovernanceSourceProfiles(binding as never, "project")).toBe("unavailable");
});

test("a plan of hundreds of principals binds a fixed handful of values on every executor", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-proof-bind-"));
	const filename = join(directory, "db.sqlite");
	const admin = new Database(filename);
	admin.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE owner (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL);
CREATE TABLE member (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE identity (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, applies_to TEXT NOT NULL);`);
	// 600 principals (8 disjoint 65-member closures need 520), each with an owner row, a member row
	// and an identity row elsewhere, plus two over the per-principal bound.
	const count = 600;
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO member SELECT 'w', 'r-' || i, 'user', 'u' || i, 'viewer', NULL FROM n`,
		[count],
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO owner SELECT 'w', 'r-' || i, 'user', 'u' || i FROM n`,
		[count],
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO identity SELECT 'w', 'user', 'u' || i, 'viewer', 'project', 'r-' || i, 'self' FROM n`,
		[count],
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 400)
INSERT INTO identity SELECT 'w', 'user', 'u' || (i % 2), 'viewer', 'project', 'far-' || i, 'self' FROM n`,
	);
	admin.run("INSERT INTO member VALUES ('w', 'p1', 'user', 'u0', 'viewer', NULL)");
	admin.run("INSERT INTO owner VALUES ('w', 'p1', 'user', 'u1')");
	admin.close();
	const subjects = Array.from({ length: count }, (_, index) => ({ type: "user", id: `u${index}` }));
	const plan = governanceProjectionPlan({
		resource: { type: "project", id: "p1" },
		parents: [],
		closures: [subjects],
	});
	if (plan === "unavailable") throw new Error("plan unavailable");
	const direct = createBunSqliteExecutor(filename);
	const worker = createBunSqliteQueryExecutor({ filename, maxConnections: 1 });
	const libsql = createLibsqlExecutor(() => createClient({ url: `file:${filename}` }));
	try {
		for (const [name, executor] of [
			["bun", direct],
			["worker", worker],
			["libsql", libsql],
		] as const) {
			let widest = 0;
			const counted = {
				query: (sql: string, values?: readonly SqlValue[]) => {
					widest = Math.max(widest, values?.length ?? 0);
					return executor.query(sql, values);
				},
			} as ParameterizedSqliteExecutor;
			const projection = await sqliteGovernanceProjection(counted, {
				tenantId: "w",
				resourceType: "project",
				now,
				memberTable: "member",
				ownerTable: "owner",
				memberRoles: { viewer: "project_viewer" },
				identityAssignmentTable: "identity",
				ownershipRole: "project_owner",
				plan,
				groupProbe: {
					identity: new Set(["team"]),
					members: new Map([["member", new Set(["team"])]]),
				},
			});
			if (projection === "unavailable") throw new Error(`${name}: unavailable`);
			expect({ name, widest }).toEqual({ name, widest: Math.min(widest, 7) });
			// Every chain row, one owner row per principal elsewhere, and every member row.
			expect({ name, owners: projection.owners.length }).toEqual({ name, owners: count + 1 });
			expect({ name, members: projection.memberships.length }).toEqual({
				name,
				members: count + 1,
			});
			// u0 and u1 each hold 201 identity rows; the rest one each. None passes the bound.
			expect({ name, identity: projection.identityAssignments.length }).toEqual({
				name,
				identity: count + 400,
			});
			expect(GOVERNANCE_PRINCIPAL_ROW_LIMIT).toBe(257);
		}
	} finally {
		await direct.close();
		await worker.close();
		await libsql.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);

test("off-chain rows stop at the per-principal bound; chain rows are read in pages", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-proof-pages-"));
	const filename = join(directory, "db.sqlite");
	const admin = new Database(filename);
	admin.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE owner (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL);
CREATE TABLE member (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE identity (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, applies_to TEXT NOT NULL);`);
	// The longest valid values: 128 code units of a three-byte character.
	// 2000 such identity rows on the chain are more than one 2 MiB IPC message; with the member
	// rows and the owner they stay within the chain-row cap.
	const wide = "\u20ac".repeat(124);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 2000)
INSERT INTO identity SELECT 'w', ? || 'type', ? || i, ? || i, 'project', 'p1', 'self' FROM n`,
		[wide, wide, wide],
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 2000)
INSERT INTO member SELECT 'w', 'p1', 'user', ? || i, 'viewer', NULL FROM n`,
		[wide],
	);
	// One principal with far more off-chain rows than the bound, and many identical ones.
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 5000)
INSERT INTO member SELECT 'w', 'r-' || i, 'user', 'busy', 'viewer', NULL FROM n`,
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 5000)
INSERT INTO identity SELECT 'w', 'user', 'busy', 'viewer', 'project', 'same', 'self' FROM n`,
	);
	admin.run(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 5000)
INSERT INTO owner SELECT 'w', 'r-' || i, 'user', 'busy' FROM n`,
	);
	admin.run("INSERT INTO owner VALUES ('w', 'p1', 'user', 'owner')");
	admin.close();
	const plan = governanceProjectionPlan({
		resource: { type: "project", id: "p1" },
		parents: [],
		closures: [[{ type: "user", id: "busy" }]],
	});
	if (plan === "unavailable") throw new Error("plan unavailable");
	const worker = createBunSqliteQueryExecutor({ filename, maxConnections: 1 });
	try {
		const projection = await sqliteGovernanceProjection(worker, {
			tenantId: "w",
			resourceType: "project",
			now,
			memberTable: "member",
			ownerTable: "owner",
			memberRoles: { viewer: "project_viewer" },
			identityAssignmentTable: "identity",
			plan,
		});
		if (projection === "unavailable") throw new Error("unavailable");
		// Chain rows past one IPC message, read in pages: all of them.
		expect(projection.memberships.filter((row) => row.scope.id === "p1")).toHaveLength(2000);
		expect(
			projection.identityAssignments.filter((row) => row.scope.resource.id === "p1"),
		).toHaveLength(2000);
		const bytes = Buffer.byteLength(
			JSON.stringify(
				projection.identityAssignments
					.filter((row) => row.scope.resource.id === "p1")
					.map((row) => [row.subject.type, row.subject.id, row.role]),
			),
		);
		expect(bytes).toBeGreaterThan(2 * 1024 * 1024);
		// The busy principal: 257 of each, one owner row, identical rows kept apart.
		expect(projection.memberships.filter((row) => row.subject.id === "busy")).toHaveLength(257);
		expect(projection.identityAssignments.filter((row) => row.subject.id === "busy")).toHaveLength(
			257,
		);
		expect(projection.owners.filter((row) => row.subject.id === "busy")).toHaveLength(1);
		expect(projection.owners.filter((row) => row.scope.id === "p1")).toHaveLength(1);
	} finally {
		await worker.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);
