import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
/**
 * Delegated grant/outcome store on a real PostgreSQL server (SERIALIZABLE, row locks,
 * SSI). Gated by `postgres-gate.ts`; CI sets ROLEBOOK_REQUIRE_POSTGRES=1.
 */
import { strictDelegatedCheck } from "@rolebook/sharing/internal/delegation";
import { Pool } from "pg";
import { decisionStoreScenarios } from "../../sharing/tests/decision-store-scenarios.js";
import {
	delegationStoreScenarios,
	type DelegationStoreHarness,
	type StoreSessions,
} from "../../sharing/tests/delegation-store-scenarios.js";
import { createPostgresSharingAdapter } from "../src/adapter.js";
import {
	createPostgresDecisionEventMigrations,
	createPostgresDelegationMigrations,
} from "../src/delegation-migrations.js";
import {
	createPostgresDecisionEventStore,
	createPostgresDelegationStore,
} from "../src/delegation-store.js";
import { applyPostgresMigrations, PostgresMigrationError } from "../src/migrate.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createResourceSharingMigrations, type PostgresResourceDescriptor } from "../src/schema.js";
import {
	asSerializablePostgresTransaction,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlRow,
	type SqlValue,
} from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
suite("delegated authority store PostgreSQL", () => {
	const schema = `deleg_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		options: `-c search_path=${schema}`,
		max: 6,
		connectionTimeoutMillis: 30_000,
	});
	const executor = createPgExecutor(pool);
	/**
	 * Driver-level clock fault: a pass-through executor whose transactions rewrite ONLY the store's
	 * `clock_timestamp()` reading by `clockFault.offsetMs`. withSerializableRetry still registers
	 * its own scoped transaction over it, so every production guard runs unchanged.
	 */
	const clockFault = { offsetMs: 0 };
	const faultTx = (tx: ParameterizedSqlExecutor): ParameterizedSqlExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
			const result = await tx.query<TRow>(sql, values);
			if (!sql.includes("clock_timestamp()") || clockFault.offsetMs === 0) return result;
			if (!result.rows.every((row) => Object.hasOwn(row, "now_ms"))) return result;
			return {
				...result,
				rows: result.rows.map((row) => ({
					...row,
					now_ms: String(Number(row.now_ms) - clockFault.offsetMs),
				})) as unknown as readonly TRow[],
			};
		},
		transaction: (options, operation) => tx.transaction(options, operation),
	});
	const faulting: ParameterizedSqlExecutor = {
		query: (sql, values) => executor.query(sql, values),
		transaction: (options, operation) =>
			executor.transaction(options, (tx) =>
				operation(asSerializablePostgresTransaction(faultTx(tx))),
			),
	};
	const prefix = "dg";
	const store = createPostgresDelegationStore({ tablePrefix: prefix, schema });
	const t = store.tables;
	const migrate = () =>
		applyPostgresMigrations(
			executor,
			createPostgresDelegationMigrations({ tablePrefix: prefix, schema }),
			{
				attempts: 1,
			},
		);
	let tenantCounter = 0;

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await migrate();
		await executor.query(
			`CREATE TABLE ${prefix}_effect (key text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())`,
		);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("a strict loader cannot query its transaction after timeout", async () => {
		let probe: (() => Promise<unknown>) | undefined;
		let nested: (() => Promise<unknown>) | undefined;
		const decision = await createPostgresDelegationStore({
			schema,
			tablePrefix: prefix,
			executor,
		}).checkDelegatedStrict(
			(tx) => {
				probe = () => tx.query("SELECT 1");
				nested = () =>
					tx.transaction({ isolationLevel: "serializable" }, async (inner) =>
						inner.query("SELECT 1"),
					);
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
		const options = { tablePrefix: "ed", executor, schema };
		const install = () =>
			applyPostgresMigrations(executor, createPostgresDecisionEventMigrations(options), {
				attempts: 1,
			});
		await install();
		const log = createPostgresDecisionEventStore(options);
		expect(await log.read({ tenantId: "tenant", limit: 1 })).toEqual([]);
		await executor.query(`DROP INDEX ${schema}.ed_decision_page_idx`);
		await expect(install()).rejects.toThrow();
	});

	decisionStoreScenarios(
		createPostgresDelegationStore({ tablePrefix: prefix, executor: executor, schema }),
		(fn) => withSerializableRetry(executor, async (tx) => fn(await store.grantSession(tx))),
		`"${schema}"."${t.decisionEvent}"`,
	);
	const sessions = async (tx: SerializablePostgresTransaction): Promise<StoreSessions> => ({
		grants: await store.grantSession(tx),
		outcomes: await store.outcomeSession(tx),
		async effect(key) {
			await tx.query(`INSERT INTO ${prefix}_effect (key) VALUES ($1)`, [key]);
		},
	});
	const harness: DelegationStoreHarness = {
		concurrent: true,
		clockFault,
		write: (work) =>
			withSerializableRetry(faulting, async (tx) => work(await sessions(tx)), {
				attempts: 10,
				backoffMs: () => 0,
			}),
		writeOnce: (work) =>
			withSerializableRetry(faulting, async (tx) => work(await sessions(tx)), { attempts: 1 }),
		async row(tenantId, id) {
			return (
				await executor.query(`SELECT * FROM ${t.grant} WHERE tenant_id = $1 AND id = $2`, [
					tenantId,
					id,
				])
			).rows[0];
		},
		async rows(tenantId) {
			return (await executor.query(`SELECT * FROM ${t.grant} WHERE tenant_id = $1`, [tenantId]))
				.rows;
		},
		async auditKinds(tenantId, grantId) {
			return (
				await executor.query(
					`SELECT kind FROM ${t.audit} WHERE tenant_id = $1 AND grant_id = $2 ORDER BY occurred_at, kind`,
					[tenantId, grantId],
				)
			).rows.map((r) => r.kind as string);
		},
		async effectCount(key) {
			return Number(
				(await executor.query(`SELECT count(*) AS n FROM ${prefix}_effect WHERE key = $1`, [key]))
					.rows[0]?.n,
			);
		},
		async outcomeCount() {
			return Number((await executor.query(`SELECT count(*) AS n FROM ${t.outcome}`)).rows[0]?.n);
		},
		async corruptBounds(tenantId, id, bounds) {
			await executor.query(`UPDATE ${t.grant} SET bounds = $3 WHERE tenant_id = $1 AND id = $2`, [
				tenantId,
				id,
				bounds,
			]);
		},
	};

	delegationStoreScenarios(
		() => harness,
		() => {
			tenantCounter += 1;
			return `pg-t${tenantCounter}`;
		},
	);

	test("sessions require a registered SERIALIZABLE transaction", async () => {
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const unregistered = asSerializablePostgresTransaction(tx);
			await expect(store.grantSession(unregistered)).rejects.toThrow(TypeError);
			await expect(store.outcomeSession(unregistered)).rejects.toThrow(TypeError);
			const check = strictDelegatedCheck<SerializablePostgresTransaction>(
				(fn) => fn(unregistered),
				(transaction) => store.grantSession(transaction),
			);
			let loaded = false;
			expect(
				await check(() => {
					loaded = true;
					throw new Error("unregistered loader ran");
				}),
			).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});
			expect(loaded).toBe(false);
		});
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
		const base = {
			tenant_id: "raw",
			id: "g1",
			incarnation: "i1",
			root_id: "g1",
			parent_id: null as string | null,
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
			max_onward_hops: 1 as number | null,
			depth: 0,
			revision: 1,
			revoked_at: null as number | null,
			created_at: 1,
		};
		const insert = (row: typeof base) => {
			const keys = Object.keys(row);
			return executor.query(
				`INSERT INTO ${t.grant} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
				Object.values(row),
			);
		};
		for (const bad of [
			{ ...base, max_onward_hops: 2 },
			{ ...base, depth: 1 },
			{ ...base, issuer_id: "mallory" },
			{ ...base, delegate_id: "alice" },
			{ ...base, revision: 0 },
			{ ...base, expires_at: 1 },
			{ ...base, root_id: "elsewhere" },
		])
			await expect(insert(bad)).rejects.toThrow();
		await insert(base);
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
			await expect(insert(bad)).rejects.toThrow();
		await insert({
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
			executor.query(
				`INSERT INTO ${t.outcome} (lookup_key, attempt, tenant_id, actor_type, actor_id, subject_type, subject_id, mode, profile, intent_digest, kind, authority_epoch, receipt, witness, effect_deadline, recorded_at)
 VALUES ($1, 0, 'raw', 'agent', 'carol', 'user', 'alice', 'delegated', 'check', 'd', $2, 'e', $3, $3, $4, 1)`,
				[`raw-${kind}-${receipt}`, kind, receipt, receipt === null ? null : 5],
			);
		// O1: a root may not omit its hop budget (NULL must not slip through IN (0, 1)), and a
		// depth-1 child's parent must be its root.
		await expect(
			insert({ ...base, id: "g6", root_id: "g6", max_onward_hops: null }),
		).rejects.toThrow(/delegation_grant_shape/);
		await expect(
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
		).rejects.toThrow(/delegation_grant_shape/);
		await expect(outcome("void", "{}")).rejects.toThrow();
		await expect(outcome("receipt", null)).rejects.toThrow();
		await expect(outcome("maybe", null)).rejects.toThrow();
		await outcome("void", null);
	});

	test("migration adds both paging indexes to an existing v1 installation", async () => {
		await executor.query(
			`DROP INDEX ${t.grantRootPageIndex}; DROP INDEX ${t.grantIssuerPageIndex}`,
		);
		await migrate();
		expect(
			(
				await executor.query(
					`SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname IN ($2, $3)`,
					[schema, t.grantRootPageIndex, t.grantIssuerPageIndex],
				)
			).rows,
		).toHaveLength(2);
	});

	test("migration is idempotent and refuses drifted tables", async () => {
		await migrate();
		await migrate();
		const drift = async (statement: string, undo: string) => {
			await executor.query(statement);
			try {
				await expect(migrate()).rejects.toBeInstanceOf(PostgresMigrationError);
			} finally {
				await executor.query(undo);
			}
			await migrate();
		};
		const checkName = (
			await executor.query(
				`SELECT conname FROM pg_constraint WHERE conrelid = '${t.grant}'::regclass AND conname = 'delegation_grant_shape'`,
			)
		).rows[0]?.conname;
		expect(checkName).toBe("delegation_grant_shape");
		await drift(
			`ALTER TABLE ${t.writeIdempotency} ADD COLUMN unexpected TEXT`,
			`ALTER TABLE ${t.writeIdempotency} DROP COLUMN unexpected`,
		);
		await drift(
			`ALTER TABLE ${t.grant} DROP CONSTRAINT delegation_grant_parties`,
			`ALTER TABLE ${t.grant} ADD CONSTRAINT delegation_grant_parties CHECK ((delegate_type <> root_subject_type OR delegate_id <> root_subject_id) AND (delegate_type <> issuer_type OR delegate_id <> issuer_id))`,
		);
		await drift(
			`ALTER TABLE ${t.outcome} ADD COLUMN extra text`,
			`ALTER TABLE ${t.outcome} DROP COLUMN extra`,
		);
		await drift(
			`ALTER TABLE ${t.outcome} DROP CONSTRAINT delegated_outcome_kind; ALTER TABLE ${t.outcome} ADD CONSTRAINT delegated_outcome_kind CHECK (kind IN ('receipt', 'void'))`,
			`ALTER TABLE ${t.outcome} DROP CONSTRAINT delegated_outcome_kind; ALTER TABLE ${t.outcome} ADD CONSTRAINT delegated_outcome_kind CHECK ((kind = 'receipt' AND receipt IS NOT NULL AND witness IS NOT NULL AND effect_deadline IS NOT NULL) OR (kind = 'void' AND receipt IS NULL AND witness IS NULL AND effect_deadline IS NULL))`,
		);
		await drift(
			`CREATE UNIQUE INDEX ${prefix}_extra_unique ON ${t.audit} (event_id)`,
			`DROP INDEX ${prefix}_extra_unique`,
		);
		await drift(
			`ALTER TABLE ${t.grant} ENABLE ROW LEVEL SECURITY`,
			`ALTER TABLE ${t.grant} DISABLE ROW LEVEL SECURITY`,
		);
		// Every mandated index is required on an existing installation: missing = refused.
		await drift(
			`DROP INDEX ${t.grantRootIndex}`,
			`CREATE INDEX ${t.grantRootIndex} ON ${t.grant} (tenant_id, root_id)`,
		);
		await drift(
			`DROP INDEX ${t.grantLiveIndex}`,
			`CREATE INDEX ${t.grantLiveIndex} ON ${t.grant} (tenant_id, id, revision, revoked_at, expires_at)`,
		);
		await drift(
			`DROP INDEX ${t.grantLiveIndex}; CREATE INDEX ${t.grantLiveIndex} ON ${t.grant} (tenant_id, id, revision, expires_at)`,
			`DROP INDEX ${t.grantLiveIndex}; CREATE INDEX ${t.grantLiveIndex} ON ${t.grant} (tenant_id, id, revision, revoked_at, expires_at)`,
		);
		await drift(
			`DROP INDEX ${t.grantRootIndex}; CREATE INDEX ${t.grantRootIndex} ON ${t.grant} (root_id)`,
			`DROP INDEX ${t.grantRootIndex}; CREATE INDEX ${t.grantRootIndex} ON ${t.grant} (tenant_id, root_id)`,
		);
		await drift(
			`ALTER TABLE ${t.audit} ALTER COLUMN occurred_at SET DEFAULT 0`,
			`ALTER TABLE ${t.audit} ALTER COLUMN occurred_at DROP DEFAULT`,
		);
		// Partial installation is refused, never completed.
		await drift(
			`ALTER TABLE ${t.audit} RENAME TO ${prefix}_audit_aside`,
			`ALTER TABLE ${prefix}_audit_aside RENAME TO ${t.audit}`,
		);
	});

	describe("mandated partial unique receipt index", () => {
		const restore = `DROP INDEX IF EXISTS ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key) WHERE kind = 'receipt'`;
		const refused = async (statement: string, message: RegExp, cleanup = "") => {
			await executor.query(statement);
			try {
				const error = await migrate().then(
					() => undefined,
					(caught: unknown) => caught,
				);
				expect(error).toBeInstanceOf(PostgresMigrationError);
				expect(String((error as Error).message)).toMatch(message);
			} finally {
				await executor.query(`${cleanup}${restore}`);
			}
			await migrate();
		};

		test("is installed exactly beside the (lookup_key, attempt) primary key", async () => {
			const rows = (
				await executor.query(
					`SELECT c.relname, i.indisunique, i.indisprimary, pg_get_expr(i.indpred, i.indrelid) AS predicate,
 array(SELECT a.attname::text FROM unnest(i.indkey::smallint[]) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.o) AS columns
 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = '${t.outcome}'::regclass ORDER BY i.indisprimary DESC`,
				)
			).rows;
			expect(rows).toEqual([
				{
					relname: `${t.outcome}_pkey`,
					indisunique: true,
					indisprimary: true,
					predicate: null,
					columns: ["lookup_key", "attempt"],
				},
				{
					relname: t.outcomeReceiptIndex,
					indisunique: true,
					indisprimary: false,
					predicate: "(kind = 'receipt'::text)",
					columns: ["lookup_key"],
				},
			]);
		});

		test("missing, non-unique, wrong predicate, wrong or extra columns, or wrong name are refused", async () => {
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}`,
				/unexpected constraints|missing its required partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key) WHERE kind = 'receipt'`,
				/unexpected constraints|partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key) WHERE kind = 'void'`,
				/incompatible receipt index predicate/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key)`,
				/partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (tenant_id) WHERE kind = 'receipt'`,
				/partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key, attempt) WHERE kind = 'receipt'`,
				/partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${t.outcome} (lookup_key DESC) WHERE kind = 'receipt'`,
				/partial unique receipt index/,
			);
			await refused(
				`DROP INDEX ${t.outcomeReceiptIndex}; CREATE UNIQUE INDEX ${prefix}_other_receipt_key ON ${t.outcome} (lookup_key) WHERE kind = 'receipt'`,
				/partial unique receipt index/,
				`DROP INDEX IF EXISTS ${prefix}_other_receipt_key; `,
			);
			await refused(
				`CREATE UNIQUE INDEX ${prefix}_second_unique ON ${t.outcome} (lookup_key, kind)`,
				/unexpected constraints/,
				`DROP INDEX IF EXISTS ${prefix}_second_unique; `,
			);
		});

		test("enforces one receipt per lookup key independently of the attempt check; voids unaffected", async () => {
			// Temporarily remove the attempt = 0 CHECK so the index itself is what is exercised.
			await executor.query(`ALTER TABLE ${t.outcome} DROP CONSTRAINT delegated_outcome_attempt`);
			try {
				const insert = (attempt: number, kind: "receipt" | "void") =>
					executor.query(
						`INSERT INTO ${t.outcome} (lookup_key, attempt, tenant_id, actor_type, actor_id, subject_type, subject_id, mode, profile, intent_digest, kind, authority_epoch, receipt, witness, effect_deadline, recorded_at)
 VALUES ('idx-key', $1, 'raw', 'agent', 'carol', 'user', 'alice', 'delegated', 'check', 'd', $2, 'e', $3, $3, $4, 1)`,
						[attempt, kind, kind === "receipt" ? "{}" : null, kind === "receipt" ? 5 : null],
					);
				await insert(0, "receipt");
				const duplicate = await insert(1, "receipt").then(
					() => undefined,
					(error: unknown) => error as { code?: string; constraint?: string },
				);
				expect(duplicate?.code).toBe("23505");
				expect(duplicate?.constraint).toBe(t.outcomeReceiptIndex);
				await insert(1, "void");
				await insert(2, "void");
				// And the (lookup_key, attempt) key still makes receipt and void race for one row.
				const sameRow = await insert(0, "void").then(
					() => undefined,
					(error: unknown) => error as { code?: string; constraint?: string },
				);
				expect(sameRow?.constraint).toBe(`${t.outcome}_pkey`);
				// While the attempt check is missing the schema is drift and refused.
				await expect(migrate()).rejects.toBeInstanceOf(PostgresMigrationError);
			} finally {
				await executor.query(`DELETE FROM ${t.outcome} WHERE lookup_key = 'idx-key'`);
				await executor.query(
					`ALTER TABLE ${t.outcome} ADD CONSTRAINT delegated_outcome_attempt CHECK (attempt = 0)`,
				);
			}
			await migrate();
		});
	});

	describe("per-attempt relation admission (temp shadows, late triggers, RLS)", () => {
		const unavailable = (prepare: (tx: SerializablePostgresTransaction) => Promise<unknown>) =>
			withSerializableRetry(
				executor,
				async (tx) => {
					await prepare(tx);
					return store.grantSession(tx);
				},
				{ attempts: 1 },
			).then(
				() => "admitted",
				(error: unknown) => (error as Error).name,
			);

		test("a TEMP shadow on the connection makes the attempt unavailable (when TEMP is grantable)", async () => {
			const temp = (
				await executor.query(`SELECT has_database_privilege(current_database(), 'TEMP') AS temp`)
			).rows[0]?.temp;
			if (temp !== true) {
				// The restricted contract role cannot create TEMP relations at all, so on this
				// database the shadow is not constructible; prove that rather than skip silently.
				await expect(
					withSerializableRetry(
						executor,
						(tx) => tx.query(`CREATE TEMP TABLE ${t.grant} (x int)`),
						{ attempts: 1 },
					),
				).rejects.toThrow(/permission denied to create temporary tables/);
				return;
			}
			expect(
				await unavailable((tx) =>
					tx.query(
						`CREATE TEMP TABLE ${t.grant} ON COMMIT DROP AS SELECT * FROM ${schema}.${t.grant}`,
					),
				),
			).toBe("ConsistencyUnavailableError");
		});

		test("P1: a COMPLETE search_path shadow family is never consulted; statements bind to the trusted schema", async () => {
			const shadow = `${schema}_shadow`;
			await executor.query(`CREATE SCHEMA ${shadow}`);
			try {
				// A complete, trigger-free delegation table family earlier on the path,
				// holding a forged live grant that the primary schema does not contain.
				for (const table of [t.grant, t.outcome, t.audit, t.writeIdempotency])
					await executor.query(
						`CREATE TABLE ${shadow}.${table} (LIKE ${schema}.${table} INCLUDING ALL)`,
					);
				await executor.query(
					`INSERT INTO ${shadow}.${t.grant} (tenant_id, id, incarnation, root_id, parent_id, root_subject_type, root_subject_id, issuer_type, issuer_id, delegate_type, delegate_id, audience, bounds, not_before, expires_at, max_onward_hops, depth, revision, revoked_at, created_at)
 VALUES ('p1', 'forged', 'i', 'forged', NULL, 'user', 'alice', 'user', 'alice', 'user', 'mallory', 'aud', '{}', 0, 9999999999999, 1, 0, 1, NULL, 0)`,
				);
				const observed = await withSerializableRetry(
					executor,
					async (tx) => {
						await tx.query(`SET LOCAL search_path = ${shadow}, ${schema}`);
						const grants = await store.grantSession(tx);
						const outcomes = await store.outcomeSession(tx);
						const forged = await grants.readGrant("p1", "forged");
						await grants.appendAudit({
							tenantId: "p1",
							eventId: "p1-event",
							kind: "grant.issued",
							grantId: "g",
							rootId: "g",
							actorType: "user",
							actorId: "alice",
							revision: 1,
							occurredAt: 1,
						});
						const missing = await outcomes.readOutcome("p1", "p1-none");
						return { forged, missing };
					},
					{ attempts: 1 },
				);
				expect(observed).toEqual({ forged: undefined, missing: undefined });
				const where = async (table: string) => [
					Number(
						(
							await executor.query(
								`SELECT count(*) AS n FROM ${schema}.${table} WHERE tenant_id = 'p1'`,
							)
						).rows[0]?.n,
					),
					Number(
						(
							await executor.query(
								`SELECT count(*) AS n FROM ${shadow}.${table} WHERE tenant_id = 'p1'`,
							)
						).rows[0]?.n,
					),
				];
				// The audit row landed in the trusted schema, not in the shadow.
				expect(await where(t.audit)).toEqual([1, 0]);
				expect(await where(t.grant)).toEqual([0, 1]);
				// If the trusted schema itself lacks the family, the attempt is unavailable even though a
				// complete family is reachable on search_path.
				const elsewhere = createPostgresDelegationStore({
					tablePrefix: prefix,
					schema: `${schema}_missing`,
				});
				expect(
					await withSerializableRetry(
						executor,
						async (tx) => {
							await tx.query(`SET LOCAL search_path = ${shadow}, ${schema}`);
							return elsewhere.grantSession(tx);
						},
						{ attempts: 1 },
					).then(
						() => "admitted",
						(error: unknown) => (error as Error).name,
					),
				).toBe("ConsistencyUnavailableError");
				// Binding to the shadow schema explicitly only admits what that schema really is.
				const shadowStore = createPostgresDelegationStore({ tablePrefix: prefix, schema: shadow });
				expect(
					await withSerializableRetry(executor, async (tx) => shadowStore.grantSession(tx), {
						attempts: 1,
					}).then(
						() => "admitted",
						(error: unknown) => (error as Error).name,
					),
				).toBe("admitted");
			} finally {
				await executor.query(`DELETE FROM ${schema}.${t.audit} WHERE tenant_id = 'p1'`);
				await executor.query(`DROP SCHEMA ${shadow} CASCADE`);
			}
		});

		test("P1: a store without a trusted schema cannot be constructed (fails closed)", () => {
			for (const bad of [undefined, "", "a.b", "x;drop", 7])
				expect(() =>
					createPostgresDelegationStore({ tablePrefix: prefix, schema: bad as never }),
				).toThrow();
		});

		test("a trigger, rule or RLS added after migration is refused at runtime", async () => {
			const cases: [string, string][] = [
				[
					`CREATE FUNCTION ${schema}.undo_revoke() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.revoked_at := NULL; RETURN NEW; END'; CREATE TRIGGER undo BEFORE UPDATE ON ${schema}.${t.grant} FOR EACH ROW EXECUTE FUNCTION ${schema}.undo_revoke()`,
					`DROP TRIGGER undo ON ${schema}.${t.grant}; DROP FUNCTION ${schema}.undo_revoke()`,
				],
				[
					`CREATE RULE no_audit AS ON INSERT TO ${schema}.${t.audit} DO INSTEAD NOTHING`,
					`DROP RULE no_audit ON ${schema}.${t.audit}`,
				],
				[
					`ALTER TABLE ${schema}.${t.outcome} ENABLE ROW LEVEL SECURITY`,
					`ALTER TABLE ${schema}.${t.outcome} DISABLE ROW LEVEL SECURITY`,
				],
			];
			for (const [apply, undo] of cases) {
				await executor.query(apply);
				try {
					expect(await unavailable(async () => undefined)).toBe("ConsistencyUnavailableError");
				} finally {
					await executor.query(undo);
				}
			}
			expect(await unavailable(async () => undefined)).toBe("admitted");
		});
	});

	describe("I-1 and I-6: explicit schema migrations and adapter factory opt-in", () => {
		test("a receipt index with NULLS NOT DISTINCT is refused where the server has it", async () => {
			const version = await executor.query(
				"SELECT current_setting('server_version_num')::int AS v",
			);
			if (Number(version.rows[0]?.v) < 150_000) return;
			const steps = createPostgresDelegationMigrations({ tablePrefix: prefix, schema });
			const recreate = async (option: string) => {
				await executor.query(`DROP INDEX ${schema}.${t.outcomeReceiptIndex}`);
				await executor.query(
					`CREATE UNIQUE INDEX ${t.outcomeReceiptIndex} ON ${schema}.${t.outcome} (lookup_key) ${option} WHERE kind = 'receipt'`,
				);
			};
			await recreate("NULLS NOT DISTINCT");
			try {
				await expect(applyPostgresMigrations(executor, steps, { attempts: 1 })).rejects.toThrow(
					PostgresMigrationError,
				);
			} finally {
				await recreate("");
			}
			await applyPostgresMigrations(executor, steps, { attempts: 1 });
		});

		test("migrations qualify every statement with the explicit schema and work regardless of search_path", async () => {
			const steps = createPostgresDelegationMigrations({ tablePrefix: prefix, schema });
			expect(steps).toHaveLength(1);
			expect(steps[0]?.sql).toContain(`"${schema}"."${t.grant}"`);
			// Re-running migration with an empty search_path still admits the explicit schema.
			const emptyPathPool = new Pool({
				connectionString: postgresTestUrl,
				options: `-c search_path=`,
				max: 2,
				connectionTimeoutMillis: 30_000,
			});
			try {
				await applyPostgresMigrations(createPgExecutor(emptyPathPool), steps, { attempts: 1 });
			} finally {
				await emptyPathPool.end();
			}
			const descriptor: PostgresResourceDescriptor = {
				resourceType: "document",
				table: `${schema}.documents`,
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
				resourceFromRow: (row) => trustedResource({ type: "document", id: String(row.id) }, [], {}),
				delegation: { tablePrefix: prefix },
			};
			const ownerSteps = createResourceSharingMigrations(descriptor);
			expect(
				ownerSteps.some((step) => step.name === `delegated-authority:${schema}:${prefix}:v1`),
			).toBe(true);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			expect(adapter.delegation?.schema).toBe(schema);
			expect(adapter.delegation?.tables).toEqual(t);
		});
	});
});

