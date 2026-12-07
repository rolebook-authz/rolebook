/**
 * N71-A3 / R6 structure evidence on real PostgreSQL for the internal hierarchy store: competing
 * cycle-forming moves, depth exactly 16 and 17 across mixed types, heights after moves across a
 * shared ancestor (checked against an independent recursive-CTE oracle), a leaf create racing an
 * ancestor move, a refused non-leaf delete, corruption confirmation in a separate transaction,
 * lifecycle states and epoch mismatch. Authorization of these commands (R6 §3/§4) is not part of
 * this increment; the store is internal and dormant.
 */
import { expect, test } from "bun:test";
import {
	applyHierarchyStructure,
	enrollHierarchyTenant,
	type HierarchyRef,
	type HierarchyStructureCommand,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresHierarchyStore, postgresHierarchySession } from "../src/hierarchy-store.js";
import { withSerializableRetry } from "../src/index.js";
import { createPgExecutor, type PgPoolSource } from "../src/pg-executor.js";
import {
	activateBaselinePolicy,
	backendPid,
	type BunSql,
	createHierarchyFixture,
	deferred,
	enrollment,
	executorFor,
	fixtureTables,
	graph,
	waitForLockWait,
} from "./hierarchy-pg-harness.js";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const tables = fixtureTables;
const building = { authorityEpoch: "epoch-1", states: ["building"] } as const;
const folder = (id: string): HierarchyRef => ({ type: "folder", id });
const doc = (id: string): HierarchyRef => ({ type: "document", id });
const retry = { attempts: 10, backoffMs: () => 1 } as const;

function storeFor(sql: BunSql) {
	return createPostgresHierarchyStore({
		executor: executorFor(sql),
		profile: fixtureTables.profile,
		policyStore: { schema: fixtureTables.profile.schema, tablePrefix: "rolebook" },
		serializableRetry: retry,
	});
}

async function enrolled(sql: BunSql, tenantId: string) {
	const store = storeFor(sql);
	// C0-3 (store-proof classification): the compatible baseline is ACTIVE before enrollment
	// and every later structure call; enrollment binds the persisted pointer's generation.
	const baseline = await activateBaselinePolicy(executorFor(sql), {
		schema: fixtureTables.profile.schema,
		tablePrefix: "rolebook",
	});
	expect(baseline.generation).toBe("1");
	await store.enroll(graph, { ...enrollment(tenantId), policyGeneration: baseline.generation });
	return store;
}

/** Independent oracle: exact heights and depths from the stored parent pointers alone. */
async function oracle(sql: BunSql, tenantId: string) {
	const rows = await sql.unsafe(
		`WITH RECURSIVE walk (tenant_id, start_type, start_id, ancestor_type, ancestor_id, distance) AS (
  SELECT tenant_id, resource_type, resource_id, resource_type, resource_id, 0 FROM ${tables.link} WHERE tenant_id = $1
  UNION ALL
  SELECT w.tenant_id, w.start_type, w.start_id, l.parent_type, l.parent_id, w.distance + 1
  FROM walk w JOIN ${tables.link} l
    ON l.tenant_id = w.tenant_id AND l.resource_type = w.ancestor_type AND l.resource_id = w.ancestor_id
  WHERE l.parent_type IS NOT NULL AND w.distance < 40
)
SELECT l.resource_type, l.resource_id, l.subtree_height AS stored,
  (SELECT COALESCE(max(w.distance), 0) FROM walk w WHERE w.ancestor_type = l.resource_type AND w.ancestor_id = l.resource_id) AS exact_height,
  (SELECT max(w.distance) FROM walk w WHERE w.start_type = l.resource_type AND w.start_id = l.resource_id) AS depth
FROM ${tables.link} l WHERE l.tenant_id = $1 ORDER BY 1, 2`,
		[tenantId],
	);
	return rows as unknown as readonly {
		resource_type: string;
		resource_id: string;
		stored: number;
		exact_height: number;
		depth: number;
	}[];
}

