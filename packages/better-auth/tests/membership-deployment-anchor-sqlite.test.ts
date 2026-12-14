import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureBinding } from "../src/membership-binding-config.js";
import { planDeploymentAnchor } from "../src/membership-deployment-anchor-plan.js";
import { createMembershipDeploymentAnchorInspector as inspector } from "../src/membership-deployment-anchor.js";
import { SQLITE_LOOKUP, sqliteLookup, type Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";

const context = { tables: resolveTables(undefined), dialect: "sqlite" as const };
const ledger = { deployment: "Deployment", families: "Families", bindings: "Bindings" };
const names = [ledger.deployment, ledger.families, ledger.bindings] as const;
const target = "rblm_deployment_anchor";
const migration = createMembershipLedgerMigrator({ dialect: "sqlite", ledger });
for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"])
	for (const safeIntegers of [true, false]) {
		test(`SQLite seal ${encoding} safeIntegers=${safeIntegers}`, async () => {
			const config = {
				ledger,
				tenancy: safeIntegers
					? { mode: "single", tenantId: "workspace" }
					: {
							mode: "membership-table",
							membership: { table: "member", tenant: "tenant", subject: "uid", tenure: "id" },
						},
				deploymentId: "\uFEFF opaque\0 e\u0301 ",
				catalog: {
					resourceTypes: ["item"],
					descriptors: {
						item: {
							resourceType: "item",
							table: "Items",
							tenantColumn: "tenant_id",
							idColumn: "id",
							resourceVersionColumn: "version",
							sharingTablePrefix: "rb_item",
							resourceFromRow() {
								throw Error("unexpected callback");
							},
							resourceVersion() {
								throw Error("unexpected callback");
							},
						},
					},
				},
			};
			const c = captureBinding(config, context);
			const plan = planDeploymentAnchor(c);
			const observe = inspector(config, context);
			const dir = mkdtempSync(join(tmpdir(), "anchor-"));
			const file = join(dir, "main.db");
			const db = new Database(file, { safeIntegers });
			const q: InspectionQuery = async (sql, values) => {
				expect(db.inTransaction).toBe(true);
				const stmt = db.prepare(sql);
				try {
					return stmt.all(...values) as Row[];
				} finally {
					stmt.finalize();
				}
			};
			try {
				db.exec(
					`PRAGMA encoding='${encoding}'; PRAGMA foreign_keys=ON; PRAGMA journal_mode=${safeIntegers ? "WAL" : "DELETE"}; PRAGMA synchronous=FULL`,
				);
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "anchor_missing",
				});
				expect(await migration.apply(db)).toEqual({ status: "created" });
				const enroll = () =>
					q(`INSERT INTO Deployment VALUES (${SQLITE_LOOKUP},'enrolled',?,?)`, [
						sqliteLookup(c.deploymentId),
						c.expectedSource,
						c.expectedCatalog,
					]);
				for (const setting of [
					"foreign_keys=OFF",
					"ignore_check_constraints=ON",
					"defer_foreign_keys=ON",
					"synchronous=NORMAL",
				]) {
					db.exec(`PRAGMA ${setting}; BEGIN IMMEDIATE`);
					await enroll();
					await expect(plan.compose.bindSqlite(q, names)).rejects.toMatchObject({
						reason: "dependency_unavailable",
					});
					db.exec(
						"ROLLBACK; PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=OFF; PRAGMA writable_schema=OFF; PRAGMA synchronous=FULL",
					);
				}
				// Bun can keep writable_schema disabled. Simulate an unsafe result on a valid database.
				for (const [pragma, field, value] of [
					["writable_schema", "writable_schema", 1],
					["query_only", "query_only", 1],
					["main.journal_mode", "journal_mode", "off"],
				] as const) {
					db.exec("BEGIN IMMEDIATE");
					await enroll();
					let checked = false;
					await expect(
						plan.compose.bindSqlite(async (sql, args) => {
							if (sql === `PRAGMA ${pragma}`) {
								checked = true;
								return [{ [field]: value }];
							}
							return q(sql, args);
						}, names),
					).rejects.toMatchObject({ reason: "dependency_unavailable" });
					expect(checked).toBe(true);
					db.exec("ROLLBACK");
				}
				for (const end of ["ignored", "uniqueness", "ROLLBACK", "COMMIT"]) {
					db.exec("BEGIN IMMEDIATE");
					await enroll();
					if (end === "ignored" || end === "uniqueness") {
						let probing = false;
						await expect(
							plan.compose.bindSqlite(async (sql, args) => {
								if (sql.startsWith("SAVEPOINT")) probing = true;
								if (probing && sql.startsWith("INSERT")) {
									if (end === "ignored") return [];
									db.exec("DROP TRIGGER rblm_anchor_no_insert");
								}
								return q(sql, args);
							}, names),
						).rejects.toThrow();
						expect(probing).toBe(true);
						db.exec("ROLLBACK");
						expect(await observe.inspect(db)).toEqual({
							anchorMatches: false,
							reason: "anchor_missing",
						});
						continue;
					}
					await plan.compose.bindSqlite(q, names);
					db.exec(end);
				}
				db.exec("BEGIN IMMEDIATE");
				await expect(plan.compose.bindSqlite(q, names)).rejects.toThrow();
				db.exec("ROLLBACK");
				const observer = new Database(file, { readonly: true });
				try {
					const snapshot = () => ({
						data: observer.query("PRAGMA data_version").get(),
						schema: observer.query("PRAGMA schema_version").get(),
						seal: observer.query(`SELECT * FROM ${target}`).all(),
						header: observer.query("SELECT * FROM Deployment").all(),
					});
					expect(observer.query("PRAGMA journal_mode").get()).toEqual({
						journal_mode: safeIntegers ? "wal" : "delete",
					});
					const version = snapshot();
					expect(await observe.inspect(db)).toEqual({ anchorMatches: true });
					expect(await observe.inspect(observer)).toEqual({ anchorMatches: true });
					expect(snapshot()).toEqual(version);
				} finally {
					observer.close();
				}
				db.exec("BEGIN IMMEDIATE");
				const first = await plan.compose.verifySqlite(q);
				if ("reason" in first) throw Error(first.reason);
				expect(Object.isFrozen(first)).toBe(true);
				db.exec("ROLLBACK; BEGIN IMMEDIATE");
				let reads = 0;
				const next: InspectionQuery = (sql, args) => {
					if (sql.includes(" AS r LIMIT 2")) reads++;
					return q(sql, args);
				};
				const token = await plan.compose.verifySqlite(next);
				if ("reason" in token) throw Error(token.reason);
				const other = planDeploymentAnchor(c).compose;
				const foreign = await other.verifySqlite(next);
				if ("reason" in foreign) throw Error(foreign.reason);
				for (const invalid of [first, { ...token }, foreign]) {
					await expect(plan.compose.readSqlite(next, invalid, names)).rejects.toMatchObject({
						reason: "dependency_unavailable",
					});
					expect(reads).toBe(0);
				}
				expect(await plan.compose.readSqlite(next, token, names)).toEqual({ anchorMatches: true });
				expect(reads).toBe(2);
				db.exec("ROLLBACK");
				for (const name of names) {
					db.exec(`CREATE TEMP TABLE "${name}"(x)`);
					expect(await observe.inspect(db)).toEqual({
						anchorMatches: false,
						reason: "resolution_mismatch",
					});
					db.exec(`DROP TABLE temp."${name}"`);
				}
				for (const encoding of [undefined, "unsupported"]) {
					db.exec("BEGIN IMMEDIATE");
					await expect(
						plan.sqlite(async (sql, args) => {
							const rows = await q(sql, args);
							return sql.includes(" AS r LIMIT 2")
								? rows.map((row) => ({ ...row, rb_encoding: encoding }))
								: rows;
						}),
					).rejects.toMatchObject({ reason: "dependency_unavailable" });
					db.exec("ROLLBACK");
				}
				for (const column of ["source", "catalog"]) {
					db.exec(`BEGIN IMMEDIATE; UPDATE Deployment SET ${column}='{}'`);
					expect(await plan.sqlite(q)).toEqual({
						anchorMatches: false,
						reason: "deployment_mismatch",
					});
					db.exec(
						`ROLLBACK; BEGIN IMMEDIATE; DROP TRIGGER rblm_anchor_no_update; UPDATE ${target} SET ${column}='{}'; CREATE TRIGGER "rblm_anchor_no_update" BEFORE UPDATE ON "rblm_deployment_anchor" FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'immutable deployment anchor'); END`,
					);
					expect(await plan.sqlite(q)).toEqual({
						anchorMatches: false,
						reason: "configuration_mismatch",
					});
					db.exec("ROLLBACK");
				}
				// Change storage after metadata verification to exercise the row check independently.
				for (const column of ["singleton", "format_version"]) {
					db.exec("BEGIN IMMEDIATE");
					const issued = await plan.compose.verifySqlite(q);
					if ("reason" in issued) throw Error(issued.reason);
					db.exec(`CREATE TABLE copy AS SELECT * FROM ${target}; DROP TABLE ${target};
 CREATE TABLE ${target}(singleton, format_version, deployment_id, ledger_schema, deployment_table, families_table, bindings_table, source, catalog);
 INSERT INTO ${target} SELECT * FROM copy; UPDATE ${target} SET ${column}=1.0`);
					expect(db.query(`SELECT typeof(${column}) AS storage FROM ${target}`).get()).toEqual({
						storage: "real",
					});
					expect(await plan.compose.readSqlite(q, issued, names)).toEqual({
						anchorMatches: false,
						reason: "anchor_corrupt",
					});
					db.exec("ROLLBACK");
				}
				expect(await migration.validate(db)).toEqual({ status: "migrated" });
				expect(await migration.apply(db)).toEqual({ status: "already_migrated" });
				for (const recursion of [0, 1]) {
					db.exec(`PRAGMA recursive_triggers=${recursion}`);
					for (const sql of [
						`DELETE FROM ${target}`,
						`UPDATE ${target} SET singleton=1`,
						`INSERT OR IGNORE INTO ${target} SELECT * FROM ${target}`,
						`INSERT OR REPLACE INTO ${target} SELECT * FROM ${target}`,
					]) {
						expect(() => db.exec(sql)).toThrow("immutable deployment anchor");
					}
				}
				expect(() => db.exec("DELETE FROM Deployment")).toThrow();
				expect(await inspector({ ...config, deploymentId: "other" }, context).inspect(db)).toEqual({
					anchorMatches: false,
					reason: "deployment_mismatch",
				});
				expect(
					await inspector(
						{ ...config, ledger: { ...ledger, deployment: "deployment" } },
						context,
					).inspect(db),
				).toEqual({ anchorMatches: false, reason: "ledger_mismatch" });
				expect(
					await inspector(
						{ ...config, tenancy: { mode: "single", tenantId: "new" } },
						context,
					).inspect(db),
				).toEqual({ anchorMatches: false, reason: "configuration_mismatch" });
				db.exec("ATTACH ':memory:' AS other; CREATE TABLE other.rblm_deployment_anchor(x)");
				expect(await observe.inspect(db)).toEqual({ anchorMatches: true });
				db.exec(
					"CREATE TEMP TRIGGER bad BEFORE DELETE ON main.rblm_deployment_anchor BEGIN SELECT 1; END",
				);
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "resolution_mismatch",
				});
				db.exec("DROP TRIGGER temp.bad; CREATE INDEX extra ON rblm_deployment_anchor(catalog)");
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "relation_incompatible",
				});
				db.exec("DROP INDEX extra; ALTER TABLE Deployment RENAME TO Moved");
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "ledger_mismatch",
				});
				db.exec('ALTER TABLE Moved RENAME TO "Deployment"');
				expect(await observe.inspect(db)).toEqual({ anchorMatches: true });
				db.exec("CREATE TEMP TABLE rblm_deployment_anchor(x)");
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "resolution_mismatch",
				});
				db.exec("DROP TABLE temp.rblm_deployment_anchor; UPDATE Deployment SET status='inactive'");
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "deployment_mismatch",
				});
				const guard = db
					.query<{ sql: string }, []>(
						"SELECT sql FROM sqlite_schema WHERE name='rblm_anchor_no_update'",
					)
					.get();
				db.exec("DROP TRIGGER rblm_anchor_no_update; BEGIN IMMEDIATE");
				expect(await plan.compose.inventorySqlite(q)).toEqual({
					state: "refused",
					refusal: { anchorMatches: false, reason: "trigger_mismatch" },
				});
				db.exec("ROLLBACK");
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "trigger_mismatch",
				});
				db.exec(
					"PRAGMA ignore_check_constraints=ON; UPDATE rblm_deployment_anchor SET format_version=2; PRAGMA ignore_check_constraints=OFF",
				);
				db.exec(guard?.sql as string);
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "anchor_corrupt",
				});
				expect(db.inTransaction).toBe(false);
			} finally {
				db.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
