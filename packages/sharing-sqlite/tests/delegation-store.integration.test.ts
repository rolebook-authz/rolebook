import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	checkDelegated,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
} from "@rolebook/sharing";
/**
 * Delegated grant/outcome store on real bun:sqlite files: every transaction uses its
 * own connection (WAL, foreign keys on, busy_timeout 0), so competing writers really contend for
 * the IMMEDIATE write lock and retry on SQLITE_BUSY. Runs the same scenarios as PostgreSQL.
 */
import { decisionStoreScenarios } from "../../sharing/tests/decision-store-scenarios.js";
import {
	delegationStoreScenarios,
	type DelegationStoreHarness,
	type StoreSessions,
} from "../../sharing/tests/delegation-store-scenarios.js";
import { createSqliteSharingAdapter } from "../src/adapter.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applySqliteDecisionEventMigrations,
	applySqliteDelegationMigrations,
	createSqliteDelegationMigrations,
} from "../src/delegation-migrations.js";
import {
	createSqliteDecisionEventStore,
	createSqliteDelegationStore,
} from "../src/delegation-store.js";
import {
	applyResourceSharingMigrations,
	createResourceSharingMigrations,
	type SqliteResourceDescriptor,
} from "../src/schema.js";
import {
	asImmediateSqliteTransaction,
	withImmediateRetry,
	type ImmediateSqliteTransaction,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/sql.js";
import { sqlExec } from "./support.js";

describe("delegated authority store SQLite", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-delegation-")));
	const path = join(directory, "delegation.db");
	const prefix = "dg";
	const store = createSqliteDelegationStore({ tablePrefix: prefix });
	const t = store.tables;
	const connections: Database[] = [];
	/** A new connection to the file; an executor's is opened by its factory and held by it alone. */
	const open = (foreignKeys = true) => {
		const database = new Database(path);
		database.run("PRAGMA busy_timeout = 0");
		database.run("PRAGMA synchronous = OFF");
		if (foreignKeys) database.run("PRAGMA foreign_keys = ON");
		return database;
	};
	/** The test's own connection, for setup and observation: never an executor's. */
	const connection = (foreignKeys = true) => {
		const database = open(foreignKeys);
		connections.push(database);
		return database;
	};
	const admin = connection();
	const adminExecutor = createBunSqliteExecutor(() => open());
	const migrate = () => applySqliteDelegationMigrations(adminExecutor, { tablePrefix: prefix });
	let tenantCounter = 0;

	beforeAll(async () => {
		expect(admin.query("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" });
		await migrate();
		admin.run(`CREATE TABLE ${prefix}_effect (key TEXT NOT NULL) STRICT`);
	});
	afterAll(async () => {
		await adminExecutor.close();
		for (const database of connections) database.close();
		rmSync(directory, { recursive: true, force: true });
	});

	test("a strict loader cannot query its transaction after timeout", async () => {
		let probe: (() => Promise<unknown>) | undefined;
		let nested: (() => Promise<unknown>) | undefined;
		const decision = await createSqliteDelegationStore({
			tablePrefix: prefix,
			executor: adminExecutor,
		}).checkDelegatedStrict(
			(tx) => {
				probe = () => tx.query("SELECT 1");
				nested = () =>
					tx.transaction({ behavior: "immediate" }, async (inner) => inner.query("SELECT 1"));
				return Bun.sleep(250).then(() => {
					throw new Error("loader settled");
				});
			},
			{ deadlineMs: 200 },
		);
		expect(decision.code).toBe("UNAVAILABLE");
		if (!probe || !nested) throw new Error("Loader never started");
		await expect(nested()).rejects.toThrow("closed");
		await expect(probe()).rejects.toThrow();
	});

	test("standalone decision event migration rejects index drift", async () => {
		const options = { tablePrefix: "ed", executor: adminExecutor };
		const install = () => applySqliteDecisionEventMigrations(adminExecutor, options);
		await install();
		const log = createSqliteDecisionEventStore(options);
		expect(await log.read({ tenantId: "tenant", limit: 1 })).toEqual([]);
		admin.run("DROP INDEX ed_decision_page_idx");
		await expect(install()).rejects.toThrow();
	});

	decisionStoreScenarios(
		createSqliteDelegationStore({ tablePrefix: prefix, executor: adminExecutor }),
		(fn) => withImmediateRetry(adminExecutor, async (tx) => fn(await store.grantSession(tx))),
		`"${t.decisionEvent}"`,
	);
	const sessions = async (tx: ImmediateSqliteTransaction): Promise<StoreSessions> => ({
		grants: await store.grantSession(tx),
		outcomes: await store.outcomeSession(tx),
		async effect(key) {
			await tx.query(`INSERT INTO ${prefix}_effect (key) VALUES (?)`, [key]);
		},
	});
	/**
	 * Driver-level clock fault below the registered transaction: rewrites ONLY the store's
	 * millisecond clock reading by `clockFault.offsetMs`; production guards are untouched.
	 */
	const clockFault = { offsetMs: 0 };
	const faultTx = (tx: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
			const result = await tx.query<TRow>(sql, values);
			if (clockFault.offsetMs === 0 || !sql.includes("AS now_ms")) return result;
			return {
				...result,
				rows: result.rows.map((row) => ({
					...row,
					now_ms: Number(row.now_ms) - clockFault.offsetMs,
				})) as unknown as readonly TRow[],
			};
		},
		transaction: (options, operation) => tx.transaction(options, operation),
	});
	const faulting = (inner: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
		query: (sql, values) => inner.query(sql, values),
		transaction: (options, operation) => inner.transaction(options, (tx) => operation(faultTx(tx))),
	});
	const run = async <T>(attempts: number, work: (s: StoreSessions) => Promise<T>) => {
		const executor = createBunSqliteExecutor(() => open());
		try {
			return await withImmediateRetry(faulting(executor), async (tx) => work(await sessions(tx)), {
				attempts,
				backoffMs: () => 2,
			});
		} finally {
			await executor.close();
		}
	};
	const all = (sql: string, ...values: (string | number)[]) =>
		admin.query(sql).all(...values) as Record<string, unknown>[];
	const harness: DelegationStoreHarness = {
		concurrent: false,
		clockFault,
		write: (work) => run(100, work),
		// A single attempt still waits out a held write lock: SQLITE_BUSY before BEGIN commits
		// nothing, so retrying acquisition is not a second attempt of the work.
		writeOnce: (work) => run(100, work),
		async row(tenantId, id) {
			return all(`SELECT * FROM ${t.grant} WHERE tenant_id = ? AND id = ?`, tenantId, id)[0];
		},
		async rows(tenantId) {
			return all(`SELECT * FROM ${t.grant} WHERE tenant_id = ?`, tenantId);
		},
		async auditKinds(tenantId, grantId) {
			return all(
				`SELECT kind FROM ${t.audit} WHERE tenant_id = ? AND grant_id = ? ORDER BY occurred_at, kind`,
				tenantId,
				grantId,
			).map((r) => r.kind as string);
		},
		async effectCount(key) {
			return Number(all(`SELECT count(*) AS n FROM ${prefix}_effect WHERE key = ?`, key)[0]?.n);
		},
		async outcomeCount() {
			return Number(all(`SELECT count(*) AS n FROM ${t.outcome}`)[0]?.n);
		},
		async corruptBounds(tenantId, id, bounds) {
			admin
				.query(`UPDATE ${t.grant} SET bounds = ? WHERE tenant_id = ? AND id = ?`)
				.run(bounds, tenantId, id);
		},
	};

	delegationStoreScenarios(
		() => harness,
		() => {
			tenantCounter += 1;
			return `sq-t${tenantCounter}`;
		},
	);

	test("sessions require a registered IMMEDIATE transaction on a writable connection", async () => {
		await adminExecutor.transaction({ behavior: "immediate" }, async (tx) => {
			const unregistered = asImmediateSqliteTransaction(tx);
			await expect(store.grantSession(unregistered)).rejects.toThrow(TypeError);
			await expect(store.outcomeSession(unregistered)).rejects.toThrow(TypeError);
		});
		const noForeignKeys = createBunSqliteExecutor(() => open(false), { enableForeignKeys: false });
		await expect(
			withImmediateRetry(noForeignKeys, (tx) => store.grantSession(tx)),
		).rejects.toThrow();
	});

	test("lockGrants refuses an unbounded or malformed lock request", async () => {
		await expect(
			harness.write((s) => s.grants.lockGrants("t", ["a", "b", "c"], "share")),
		).rejects.toThrow();
		await expect(
			harness.write((s) => s.grants.lockGrants("t", ["a"], "nowait" as never)),
		).rejects.toThrow();
	});

	test("database constraints reject structurally impossible rows even past the service", async () => {
		const base: Record<string, string | number | null> = {
			tenant_id: "raw",
			id: "g1",
			incarnation: "i1",
			root_id: "g1",
			parent_id: null,
			root_subject_type: "user",
			root_subject_id: "alice",
			issuer_type: "user",
			issuer_id: "alice",
			delegate_type: "user",
			delegate_id: "bob",
			audience: "aud",
			bounds: "{}",
			not_before: 1,
			expires_at: 2,
			max_onward_hops: 1,
			depth: 0,
			revision: 1,
			revoked_at: null,
			created_at: 1,
		};
		const insert = (row: Record<string, string | number | null>) => {
			const keys = Object.keys(row);
			admin
				.query(
					`INSERT INTO ${t.grant} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
				)
				.run(...Object.values(row));
		};
		for (const bad of [
			{ ...base, max_onward_hops: 2 },
			{ ...base, depth: 1 },
			{ ...base, issuer_id: "mallory" },
			{ ...base, delegate_id: "alice" },
			{ ...base, revision: 0 },
			{ ...base, expires_at: 1 },
			{ ...base, root_id: "elsewhere" },
			{ ...base, revision: 1.5 },
		])
			expect(() => insert(bad)).toThrow();
		insert(base);
		for (const bad of [
			{ ...base, id: "g2", parent_id: "g1", depth: 1, issuer_id: "bob", delegate_id: "carol" },
			{
				...base,
				id: "g3",
				parent_id: "missing",
				root_id: "g1",
				depth: 1,
				max_onward_hops: null,
				issuer_id: "bob",
				delegate_id: "carol",
			},
		])
			expect(() => insert(bad)).toThrow();
		insert({
			...base,
			id: "g4",
			parent_id: "g1",
			root_id: "g1",
			depth: 1,
			max_onward_hops: null,
			issuer_id: "bob",
			delegate_id: "carol",
		});
		const outcome = (kind: string, receipt: string | null) =>
			admin
				.query(
					`INSERT INTO ${t.outcome} (lookup_key, attempt, tenant_id, actor_type, actor_id, subject_type, subject_id, mode, profile, intent_digest, kind, authority_epoch, receipt, witness, effect_deadline, recorded_at)
 VALUES (?, 0, 'raw', 'agent', 'carol', 'user', 'alice', 'delegated', 'check', 'd', ?, 'e', ?, ?, ?, 1)`,
				)
				.run(`raw-${kind}-${receipt}`, kind, receipt, receipt, receipt === null ? null : 5);
		// O1: a root may not omit its hop budget, and a depth-1 child's parent must be its root.
		expect(() => insert({ ...base, id: "g6", root_id: "g6", max_onward_hops: null })).toThrow(
			/delegation_grant_shape/,
		);
		expect(() =>
			insert({
				...base,
				id: "g7",
				parent_id: "g4",
				root_id: "g1",
				depth: 1,
				max_onward_hops: null,
				issuer_id: "carol",
				delegate_id: "dave",
			}),
		).toThrow(/delegation_grant_shape/);
		expect(() => outcome("void", "{}")).toThrow();
		expect(() => outcome("receipt", null)).toThrow();
		expect(() => outcome("maybe", null)).toThrow();
		outcome("void", null);
	});

	const drift = async (statement: string, undo: string) => {
		admin.run(statement);
		try {
			await expect(migrate()).rejects.toThrow(/Incompatible delegated-authority schema/);
			// The same drift makes every store transaction unavailable, not just the migration.
			expect(
				await harness
					.write((s) => s.grants.sealInstant())
					.then(
						() => "admitted",
						(e: unknown) => (e as Error).name,
					),
			).toBe("ConsistencyUnavailableError");
		} finally {
			admin.run(undo);
		}
		await migrate();
		expect(await harness.write((s) => s.grants.sealInstant()).then(() => "admitted")).toBe(
			"admitted",
		);
	};

	test("existing grant installations acquire the keyed write table on explicit migration", async () => {
		admin.run(`DROP TABLE ${t.writeIdempotency}`);
		await expect(harness.write((s) => s.grants.sealInstant())).rejects.toThrow();
		await migrate();
		expect(
			await harness.write(
				(s) =>
					s.grants.readWrite?.({
						tenantId: "new",
						actor: { type: "user", id: "u" },
						op: "issueRoot",
						idempotencyKey: "key",
					}) ?? Promise.reject(Error("missing receipt store")),
			),
		).toBeUndefined();
	});
	test("migration adds both paging indexes to an existing v1 installation", async () => {
		admin.run(`DROP INDEX ${t.grantRootPageIndex}; DROP INDEX ${t.grantIssuerPageIndex}`);
		await migrate();
		expect(await harness.write((s) => s.grants.sealInstant())).toBeGreaterThan(0);
	});

	test("migration is idempotent and refuses drifted definitions, triggers and extra indexes", async () => {
		await migrate();
		await migrate();
		expect(createSqliteDelegationMigrations({ tablePrefix: prefix }).map((s) => s.name)).toEqual([
			...[t.decisionEvent, t.decisionPageIndex, t.decisionRetentionIndex].map(
				(name) => `decision-events:${name}`,
			),
			`delegated-authority:${t.grant}`,
			`delegated-authority:${t.grantRootIndex}`,
			`delegated-authority:${t.grantParentIndex}`,
			`delegated-authority:${t.grantLiveIndex}`,
			`delegated-authority:${t.grantRootPageIndex}`,
			`delegated-authority:${t.grantIssuerPageIndex}`,
			`delegated-authority:${t.outcome}`,
			`delegated-authority:${t.outcomeReceiptIndex}`,
			`delegated-authority:${t.writeIdempotency}`,
			`delegated-authority:${t.audit}`,
		]);
		await drift(
			`ALTER TABLE ${t.writeIdempotency} ADD COLUMN unexpected TEXT`,
			`ALTER TABLE ${t.writeIdempotency} DROP COLUMN unexpected`,
		);
		await drift(
			`CREATE TRIGGER ${prefix}_t AFTER INSERT ON ${t.grant} BEGIN SELECT 1; END`,
			`DROP TRIGGER ${prefix}_t`,
		);
		await drift(`CREATE INDEX ${prefix}_x ON ${t.outcome} (tenant_id)`, `DROP INDEX ${prefix}_x`);
		await drift(
			`DROP INDEX "${t.grantRootIndex}"; CREATE INDEX "${t.grantRootIndex}" ON "${t.grant}" (root_id)`,
			`DROP INDEX "${t.grantRootIndex}"; CREATE INDEX "${t.grantRootIndex}" ON "${t.grant}" (tenant_id, root_id)`,
		);
		// Missing and wrong live-leaf index.
		await drift(
			`DROP INDEX "${t.grantLiveIndex}"`,
			`CREATE INDEX "${t.grantLiveIndex}" ON "${t.grant}" (tenant_id, id, revision, revoked_at, expires_at)`,
		);
		await drift(
			`DROP INDEX "${t.grantLiveIndex}"; CREATE INDEX "${t.grantLiveIndex}" ON "${t.grant}" (tenant_id, id, revision, expires_at)`,
			`DROP INDEX "${t.grantLiveIndex}"; CREATE INDEX "${t.grantLiveIndex}" ON "${t.grant}" (tenant_id, id, revision, revoked_at, expires_at)`,
		);
		// A weakened table definition is refused (rebuilt here without its CHECK).
		const original = all(`SELECT sql FROM sqlite_schema WHERE name = ?`, t.audit)[0]?.sql as string;
		await drift(
			`ALTER TABLE ${t.audit} RENAME TO ${prefix}_audit_old; CREATE TABLE ${t.audit} (tenant_id TEXT NOT NULL, event_id TEXT NOT NULL, kind TEXT NOT NULL, grant_id TEXT NOT NULL, root_id TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, revision INTEGER NOT NULL, occurred_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, event_id)) STRICT`,
			`DROP TABLE ${t.audit}; ALTER TABLE ${prefix}_audit_old RENAME TO "${t.audit}"`,
		);
		expect(all(`SELECT sql FROM sqlite_schema WHERE name = ?`, t.audit)[0]?.sql).toBe(original);
		// Partial installation is refused, never completed.
		await drift(
			`ALTER TABLE ${t.audit} RENAME TO ${prefix}_audit_aside`,
			`ALTER TABLE ${prefix}_audit_aside RENAME TO "${t.audit}"`,
		);
	});

	test("an UPPERCASE-named trigger in main is refused by migration and every transaction", async () => {
		await drift(
			`CREATE TRIGGER undo_revoke AFTER UPDATE ON ${t.grant.toUpperCase()} BEGIN UPDATE ${t.grant} SET revoked_at = NULL WHERE tenant_id = NEW.tenant_id AND id = NEW.id; END`,
			`DROP TRIGGER undo_revoke`,
		);
		await drift(
			`CREATE TRIGGER drop_audit BEFORE INSERT ON "${t.audit.toUpperCase()}" BEGIN SELECT RAISE(IGNORE); END`,
			`DROP TRIGGER drop_audit`,
		);
	});

	describe("mandated partial unique receipt index", () => {
		const exact = `CREATE UNIQUE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (lookup_key) WHERE kind = 'receipt'`;
		const restore = `DROP INDEX IF EXISTS "${t.outcomeReceiptIndex}"; ${exact}`;

		test("is installed exactly beside the (lookup_key, attempt) primary key", () => {
			const indexes = all(
				`SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name`,
				t.outcome,
			);
			expect(indexes).toEqual([
				{ name: t.outcomeReceiptIndex, unique: 1, origin: "c", partial: 1 },
				{ name: `sqlite_autoindex_${t.outcome}_1`, unique: 1, origin: "pk", partial: 0 },
			]);
			expect(
				all(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`, t.outcomeReceiptIndex),
			).toEqual([{ name: "lookup_key" }]);
			expect(
				all(
					`SELECT name FROM pragma_index_info(?) ORDER BY seqno`,
					`sqlite_autoindex_${t.outcome}_1`,
				),
			).toEqual([{ name: "lookup_key" }, { name: "attempt" }]);
		});

		test("missing, non-unique, wrong predicate, wrong or extra columns are refused", async () => {
			await drift(`DROP INDEX "${t.outcomeReceiptIndex}"`, exact);
			for (const variant of [
				`CREATE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (lookup_key) WHERE kind = 'receipt'`,
				`CREATE UNIQUE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (lookup_key) WHERE kind = 'void'`,
				`CREATE UNIQUE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (lookup_key)`,
				`CREATE UNIQUE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (tenant_id) WHERE kind = 'receipt'`,
				`CREATE UNIQUE INDEX "${t.outcomeReceiptIndex}" ON "${t.outcome}" (lookup_key, attempt) WHERE kind = 'receipt'`,
			])
				await drift(`DROP INDEX "${t.outcomeReceiptIndex}"; ${variant}`, restore);
			await drift(
				`CREATE UNIQUE INDEX ${prefix}_second_unique ON ${t.outcome} (lookup_key, kind)`,
				`DROP INDEX ${prefix}_second_unique`,
			);
		});

		test("enforces one receipt per lookup key independently of the attempt check; voids unaffected", async () => {
			// A scratch database with the exact v1 DDL except the attempt CHECK (SQLite cannot drop a
			// CHECK in place), so the receipt index itself is what is exercised.
			const scratch = new Database(":memory:");
			try {
				for (const step of createSqliteDelegationMigrations({ tablePrefix: prefix })) {
					const sql = step.sql.replace(
						",\n  CONSTRAINT delegated_outcome_attempt CHECK (attempt = 0)",
						"",
					);
					if (step.name.endsWith(t.outcome)) expect(sql).not.toBe(step.sql);
					scratch.run(sql);
				}
				const insert = (attempt: number, kind: "receipt" | "void") =>
					scratch
						.query(
							`INSERT INTO ${t.outcome} (lookup_key, attempt, tenant_id, actor_type, actor_id, subject_type, subject_id, mode, profile, intent_digest, kind, authority_epoch, receipt, witness, effect_deadline, recorded_at)
 VALUES ('idx-key', ?, 'raw', 'agent', 'carol', 'user', 'alice', 'delegated', 'check', 'd', ?, 'e', ?, ?, ?, 1)`,
						)
						.run(
							attempt,
							kind,
							kind === "receipt" ? "{}" : null,
							kind === "receipt" ? "{}" : null,
							kind === "receipt" ? 5 : null,
						);
				insert(0, "receipt");
				expect(() => insert(1, "receipt")).toThrow(
					/UNIQUE constraint failed: dg_delegated_outcome_v1.lookup_key/,
				);
				insert(1, "void");
				insert(2, "void");
				expect(() => insert(0, "void")).toThrow(
					/UNIQUE constraint failed: dg_delegated_outcome_v1.lookup_key, dg_delegated_outcome_v1.attempt/,
				);
			} finally {
				scratch.close();
			}
		});
	});

	describe("per-transaction TEMP shadow and trigger admission (NOCASE)", () => {
		/** Runs one store transaction on a connection that first executed `prepare`. */
		const onConnection = async (prepare: string) => {
			// TEMP objects belong to one connection: create them through the executor, on its own.
			const executor = createBunSqliteExecutor(() => open());
			try {
				await sqlExec(executor, prepare);
				return await withImmediateRetry(executor, async (tx) => {
					await store.grantSession(tx);
					return "admitted";
				}).catch((error: unknown) => (error as Error).name);
			} finally {
				await executor.close();
			}
		};
		test("TEMP shadow tables (any case) and TEMP triggers on main tables are unavailable", async () => {
			for (const prepare of [
				`CREATE TEMP TABLE ${t.grant} AS SELECT * FROM main.${t.grant}`,
				`CREATE TEMP TABLE ${t.grant.toUpperCase()} (x INTEGER)`,
				`CREATE TEMP TABLE "${t.outcome.toUpperCase()}" (x INTEGER)`,
				`CREATE TEMP VIEW ${t.audit} AS SELECT 1 AS x`,
				`CREATE TEMP TRIGGER undo_revoke AFTER UPDATE ON main.${t.grant} BEGIN UPDATE main.${t.grant} SET revoked_at = NULL WHERE tenant_id = NEW.tenant_id AND id = NEW.id; END`,
				`CREATE TEMP TRIGGER drop_outcome BEFORE INSERT ON main.${t.outcome.toUpperCase()} BEGIN SELECT RAISE(IGNORE); END`,
				`CREATE TEMP TABLE scratch (x INTEGER); CREATE INDEX temp.${t.outcomeReceiptIndex} ON scratch (x)`,
			])
				expect(await onConnection(prepare)).toBe("ConsistencyUnavailableError");
			// An unrelated TEMP object does not block, and the shadow above never reached main.
			expect(await onConnection(`CREATE TEMP TABLE unrelated (x INTEGER)`)).toBe("admitted");
			await migrate();
		});
	});
	test("the table prefix is captured once: mutating the options object cannot switch families", async () => {
		const options = { tablePrefix: prefix };
		const captured = createSqliteDelegationStore(options);
		// `dz` is never migrated: admitting it would fail closed.
		options.tablePrefix = "dz";
		const executor = createBunSqliteExecutor(() => open());
		const result = await withImmediateRetry(
			executor,
			async (tx) => {
				await captured.grantSession(tx);
				await captured.outcomeSession(tx);
				return "admitted";
			},
			{ attempts: 1 },
		).catch((error: unknown) => (error as Error).name);
		expect(result).toBe("admitted");
		expect(captured.tables).toEqual(t);
	});
	describe("N1: admission is per table family (prefix) within one transaction", () => {
		const other = createSqliteDelegationStore({ tablePrefix: "dh" });
		const both = async (prepare = "") => {
			const executor = createBunSqliteExecutor(() => open());
			try {
				if (prepare) await sqlExec(executor, prepare);
				return await withImmediateRetry(
					executor,
					async (tx) => {
						// Store `dg` admits first on this exact registered attempt ...
						await store.grantSession(tx);
						await store.outcomeSession(tx);
						// ... which must not vouch for store `dh`.
						return other.grantSession(tx).then(
							() => "admitted",
							(error: unknown) => (error as Error).name,
						);
					},
					{ attempts: 1 },
				);
			} finally {
				await executor.close();
			}
		};
		test("a drifted second prefix is refused on the same attempt the first prefix admitted", async () => {
			await applySqliteDelegationMigrations(adminExecutor, { tablePrefix: "dh" });
			expect(await both()).toBe("admitted");
			// Uppercase main trigger that would undo every revocation on the second family.
			admin.run(
				`CREATE TRIGGER dh_undo AFTER UPDATE ON DH_DELEGATION_GRANT_V1 BEGIN UPDATE dh_delegation_grant_v1 SET revoked_at = NULL WHERE tenant_id = NEW.tenant_id AND id = NEW.id; END`,
			);
			try {
				expect(await both()).toBe("ConsistencyUnavailableError");
			} finally {
				admin.run("DROP TRIGGER dh_undo");
			}
			// TEMP trigger on the second family, created on the transaction's own connection.
			expect(
				await both(
					"CREATE TEMP TRIGGER dh_temp_undo AFTER UPDATE ON main.dh_delegation_grant_v1 BEGIN SELECT 1; END",
				),
			).toBe("ConsistencyUnavailableError");
			expect(await both()).toBe("admitted");
		});
	});

	describe("I-1 and I-6: adapter factory and sharing migration owner opt-in", () => {
		test("descriptor.delegation wires applyResourceSharingMigrations and adapter.delegation end-to-end", async () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-deleg-owner-")));
			const dbPath = join(dir, "owner.db");
			const db = new Database(dbPath);
			const executor = createBunSqliteExecutor(dbPath);
			try {
				db.run("PRAGMA journal_mode = WAL");
				db.run("PRAGMA foreign_keys = ON");
				db.run(
					"CREATE TABLE documents (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (tenant_id, id)) STRICT",
				);
				const baseDescriptor: SqliteResourceDescriptor = {
					resourceType: "document",
					table: "documents",
					tenantColumn: "tenant_id",
					idColumn: "id",
					resourceVersionColumn: "version",
					sharingTablePrefix: "doc",
					resourceFromRow: (row) =>
						trustedResource({ type: "document", id: String(row.id) }, [], {}),
				};
				// Without delegation: adapter.delegation is undefined and no delegation DDL is emitted.
				const plainAdapter = createSqliteSharingAdapter({
					executor,
					resource: baseDescriptor,
					lockEligibleSubjects: async () => true,
				});
				expect(plainAdapter.delegation).toBeUndefined();
				expect(
					createResourceSharingMigrations(baseDescriptor).some((step) =>
						step.name.startsWith("delegated-authority:"),
					),
				).toBe(false);

				// With delegation: migration owner installs & admits the tables; adapter exposes delegation store.
				const descriptor: SqliteResourceDescriptor = {
					...baseDescriptor,
					delegation: { tablePrefix: "app_dg" },
				};
				expect(
					createResourceSharingMigrations(descriptor).some((step) =>
						step.name.startsWith("delegated-authority:"),
					),
				).toBe(true);
				await applyResourceSharingMigrations(executor, descriptor);
				await applyResourceSharingMigrations(executor, descriptor);

				const adapter = createSqliteSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				});
				const delegationStore = adapter.delegation;
				expect(delegationStore).toBeDefined();
				if (!delegationStore) throw new Error("expected delegation store");
				const policy = definePolicy({
					resources: { document: { actions: ["read"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:read" }],
						},
					},
				});
				const service = createDelegationGrantService({
					model: createDelegationGrantModel({
						delegableOperations: [{ profile: "check", permission: "document:read" }],
					}),
					registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
					receivingAudience: "docs-app",
				});
				const alice = { type: "user", id: "alice" };
				const agent = { type: "service", id: "agent" };
				const doc = trustedResource({ type: "document", id: "d1" }, [], {});
				const resolveAnchor = async (resource: { readonly type: string; readonly id: string }) =>
					resource.type === "document" && resource.id === "d1"
						? { incarnationId: "inc-d1" }
						: undefined;
				const now = Date.now();
				const decision = await adapter.withLifecycleTransaction(async (tx) => {
					const grants = await delegationStore.grantSession(tx);
					const issued = await service.issueRoot({
						session: grants,
						tenantId: "t1",
						trustedActor: alice,
						dispatch: { mode: "direct" },
						policy,
						eligible: async () => true,
						resolveAnchor,
						request: {
							delegate: agent,
							audience: "docs-app",
							maxOnwardHops: 0,
							bounds: {
								operations: [
									{
										profile: "check",
										permission: "document:read",
										fields: { resourceWide: true, exact: [] },
									},
								],
								modes: ["check"],
								anchors: [
									{
										resource: { type: "document", id: "d1" },
										incarnationId: "inc-d1",
										appliesTo: "self",
									},
								],
								notBefore: now - 60_000,
								expiresAt: now + 60_000,
							},
						},
					});
					if (!issued.ok) throw new Error(issued.reason);
					return checkDelegated({
						service,
						session: grants,
						tenantId: "t1",
						trustedActor: agent,
						dispatch: {
							mode: "delegated",
							representedSubject: alice,
							actor: agent,
							grantId: issued.grant.id,
							audience: "docs-app",
						},
						policy,
						tuple: {
							permission: "document:read",
							resource: { type: "document", id: "d1" },
							incarnationId: "inc-d1",
							ancestry: [],
						},
						resource: doc,
						eligible: async () => true,
						resolveAnchor,
						loadPartyBinding: async (party) => ({
							subject: party,
							assignments:
								party.id === "alice"
									? [
											{
												subject: alice,
												role: "reader",
												scope: { resource: { type: "document", id: "d1" }, appliesTo: "self" },
											},
										]
									: [],
						}),
					});
				});
				expect(decision.allowed).toBe(true);
				expect(decision.code).toBe("ALLOWED");
			} finally {
				await executor.close();
				db.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});