async function expectExactHeights(sql: BunSql, tenantId: string) {
	const rows = await oracle(sql, tenantId);
	for (const row of rows) {
		expect({ ref: `${row.resource_type}:${row.resource_id}`, height: row.stored }).toEqual({
			ref: `${row.resource_type}:${row.resource_id}`,
			height: row.exact_height,
		});
		expect(row.depth).toBeLessThanOrEqual(16);
	}
	return rows;
}

postgresTest(
	"closure F1: an enrolled tenant with NO active policy is policy_incompatible at the store helper before any walk; a compatible active policy applies",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			// Enrolled at generation 0, deliberately WITHOUT the baseline: no active policy version.
			const store = storeFor(sql);
			await store.enroll(graph, enrollment("t"));
			const control = async () => ({
				b: [...(await sql.unsafe(`SELECT * FROM ${tables.barrier} ORDER BY tenant_id`))],
				a: [...(await sql.unsafe(`SELECT * FROM ${tables.admission} ORDER BY tenant_id`))],
				h: [...(await sql.unsafe(`SELECT * FROM ${tables.hierarchyTenant} ORDER BY tenant_id`))],
				links: [
					...(await sql.unsafe(`SELECT * FROM ${tables.link} ORDER BY resource_type, resource_id`)),
				],
			});
			const before = await control();
			expect(before.a).toEqual([expect.objectContaining({ tenant_id: "t", state: "building" })]);
			const root = { kind: "create" as const, target: folder("r"), parent: null };
			for (const attempt of [
				() => store.structure(graph, "t", building, root),
				() => store.confirmQuarantine(graph, "t", "epoch-1", folder("r")),
			]) {
				const refused = await attempt().then(
					() => new Error("expected a refusal"),
					(error: unknown) => error,
				);
				expect(refused).toBeInstanceOf(HierarchyUnavailableError);
				expect(refused).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "policy_incompatible",
				});
				// No H advance, no link, no admission/lifecycle or barrier write, no quarantine.
				expect(await control()).toEqual(before);
			}
			// Control (the helper is not globally disabled): once a compatible policy is active, a
			// tenant enrolled under its generation applies through the same helper.
			const baseline = await activateBaselinePolicy(executorFor(sql), {
				schema: fixtureTables.profile.schema,
				tablePrefix: "rolebook",
			});
			await store.enroll(graph, { ...enrollment("u"), policyGeneration: baseline.generation });
			expect(await store.structure(graph, "u", building, root)).toMatchObject({
				status: "applied",
			});
			expect([
				...(await sql.unsafe(`SELECT resource_id FROM ${tables.link} WHERE tenant_id = 'u'`)),
			]).toEqual([{ resource_id: "r" }]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"depth exactly 16 is accepted and 17 refused across folder and document types",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			const store = await enrolled(sql, "t");
			const run = (command: HierarchyStructureCommand) =>
				store.structure(graph, "t", building, command);
			expect(await run({ kind: "create", target: folder("f0"), parent: null })).toMatchObject({
				status: "applied",
			});
			for (let i = 1; i <= 15; i += 1)
				expect(
					await run({ kind: "create", target: folder(`f${i}`), parent: folder(`f${i - 1}`) }),
				).toMatchObject({ status: "applied" });
			// f15 has 15 ancestors; a document or folder below it has 16 (Core accepts it).
			expect(
				await run({ kind: "create", target: doc("d16"), parent: folder("f15") }),
			).toMatchObject({
				status: "applied",
			});
			expect(
				await run({ kind: "create", target: folder("f16"), parent: folder("f15") }),
			).toMatchObject({
				status: "applied",
			});
			// Below f16 would be a seventeenth ancestor.
			expect(await run({ kind: "create", target: doc("d17"), parent: folder("f16") })).toEqual({
				status: "refused",
				refusal: "ancestry_cap",
			});
			expect(await run({ kind: "create", target: doc("bad"), parent: doc("d16") })).toEqual({
				status: "refused",
				refusal: "hierarchy_edge_refused",
			});
			expect(await run({ kind: "create", target: doc("root-doc"), parent: null })).toEqual({
				status: "refused",
				refusal: "hierarchy_edge_refused",
			});
			expect(await run({ kind: "delete", target: folder("f15") })).toEqual({
				status: "refused",
				refusal: "hierarchy_not_leaf",
			});
			// A move whose subtree would exceed 16: f1's subtree has height 15 under a depth-1 parent.
			await run({ kind: "create", target: folder("g0"), parent: null });
			await run({ kind: "create", target: folder("g1"), parent: folder("g0") });
			expect(await run({ kind: "move", target: folder("f1"), parent: folder("g1") })).toEqual({
				status: "refused",
				refusal: "ancestry_cap",
			});
			const rows = await expectExactHeights(sql, "t");
			expect(rows.find((row) => row.resource_id === "f0")?.stored).toBe(16);
			expect(rows.find((row) => row.resource_id === "d16")?.depth).toBe(16);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"heights stay exact after moves across a shared ancestor, upward and downward",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			const store = await enrolled(sql, "t");
			const run = (command: HierarchyStructureCommand) =>
				store.structure(graph, "t", building, command);
			const tree: [string, string | null][] = [
				["r", null],
				["a", "r"],
				["b", "a"],
				["c", "b"],
				["x", "r"],
				["y", "x"],
				["s", null],
			];
			for (const [id, parent] of tree)
				await run({
					kind: "create",
					target: folder(id),
					parent: parent === null ? null : folder(parent),
				});
			await run({ kind: "create", target: doc("d"), parent: folder("c") });
			await expectExactHeights(sql, "t");
			const moves: [string, string | null][] = [
				["b", "y"], // downward: deeper under the shared root r
				["b", "r"], // upward
				["x", "c"], // under a former sibling's descendant
				["a", "s"], // into another tree
				["a", null], // to the root
				["y", "a"],
			];
			for (const [id, parent] of moves) {
				expect(
					await run({
						kind: "move",
						target: folder(id),
						parent: parent === null ? null : folder(parent),
					}),
				).toMatchObject({ status: "applied" });
				await expectExactHeights(sql, "t");
			}
			expect(await run({ kind: "move", target: folder("a"), parent: folder("y") })).toEqual({
				status: "refused",
				refusal: "hierarchy_cycle",
			});
			expect(await run({ kind: "move", target: folder("r"), parent: folder("r") })).toEqual({
				status: "refused",
				refusal: "hierarchy_cycle",
			});
			expect(await run({ kind: "delete", target: doc("d") })).toMatchObject({ status: "applied" });
			await expectExactHeights(sql, "t");
			// Link revisions never repeat: every applied command took a fresh tenant revision.
			const revisions = await sql.unsafe(
				`SELECT link_revision::text AS revision FROM ${tables.link} WHERE tenant_id = 't'`,
			);
			expect(new Set(revisions.map((row) => row.revision)).size).toBe(revisions.length);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"competing cycle-forming moves: exactly one commits, the relation stays acyclic",
	async () => {
		const fixture = await createHierarchyFixture(2);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			const storeA = await enrolled(a, "t");
			const storeB = storeFor(b);
			for (let round = 0; round < 12; round += 1) {
				const x = `x${round}`;
				const y = `y${round}`;
				// X and Y sit under different parents, so the two moves lock disjoint parent rows (7.1).
				await storeA.structure(graph, "t", building, {
					kind: "create",
					target: folder(`px${round}`),
					parent: null,
				});
				await storeA.structure(graph, "t", building, {
					kind: "create",
					target: folder(`py${round}`),
					parent: null,
				});
				await storeA.structure(graph, "t", building, {
					kind: "create",
					target: folder(x),
					parent: folder(`px${round}`),
				});
				await storeA.structure(graph, "t", building, {
					kind: "create",
					target: folder(y),
					parent: folder(`py${round}`),
				});
				const results = await Promise.all([
					storeA.structure(graph, "t", building, {
						kind: "move",
						target: folder(x),
						parent: folder(y),
					}),
					storeB.structure(graph, "t", building, {
						kind: "move",
						target: folder(y),
						parent: folder(x),
					}),
				]);
				expect(results.filter((result) => result.status === "applied")).toHaveLength(1);
				expect(results.filter((result) => result.status === "refused")).toEqual([
					{ status: "refused", refusal: "hierarchy_cycle" },
				]);
			}
			await expectExactHeights(a, "t");
		} finally {
			await fixture.close();
		}
	},
	120_000,
);

