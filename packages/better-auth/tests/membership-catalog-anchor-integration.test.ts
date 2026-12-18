import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import {
	planCatalogInspection,
	type ComposedCatalogInspection,
} from "../src/membership-catalog-inspection-checks.js";
import { planDeploymentAnchor } from "../src/membership-deployment-anchor-plan.js";
import {
	distinctLockedOids,
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	requireOid,
} from "../src/membership-inspection-postgres-identity.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";
import { createScratchDatabase, requireSetupCapabilities, SETUP_CAPS } from "./pg-setup.js";
import { onRolebookConnection } from "./sqlite-second-connection.js";

requireSetupCapabilities("catalog and deployment anchor composition");
const ledger = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
const names = [ledger.deployment, ledger.families, ledger.bindings] as const;
const item = {
	resourceType: "item",
	table: "items",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "rb_item",
	resourceFromRow() {
		throw Error("unexpected resource callback");
	},
};
const pgItem = {
	...item,
	table: ["res", "items"],
	tenantSqlType: "text",
	resourceSqlType: "text",
	hierarchyControl: { schema: "ctl", prefix: "ctl" },
};
function plans(dialect: "postgres" | "sqlite", mode: string, deploymentId = "dep") {
	const postgres = dialect === "postgres";
	const captured = captureBinding(
		{
			deploymentId,
			ledger,
			tenancy:
				mode === "single"
					? { mode, tenantId: "workspace" }
					: {
							mode,
							membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
						},
			catalog: {
				resourceTypes: ["item"],
				descriptors: { item: postgres ? pgItem : item },
				...(postgres ? { sharingSchema: "rolebook" } : {}),
			},
		},
		{ dialect, tables: resolveTables(postgres ? { schema: "app" } : undefined) },
	);
	return {
		anchor: planDeploymentAnchor(captured).compose,
		catalog: planCatalogInspection(captured).compose,
		header: [deploymentId, "enrolled", captured.expectedSource, captured.expectedCatalog],
	};
}

function baseline(result: ComposedCatalogInspection, sealed: boolean) {
	expect(result).toMatchObject({
		observed: true,
		resourceRows: false,
		deploymentPresent: sealed,
		familiesPresent: false,
		bindingsPresent: false,
		firstState: sealed ? { relation: "ledger_deployment", familyIndex: null } : null,
		firstNonLedgerState: null,
		firstResource: null,
	});
	if (!result.observed) throw Error(result.refusal.reason);
	return result.verified;
}
const mismatch = { anchorMatches: false, reason: "deployment_mismatch" } as const;
const member =
	"member (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, UNIQUE (org_id,user_id))";
