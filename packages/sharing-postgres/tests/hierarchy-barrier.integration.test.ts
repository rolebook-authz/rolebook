/**
 * R6 §1–§2 on real PostgreSQL: the permanent writer barrier B, the A-absent flat probe, first
 * ensureB/enrollment races, shared flat concurrency, obsolete-snapshot refusal and no flat fallback.
 */
import { expect, test } from "bun:test";
import {
	assertFlatTenants,
	enrollHierarchyTenant,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	createHierarchyControlMigrations,
	createHierarchyControlRollbackMigrations,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
import { withSerializableRetry } from "../src/index.js";
import {
	backendPid,
	createHierarchyFixture,
	deferred,
	enrollment,
	executorFor,
	fixtureTables,
	graph,
	sqlState,
	waitForLockWait,
} from "./hierarchy-pg-harness.js";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const tables = fixtureTables;
const noBackoff = { attempts: 5, backoffMs: () => 0 } as const;

postgresTest(
	"migrations are idempotent; B and A rows are permanent; rollback refuses when enrolled",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			for (const migration of createHierarchyControlMigrations(fixture.profile))
				await sql.unsafe(migration.sql);
			const executor = executorFor(sql);
			await withSerializableRetry(executor, (tx) =>
				assertFlatTenants(postgresHierarchySession(tx, tables), ["t1"]),
			);
			// Bun.SQL queries are lazy thenables: run them through an async function so they execute.
			const run = async (query: string) => {
				await sql.unsafe(query);
			};
			await expect(run(`DELETE FROM ${tables.barrier}`)).rejects.toThrow("permanent");
			await expect(run(`TRUNCATE ${tables.barrier} CASCADE`)).rejects.toThrow("permanent");
			await withSerializableRetry(executor, (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("t1"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			await expect(run(`DELETE FROM ${tables.admission}`)).rejects.toThrow("permanent");
			for (const migration of createHierarchyControlRollbackMigrations(fixture.profile))
				await expect(run(migration.sql)).rejects.toThrow("enrolled");
			const barrier = await sql.unsafe(
				`SELECT revision::text AS revision, enrollment_lifecycle::text AS lifecycle FROM ${tables.barrier}`,
			);
			expect([...barrier]).toEqual([{ revision: "1", lifecycle: "1" }]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"first ensureB versus first ensureB: one barrier row, both writers commit",
	async () => {
		const fixture = await createHierarchyFixture(2);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			const holding = deferred();
			const release = deferred();
			let attemptsB = 0;
			const first = withSerializableRetry(
				executorFor(a),
				async (tx) => {
					await assertFlatTenants(postgresHierarchySession(tx, tables), ["fresh"]);
					holding.resolve();
					await release.promise;
				},
				noBackoff,
			);
			await holding.promise;
			const pidB = await backendPid(b);
			const second = withSerializableRetry(
				executorFor(b),
				async (tx) => {
					attemptsB += 1;
					await assertFlatTenants(postgresHierarchySession(tx, tables), ["fresh"]);
				},
				noBackoff,
			);
			// The second creator waits on the first's uncommitted unique key; it never skips the barrier.
			await waitForLockWait(fixture.observer, pidB);
			release.resolve();
			await first;
			await second;
			expect(attemptsB).toBeGreaterThanOrEqual(1);
			expect(attemptsB).toBeLessThanOrEqual(2);
			const rows = await a.unsafe(
				`SELECT tenant_id, revision::text AS revision FROM ${tables.barrier}`,
			);
			expect([...rows]).toEqual([{ tenant_id: "fresh", revision: "0" }]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"first ensureB versus first enrollment: enrollment waits, then the writer is refused",
	async () => {
		const fixture = await createHierarchyFixture(2);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			const holding = deferred();
			const release = deferred();
			// Writer creates the barrier row (first ensureB) and pauses after the A-absent probe.
			const writer = withSerializableRetry(
				executorFor(a),
				async (tx) => {
					await assertFlatTenants(postgresHierarchySession(tx, tables), ["t-race"]);
					await tx.query("CREATE TABLE IF NOT EXISTS flat_effect (n int)");
					await tx.query("INSERT INTO flat_effect VALUES (1)");
					holding.resolve();
					await release.promise;
				},
				noBackoff,
			);
			await holding.promise;
			const pidB = await backendPid(b);
			let enrollAttempts = 0;
			const enrolled = withSerializableRetry(
				executorFor(b),
				async (tx) => {
					enrollAttempts += 1;
					return enrollHierarchyTenant(
						postgresHierarchySession(tx, tables),
						graph,
						enrollment("t-race"),
						testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
					);
				},
				noBackoff,
			);
			// Enrollment cannot commit `building` while the flat writer is in flight.
			await waitForLockWait(fixture.observer, pidB);
			release.resolve();
			await writer;
			await expect(enrolled).resolves.toEqual({ status: "enrolled", lifecycleGeneration: "1" });
			expect(enrollAttempts).toBeLessThanOrEqual(2);
			expect([...(await a.unsafe("SELECT n FROM flat_effect"))]).toEqual([{ n: 1 }]);
			// After enrollment there is no flat fallback for any writer.
			const refused = withSerializableRetry(executorFor(a), (tx) =>
				assertFlatTenants(postgresHierarchySession(tx, tables), ["t-race"]),
			);
			await expect(refused).rejects.toBeInstanceOf(HierarchyUnavailableError);
			await expect(refused).rejects.toMatchObject({ reason: "enrolled" });
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"an obsolete snapshot cannot pass the barrier after enrollment commits",
	async () => {
		const fixture = await createHierarchyFixture(2);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			// Precreate the barrier row (known tenant at migration time).
			await withSerializableRetry(executorFor(a), (tx) =>
				assertFlatTenants(postgresHierarchySession(tx, tables), ["t-old"]),
			);
			const enrolling = deferred();
			const commitEnrollment = deferred();
			const enrolled = withSerializableRetry(
				executorFor(b),
				async (tx) => {
					const result = await enrollHierarchyTenant(
						postgresHierarchySession(tx, tables),
						graph,
						enrollment("t-old"),
						testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
					);
					enrolling.resolve();
					await commitEnrollment.promise;
					return result;
				},
				noBackoff,
			);
			await enrolling.promise;
			const pidA = await backendPid(a);
			const attempts: string[] = [];
			const writerOutcome = withSerializableRetry(
				executorFor(a),
				async (tx) => {
					try {
						await assertFlatTenants(postgresHierarchySession(tx, tables), ["t-old"]);
						attempts.push("passed");
					} catch (error) {
						attempts.push(sqlState(error) ?? (error as Error).name);
						throw error;
					}
				},
				noBackoff,
			).then(
				() => ({ status: "resolved" as const }),
				(error: unknown) => ({ status: "rejected" as const, error }),
			);
			// The writer's snapshot predates the enrollment commit; it waits on B.
			await waitForLockWait(fixture.observer, pidA);
			commitEnrollment.resolve();
			await enrolled;
			const outcome = await writerOutcome;
			expect(outcome.status).toBe("rejected");
			if (outcome.status === "rejected") {
				expect(outcome.error).toBeInstanceOf(HierarchyUnavailableError);
				expect(outcome.error).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "enrolled",
				});
			}
			// First attempt hit a serialization failure on B, never "passed"; the retry saw A.
			expect(attempts).toEqual(["40001", "HierarchyUnavailableError"]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"ordinary flat writers share B and do not serialize each other",
	async () => {
		const fixture = await createHierarchyFixture(3);
		try {
			const [a, b, c] = fixture.connections;
			if (!a || !b || !c) throw new Error("connections");
			await withSerializableRetry(executorFor(a), (tx) =>
				assertFlatTenants(postgresHierarchySession(tx, tables), ["t-shared"]),
			);
			const bothHolding = [deferred(), deferred()];
			const release = deferred();
			const writers = [a, b].map((connection, index) =>
				withSerializableRetry(
					executorFor(connection),
					async (tx) => {
						await assertFlatTenants(postgresHierarchySession(tx, tables), ["t-shared"]);
						bothHolding[index]?.resolve();
						await release.promise;
					},
					{ attempts: 1 },
				),
			);
			// Both hold B shared at the same time: neither waited for the other.
			await Promise.all(bothHolding.map((holding) => holding.promise));
			// An enrollment arriving now waits for both.
			const pidC = await backendPid(c);
			const enrolled = withSerializableRetry(
				executorFor(c),
				(tx) =>
					enrollHierarchyTenant(
						postgresHierarchySession(tx, tables),
						graph,
						enrollment("t-shared"),
						testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
					),
				noBackoff,
			);
			await waitForLockWait(fixture.observer, pidC);
			release.resolve();
			await Promise.all(writers);
			await expect(enrolled).resolves.toMatchObject({ status: "enrolled" });
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"cross-tenant probes lock both barriers in canonical order and refuse an enrolled side",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [a] = fixture.connections;
			if (!a) throw new Error("connection");
			const executor = executorFor(a);
			await withSerializableRetry(executor, (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("t-b"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			await expect(
				withSerializableRetry(executor, (tx) =>
					assertFlatTenants(postgresHierarchySession(tx, tables), ["t-c", "t-b"]),
				),
			).rejects.toMatchObject({ reason: "enrolled" });
			await withSerializableRetry(executor, (tx) =>
				assertFlatTenants(postgresHierarchySession(tx, tables), ["t-c", "t-a"]),
			);
			const rows = await a.unsafe(`SELECT tenant_id FROM ${tables.barrier} ORDER BY tenant_id`);
			expect(rows.map((row) => row.tenant_id)).toEqual(["t-a", "t-b", "t-c"]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"READ COMMITTED is refused before the barrier",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [a] = fixture.connections;
			if (!a) throw new Error("connection");
			const readCommitted = {
				...executorFor(a),
				async transaction<T>(_options: unknown, operation: (tx: never) => Promise<T>) {
					return a.begin(async (tx) => operation(executorFor(tx) as never));
				},
			};
			await expect(
				withSerializableRetry(readCommitted as never, (tx) =>
					assertFlatTenants(postgresHierarchySession(tx, tables), ["t-iso"]),
				),
			).rejects.toMatchObject({ reason: "unsupported_isolation" });
			expect([...(await a.unsafe(`SELECT tenant_id FROM ${tables.barrier}`))]).toEqual([]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);