postgresTest(
	"a leaf create racing an ancestor move: whichever commits second is refused",
	async () => {
		const fixture = await createHierarchyFixture(3);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			const store = await enrolled(a, "t");
			const run = (command: HierarchyStructureCommand) =>
				store.structure(graph, "t", building, command);
			await run({ kind: "create", target: folder("p0"), parent: null });
			for (let i = 1; i <= 15; i += 1)
				await run({ kind: "create", target: folder(`p${i}`), parent: folder(`p${i - 1}`) });
			await run({ kind: "create", target: folder("m"), parent: null });
			// p15 is at depth 15. Moving m (height 0) under it is fine; a child of m makes it 17.
			const holding = deferred();
			const release = deferred();
			const pidB = await backendPid(b);
			const create = withSerializableRetry(
				executorFor(a),
				async (tx) => {
					const result = await applyHierarchyStructure(
						postgresHierarchySession(tx, tables),
						graph,
						"t",
						building,
						{ kind: "create", target: doc("leaf"), parent: folder("m") },
					);
					holding.resolve();
					await release.promise;
					return result;
				},
				retry,
			);
			await holding.promise;
			const move = storeFor(b).structure(graph, "t", building, {
				kind: "move",
				target: folder("m"),
				parent: folder("p15"),
			});
			await waitForLockWait(fixture.observer, pidB);
			release.resolve();
			expect(await create).toMatchObject({ status: "applied" });
			expect(await move).toEqual({ status: "refused", refusal: "ancestry_cap" });
			await expectExactHeights(a, "t");
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"corruption is confirmed in a separate transaction and quarantines the whole tenant",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			const store = await enrolled(sql, "t");
			await enrolled(sql, "other");
			const run = (command: HierarchyStructureCommand, tenant = "t") =>
				store.structure(graph, tenant, building, command);
			await run({ kind: "create", target: folder("r"), parent: null });
			await run({ kind: "create", target: folder("a"), parent: folder("r") });
			await run({ kind: "create", target: folder("r"), parent: null }, "other");
			// A C1 bypass write: a stored two-cycle (the self-referencing key cannot stop it).
			await sql.unsafe(
				`UPDATE ${tables.link} SET parent_type = 'folder', parent_id = 'a', subtree_height = 5 WHERE tenant_id = 't' AND resource_id = 'r'`,
			);
			// Stale evidence is never quarantined: the detecting transaction rolled back, and a path
			// repaired before confirmation is left alone.
			const detected = await withSerializableRetry(executorFor(sql), (tx) =>
				applyHierarchyStructure(postgresHierarchySession(tx, tables), graph, "t", building, {
					kind: "create",
					target: folder("n"),
					parent: folder("a"),
				}),
			);
			expect(detected).toMatchObject({ status: "corrupt", reason: "repeated_reference" });
			await sql.unsafe(
				`UPDATE ${tables.link} SET parent_type = NULL, parent_id = NULL, subtree_height = 1 WHERE tenant_id = 't' AND resource_id = 'r'`,
			);
			if (detected.status === "corrupt")
				expect(await store.confirmQuarantine(graph, "t", "epoch-1", detected.start)).toEqual({
					status: "not_corrupt",
				});
			await sql.unsafe(
				`UPDATE ${tables.link} SET parent_type = 'folder', parent_id = 'a', subtree_height = 5 WHERE tenant_id = 't' AND resource_id = 'r'`,
			);
			await expect(
				run({ kind: "create", target: folder("n"), parent: folder("a") }),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			const admission = await sql.unsafe(
				`SELECT state, resumes_state, quarantine_reason, lifecycle_generation::text AS lifecycle FROM ${tables.admission} WHERE tenant_id = 't'`,
			);
			// Enrollment wrote B revision 1; the not-corrupt confirmation still took B X (2); the real
			// confirmation is 3. Barrier revisions, hence lifecycle generations, never repeat.
			expect([...admission]).toEqual([
				{
					state: "quarantined",
					resumes_state: "building",
					quarantine_reason: "repeated_reference",
					lifecycle: "3",
				},
			]);
			// No row of the refused command exists; every later command of the tenant is unavailable.
			expect(
				(await sql.unsafe(`SELECT 1 FROM ${tables.link} WHERE resource_id = 'n'`)).length,
			).toBe(0);
			await expect(
				run({ kind: "create", target: folder("z"), parent: null }),
			).rejects.toMatchObject({
				reason: "quarantined",
			});
			// Another tenant is unaffected; a mismatched epoch is refused before any read.
			expect(
				await run({ kind: "create", target: folder("z"), parent: null }, "other"),
			).toMatchObject({
				status: "applied",
			});
			await expect(
				store.structure(
					graph,
					"other",
					{ ...building, authorityEpoch: "epoch-2" },
					{
						kind: "create",
						target: folder("q"),
						parent: null,
					},
				),
			).rejects.toMatchObject({ reason: "epoch_mismatch" });
			// A lifecycle generation captured before quarantine can no longer commit anything.
			await expect(
				withSerializableRetry(executorFor(sql), (tx) =>
					applyHierarchyStructure(
						postgresHierarchySession(tx, tables),
						graph,
						"t",
						{ ...building, states: ["building", "quarantined"], lifecycleGeneration: "1" },
						{ kind: "create", target: folder("late"), parent: null },
					),
				),
			).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a confirmation transaction that cannot open is swallowed: the command answers corrupt, nothing is quarantined, the tenant stays usable, and a later confirmation quarantines",
	async () => {
		const fixture = await createHierarchyFixture(1);
		// A real checked production executor (`createPgExecutor`) over its own pool, with the harness
		// pool options. Its narrow pool seam counts transaction opens (BEGIN) and, once armed, rejects
		// only the first open AFTER a transaction ended in ROLLBACK (the detecting transaction), with a
		// non-serialization error: the separate R6 §7 confirmation fails before it can begin. Nothing
		// inside any transaction is changed.
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 1,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${fixture.schema},pg_catalog`,
		});
		const sentinel = new Error("TEST: the confirmation transaction cannot open");
		const gate = { armed: false, detected: false, opens: 0, events: [] as string[] };
		const gatedPool: PgPoolSource = {
			async connect() {
				const client = await pool.connect();
				let begun = false;
				return {
					async query(text: string, values?: unknown[]) {
						if (text.startsWith("BEGIN")) {
							gate.opens++;
							if (gate.armed && gate.detected) {
								gate.armed = false;
								gate.events.push("open-rejected");
								throw sentinel;
							}
							begun = true;
							gate.events.push("open");
						}
						const value = await client.query(text, values);
						if (begun && text === "ROLLBACK" && gate.armed && !gate.detected) {
							gate.detected = true;
							gate.events.push("rolled-back");
						}
						if (begun && text === "COMMIT") gate.events.push("committed");
						return value;
					},
					release: (error?: Error | boolean) => client.release(error),
					on: (event: "error", listener: (error: Error) => void) => client.on(event, listener),
					removeListener: (event: "error", listener: (error: Error) => void) =>
						client.removeListener(event, listener),
				};
			},
		};
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			const store = await enrolled(sql, "t");
			const gated = createPostgresHierarchyStore({
				executor: createPgExecutor(gatedPool),
				profile: fixtureTables.profile,
				policyStore: { schema: fixtureTables.profile.schema, tablePrefix: "rolebook" },
				serializableRetry: retry,
			});
			await store.structure(graph, "t", building, {
				kind: "create",
				target: folder("r"),
				parent: null,
			});
			await store.structure(graph, "t", building, {
				kind: "create",
				target: folder("a"),
				parent: folder("r"),
			});
			// The same C1 bypass write as above: a stored two-cycle r <-> a.
			await sql.unsafe(
				`UPDATE ${tables.link} SET parent_type = 'folder', parent_id = 'a', subtree_height = 5 WHERE tenant_id = 't' AND resource_id = 'r'`,
			);
			const state = async () => ({
				admission: [
					...(await sql.unsafe(
						`SELECT state, resumes_state, quarantine_type, quarantine_id, quarantine_reason, lifecycle_generation::text AS lifecycle FROM ${tables.admission} WHERE tenant_id = 't'`,
					)),
				],
				barrier: [
					...(await sql.unsafe(
						`SELECT revision::text AS revision FROM ${tables.barrier} WHERE tenant_id = 't'`,
					)),
				],
				links: [
					...(await sql.unsafe(
						`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text AS link_revision FROM ${tables.link} WHERE tenant_id = 't' ORDER BY 1, 2`,
					)),
				],
			});
			const before = await state();
			gate.armed = true;
			const refused = await gated
				.structure(graph, "t", building, {
					kind: "create",
					target: folder("n"),
					parent: folder("a"),
				})
				.catch((error) => error);
			// The caller gets the typed corrupt answer, never the confirmation's own failure.
			expect(refused).toBeInstanceOf(HierarchyUnavailableError);
			expect(refused).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			expect(refused).not.toBe(sentinel);
			// Exactly two opens: the detecting transaction (rolled back), then the refused confirmation
			// (non-serialization, so never retried).
			expect(gate.opens).toBe(2);
			expect(gate.events).toEqual(["open", "rolled-back", "open-rejected"]);
			// No quarantine claim, no lifecycle/barrier change, no partial command link.
			expect(await state()).toEqual(before);
			// The seam is no longer armed: a disjoint healthy command of the same tenant still applies.
			expect(
				await gated.structure(graph, "t", building, {
					kind: "create",
					target: folder("d"),
					parent: null,
				}),
			).toMatchObject({ status: "applied" });
			expect(gate.opens).toBe(3);
			// The same corrupt route through the ordinary executor: the separate confirmation now
			// commits the quarantine, as in the test above.
			await expect(
				store.structure(graph, "t", building, {
					kind: "create",
					target: folder("n"),
					parent: folder("a"),
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			expect([
				...(await sql.unsafe(
					`SELECT state, resumes_state, quarantine_reason FROM ${tables.admission} WHERE tenant_id = 't'`,
				)),
			]).toEqual([
				{
					state: "quarantined",
					resumes_state: "building",
					quarantine_reason: "repeated_reference",
				},
			]);
			expect(
				(await sql.unsafe(`SELECT 1 FROM ${tables.link} WHERE resource_id = 'n'`)).length,
			).toBe(0);
		} finally {
			await pool.end();
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"enrollment is first-come: a concurrent second enrollment sees the first",
	async () => {
		const fixture = await createHierarchyFixture(2);
		try {
			const [a, b] = fixture.connections;
			if (!a || !b) throw new Error("connections");
			const results = await Promise.all(
				[a, b].map((connection) =>
					withSerializableRetry(
						executorFor(connection),
						(tx) =>
							enrollHierarchyTenant(
								postgresHierarchySession(tx, tables),
								graph,
								enrollment("t"),
								testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
							),
						retry,
					),
				),
			);
			expect(results.map((result) => result.status).sort()).toEqual([
				"already_enrolled",
				"enrolled",
			]);
			const barrier = await a.unsafe(
				`SELECT revision::text AS revision, enrollment_lifecycle::text AS lifecycle FROM ${tables.barrier}`,
			);
			// The loser also advanced B (its exclusive update), so lifecycle generations never repeat.
			expect([...barrier]).toEqual([{ revision: "2", lifecycle: "1" }]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);