for (const mode of ["single", "membership-table"]) {
	test(`SQLite catalog and anchor share one transaction: ${mode}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "rb-composition-"));
		const db = new Database(join(dir, "main.db"));
		try {
			db.exec(
				'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, name TEXT)',
			);
			if (mode === "membership-table") db.exec(`CREATE TABLE ${member}`);
			await createMembershipLedgerMigrator({ dialect: "sqlite", ledger }).apply(db);
			db.exec(
				"CREATE TABLE items (tenant_id TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(tenant_id,id))",
			);
			await onRolebookConnection(db, (executor) =>
				applyResourceSharingMigrations(executor, item as never),
			);
			const { anchor, catalog, header } = plans("sqlite", mode);
			const q: InspectionQuery = async (sql, values) => {
				expect(db.inTransaction).toBe(true);
				const stmt = db.prepare(sql);
				try {
					return stmt.all(...values) as Record<string, unknown>[];
				} finally {
					stmt.finalize();
				}
			};
			db.exec("BEGIN IMMEDIATE");
			expect(await anchor.inventorySqlite(q)).toEqual({ state: "vacant" });
			const empty = baseline(await catalog.verifySqlite(q, []), false);
			await q("INSERT INTO rb_deployment VALUES (?,?,?,?)", header);
			await anchor.bindSqlite(q, names);
			db.exec("COMMIT");
			const verify = async (plan = anchor, fault?: "extra" | "ledger") => {
				db.exec("BEGIN IMMEDIATE");
				try {
					// A reserved Sharing name, unlike an ordinary application table, blocks the census.
					if (fault === "extra") db.exec("CREATE TABLE unexpected_rolebook_owner(id TEXT)");
					expect(await plan.inventorySqlite(q)).toEqual({ state: "present" });
					const token = await plan.verifySqlite(q);
					if ("reason" in token) throw Error(token.reason);
					const observed = await catalog.verifySqlite(q, [
						{ schema: "main", name: token.table, oid: null },
					]);
					if (fault === "extra") {
						expect(observed).toMatchObject({
							observed: false,
							refusal: { phase: "inventory", reason: "boundary_unproven" },
						});
						return;
					}
					expect(baseline(observed, true)).toEqual(empty);
					if (fault === "ledger") db.exec("UPDATE rb_deployment SET status='changed'");
					return await plan.readSqlite(q, token, names);
				} finally {
					db.exec("ROLLBACK");
				}
			};
			expect(await verify()).toEqual({ anchorMatches: true });
			await verify(anchor, "extra");
			expect(await verify(anchor, "ledger")).toEqual(mismatch);
			expect(await verify(plans("sqlite", mode, "other").anchor)).toEqual(mismatch);
			expect(await verify()).toEqual({ anchorMatches: true });
		} finally {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(!SETUP_CAPS.createdb)(
		`PostgreSQL catalog and anchor share one transaction: ${mode}`,
		async () => {
			const scratch = await createScratchDatabase(
				`rbcompose_${crypto.randomUUID().replaceAll("-", "")}`,
			);
			const pool = new pg.Pool({
				connectionString: scratch.url,
				options: "-c search_path=rolebook,pg_catalog",
			});
			try {
				await pool.query(
					'CREATE SCHEMA app; CREATE SCHEMA res; CREATE SCHEMA rolebook; CREATE SCHEMA ctl; CREATE SCHEMA rolebook_membership; CREATE TABLE app."user" (id text PRIMARY KEY,name text)',
				);
				if (mode === "membership-table") await pool.query(`CREATE TABLE app.${member}`);
				await createMembershipLedgerMigrator({
					dialect: "postgres",
					ledger: { schema: "app", ...ledger },
				}).apply(pool as unknown as BindingPgPool);
				await pool.query(
					"CREATE TABLE res.items (tenant_id text NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(tenant_id,id))",
				);
				await applyPostgresMigrations(
					createPgExecutor(pool),
					createResourceSharingMigrations(pgItem as never),
					{ attempts: 1 },
				);
				const { anchor, catalog, header } = plans("postgres", mode);
				const client = await pool.connect();
				try {
					const q: InspectionQuery = async (sql, values) =>
						(await client.query(sql, [...values])).rows;
					const held = async () => [
						...distinctLockedOids(await q(PG_NON_CATALOG_ACCESS_SHARE_LOCKS, [])),
					];
					const begin = () => client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
					await begin();
					expect(await catalog.lockPostgres(q)).toBeUndefined();
					expect(await anchor.inventoryPostgres(q)).toEqual({ state: "vacant" });
					const initial = await held();
					const empty = baseline(await catalog.verifyPostgres(q, []), false);
					const base = empty.map((r) => requireOid(r.oid));
					expect(new Set(initial)).toEqual(new Set(base));
					await client.query("ROLLBACK");

					await begin();
					for (const name of names) {
						await client.query(`LOCK TABLE ONLY app.${name} IN SHARE ROW EXCLUSIVE MODE`);
						await client.query(`LOCK TABLE ONLY app.${name} IN ACCESS SHARE MODE`);
					}
					const oid = (name: string) =>
						requireOid(empty.find((r) => r.schema === "app" && r.name === name)?.oid);
					const oids = [oid(names[0]), oid(names[1]), oid(names[2])] as const;
					await q("INSERT INTO app.rb_deployment VALUES ($1,$2,$3,$4)", header);
					await anchor.bindPostgres(q, oids, oids, oids);
					await client.query("COMMIT");

					const verify = async (plan = anchor, fault?: "namespace" | "locks" | "ledger") => {
						await begin();
						try {
							expect(await plan.lockPostgres(q)).toEqual({ locked: true });
							expect(await catalog.lockPostgres(q)).toBeUndefined();
							if (fault === "namespace") {
								await client.query("CREATE TABLE rolebook_membership.unexpected(id text)");
								expect(await plan.inventoryPostgres(q)).toMatchObject({
									state: "refused",
									refusal: { reason: "name_conflict" },
								});
								return;
							}
							expect(await plan.inventoryPostgres(q)).toEqual({ state: "present" });
							const token = await plan.verifyPostgres(q, base);
							if ("reason" in token) throw Error(token.reason);
							expect(new Set(await held())).toEqual(new Set([...base, token.oid]));
							const prior = [
								{ schema: "rolebook_membership", name: "rblm_deployment_anchor", oid: token.oid },
							];
							if (fault === "locks") {
								await client.query(
									"CREATE TABLE app.unexpected(id text); LOCK TABLE app.unexpected IN ACCESS SHARE MODE",
								);
								await expect(catalog.verifyPostgres(q, prior)).rejects.toMatchObject({
									reason: "dependency_unavailable",
								});
								return;
							}
							const verified = baseline(await catalog.verifyPostgres(q, prior), true);
							expect(verified).toEqual(empty);
							// The catalog's final guard has validated all index and TOAST locks opened by its reads.
							const locks = await held();
							if (fault === "ledger")
								await client.query("UPDATE app.rb_deployment SET status='changed'");
							return await plan.readPostgres(q, token, oids, locks);
						} finally {
							await client.query("ROLLBACK");
						}
					};
					expect(await verify()).toEqual({ anchorMatches: true });
					await verify(anchor, "namespace");
					await verify(anchor, "locks");
					expect(await verify(anchor, "ledger")).toEqual(mismatch);
					expect(await verify(plans("postgres", mode, "other").anchor)).toEqual(mismatch);
					expect(await verify()).toEqual({ anchorMatches: true });
				} finally {
					client.release(true);
				}
			} finally {
				await pool.end();
				await scratch.drop();
			}
		},
		60000,
	);
}