describe("delegated authority PostgreSQL configuration and migrations (unit)", () => {
	const noopExecutor: ParameterizedSqlExecutor = {
		query: async () => ({ rows: [], rowCount: 0 }),
		transaction: async (_options, operation) =>
			operation(asSerializablePostgresTransaction(noopExecutor)),
	};
	const baseDescriptor: PostgresResourceDescriptor = {
		resourceType: "document",
		table: "app.documents",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		resourceFromRow: (row) => trustedResource({ type: "document", id: String(row.id) }, [], {}),
	};

	test("I-6: createPostgresDelegationMigrations requires an explicit schema, includes schema in step name, and qualifies all relations and pg_catalog refs", () => {
		expect(() => createPostgresDelegationMigrations({ tablePrefix: "dg", schema: "" })).toThrow();
		expect(() =>
			createPostgresDelegationMigrations({ tablePrefix: "dg", schema: "a.b" }),
		).toThrow();
		const steps = createPostgresDelegationMigrations({ tablePrefix: "dg", schema: "app" });
		// PostgreSQL 13 and 14 have no such column, so a direct read fails there.
		expect(steps[0]?.sql).not.toContain("i.indnullsnotdistinct");
		expect(steps).toHaveLength(1);
		expect(steps[0]?.name).toBe("delegated-authority:app:dg:v1");
		const sql = steps[0]?.sql ?? "";
		expect(sql).toContain('"app"."dg_delegation_grant_v1"');
		expect(sql).toContain('"app"."dg_delegated_outcome_v1"');
		expect(sql).toContain('"app"."dg_delegation_audit_v1"');
		// Every PostgreSQL system catalog table reference must be qualified with `pg_catalog.`.
		expect(sql).toContain("pg_catalog.pg_namespace");
		expect(sql).toContain("pg_catalog.pg_class");
		expect(sql).toContain("pg_catalog.pg_inherits");
		expect(sql).toContain("pg_catalog.pg_trigger");
		expect(sql).toContain("pg_catalog.pg_rewrite");
		expect(sql).toContain("pg_catalog.pg_constraint");
		expect(sql).toContain("pg_catalog.pg_attribute");
		expect(sql).toContain("pg_catalog.pg_index");
		expect(sql).toContain("pg_catalog.pg_am");
		expect(sql).toContain("pg_catalog.pg_opclass");
		expect(sql).not.toMatch(/(?:FROM|JOIN)\s+pg_(?!catalog\.)/i);
	});

	test("Finding 5: createPostgresDelegationStore qualifies all system catalog references with pg_catalog.", async () => {
		const queries: string[] = [];
		const recordingExecutor: ParameterizedSqlExecutor = {
			query: async <TRow extends SqlRow = SqlRow>(sql: string) => {
				queries.push(sql);
				if (sql.includes("transaction_isolation")) {
					return {
						rows: [{ transaction_isolation: "serializable" }] as unknown as readonly TRow[],
						rowCount: 1,
					};
				}
				if (sql.includes("AS admitted")) {
					return {
						rows: [
							{ name: "dg_delegation_grant_v1", admitted: true },
							{ name: "dg_delegated_outcome_v1", admitted: true },
							{ name: "dg_delegation_audit_v1", admitted: true },
							{ name: "dg_delegation_write_idempotency_v1", admitted: true },
						] as unknown as readonly TRow[],
						rowCount: 4,
					};
				}
				if (sql.includes("AS now_ms")) {
					return {
						rows: [{ now_ms: String(Date.now()) }] as unknown as readonly TRow[],
						rowCount: 1,
					};
				}
				return { rows: [], rowCount: 0 };
			},
			transaction: async (_options, operation) =>
				operation(asSerializablePostgresTransaction(recordingExecutor)),
		};
		const store = createPostgresDelegationStore({ tablePrefix: "dg", schema: "app" });
		await withSerializableRetry(recordingExecutor, async (tx) => {
			const session = await store.grantSession(tx);
			await session.sealInstant();
		});
		const admissionQuery = queries.find((sql) => sql.includes("AS admitted")) ?? "";
		expect(admissionQuery).toContain("pg_catalog.pg_namespace");
		expect(admissionQuery).toContain("pg_catalog.pg_class");
		expect(admissionQuery).toContain("pg_catalog.pg_trigger");
		expect(admissionQuery).toContain("pg_catalog.pg_rewrite");
		expect(admissionQuery).toContain("pg_catalog.pg_inherits");
		expect(admissionQuery).toContain("pg_catalog.pg_my_temp_schema()");
		expect(admissionQuery).not.toMatch(/(?:FROM|JOIN)\s+pg_(?!catalog\.)/i);
		const clockQuery = queries.find((sql) => sql.includes("AS now_ms")) ?? "";
		expect(clockQuery).toContain("pg_catalog.clock_timestamp()");
	});

	test("Finding 5: applyPostgresMigrations deduplicates delegation steps by (schema, tablePrefix)", async () => {
		const docDescriptor: PostgresResourceDescriptor = {
			...baseDescriptor,
			resourceType: "document",
			table: "app.documents",
			sharingTablePrefix: "doc",
			delegation: { tablePrefix: "app_dg" },
		};
		const folderDescriptor: PostgresResourceDescriptor = {
			...baseDescriptor,
			resourceType: "folder",
			table: "app.folders",
			sharingTablePrefix: "folder",
			delegation: { tablePrefix: "app_dg" },
		};
		const otherSchemaDescriptor: PostgresResourceDescriptor = {
			...baseDescriptor,
			resourceType: "note",
			table: "other.notes",
			sharingTablePrefix: "note",
			delegation: { tablePrefix: "app_dg" },
		};
		const executed: string[] = [];
		const recording: ParameterizedSqlExecutor = {
			query: async (sql: string) => {
				executed.push(sql);
				return { rows: [], rowCount: 0 };
			},
			transaction: async (_options, operation) =>
				operation(asSerializablePostgresTransaction(recording)),
		};
		const combinedSteps = [
			...createResourceSharingMigrations(docDescriptor),
			...createResourceSharingMigrations(folderDescriptor),
			...createResourceSharingMigrations(otherSchemaDescriptor),
		];
		await applyPostgresMigrations(recording, combinedSteps);
		const appDelegRuns = executed.filter((sql) =>
			sql.includes('"app"."app_dg_delegation_grant_v1"'),
		);
		const otherDelegRuns = executed.filter((sql) =>
			sql.includes('"other"."app_dg_delegation_grant_v1"'),
		);
		// docDescriptor and folderDescriptor share (app, app_dg) -> executed ONCE, not twice.
		expect(appDelegRuns).toHaveLength(1);
		// otherSchemaDescriptor has a different schema (other, app_dg) -> executed separately.
		expect(otherDelegRuns).toHaveLength(1);

		// Conflicting SQL under the same delegated-authority step name fails closed.
		await expect(
			applyPostgresMigrations(recording, [
				{ name: "delegated-authority:app:app_dg:v1", sql: "SELECT 1" },
				{ name: "delegated-authority:app:app_dg:v1", sql: "SELECT 2" },
			]),
		).rejects.toThrow(TypeError);
	});

	test("I-1 and I-6: descriptor.delegation is opt-in and binds explicit schema on migrations and adapter", () => {
		expect(
			createResourceSharingMigrations(baseDescriptor).some((s) =>
				s.name.startsWith("delegated-authority:"),
			),
		).toBe(false);
		const plain = createPostgresSharingAdapter({
			executor: noopExecutor,
			resource: baseDescriptor,
			lockEligibleSubjects: async () => true,
		});
		expect(plain.delegation).toBeUndefined();

		const withDelegation: PostgresResourceDescriptor = {
			...baseDescriptor,
			delegation: { tablePrefix: "app_dg" },
		};
		const ownerSteps = createResourceSharingMigrations(withDelegation);
		const delegStep = ownerSteps.find((s) => s.name === "delegated-authority:app:app_dg:v1");
		expect(delegStep?.sql).toContain('"app"."app_dg_delegation_grant_v1"');

		const adapter = createPostgresSharingAdapter({
			executor: noopExecutor,
			resource: withDelegation,
			lockEligibleSubjects: async () => true,
		});
		expect(adapter.delegation?.schema).toBe("app");
		expect(adapter.delegation?.tables.grant).toBe("app_dg_delegation_grant_v1");

		// Explicit delegation.schema overrides the table schema.
		const overrideSchema: PostgresResourceDescriptor = {
			...baseDescriptor,
			delegation: { tablePrefix: "app_dg", schema: "deleg_schema" },
		};
		expect(
			createResourceSharingMigrations(overrideSchema).find(
				(s) => s.name === "delegated-authority:deleg_schema:app_dg:v1",
			)?.sql,
		).toContain('"deleg_schema"."app_dg_delegation_grant_v1"');
		expect(
			createPostgresSharingAdapter({
				executor: noopExecutor,
				resource: overrideSchema,
				lockEligibleSubjects: async () => true,
			}).delegation?.schema,
		).toBe("deleg_schema");

		// Unqualified table without hierarchyControl.schema or delegation.schema fails closed.
		const unqualified: PostgresResourceDescriptor = {
			...baseDescriptor,
			table: "documents",
			delegation: { tablePrefix: "app_dg" },
		};
		expect(() => createResourceSharingMigrations(unqualified)).toThrow(/explicit.*schema/);
		expect(() =>
			createPostgresSharingAdapter({
				executor: noopExecutor,
				resource: unqualified,
				lockEligibleSubjects: async () => true,
			}),
		).toThrow(/explicit.*schema/);
	});
});
