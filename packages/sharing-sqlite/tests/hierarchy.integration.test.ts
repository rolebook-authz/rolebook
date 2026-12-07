/**
 * R6 B+C dormant infrastructure on real SQLite files, through all three executors (bun:sqlite,
 * libSQL, worker): the permanent writer barrier, the A-absent flat probe, enrollment waiting for an
 * in-flight flat writer, no flat fallback after enrollment, rollback-only refusal in each
 * caller-owned lifecycle entry, and the hierarchy relation's structural invariants and quarantine.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	HierarchyUnavailableError,
	policyDigest,
} from "@rolebook/sharing";
import {
	applyHierarchyStructure,
	assertFlatTenants,
	enrollHierarchyTenant,
	type HierarchyRef,
	type HierarchyStructureCommand,
	hierarchyTypeGraph,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	createHierarchyControlMigrations,
	HIERARCHY_CONTROL_PREFIX,
	hierarchyControlTables,
	sqliteHierarchySession,
} from "../src/hierarchy-store.js";
import {
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ImmediateSqliteTransaction,
	type ParameterizedSqliteExecutor,
	withImmediateRetry,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { portWorkerHost } from "./bun-query-support.js";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";
import {
	APPLICATION_SCHEMA,
	deferred,
	hierarchyFamily,
	registeredHierarchyStore,
	resource,
} from "./support.js";

const PREFIX = HIERARCHY_CONTROL_PREFIX;
const tables = hierarchyControlTables(PREFIX);
/** The compatible baseline policy whose graph every store call in this suite passes. */
const baselinePolicy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["root_create"] },
		folder: { actions: ["read"], recursive: true },
		document: { parent: "folder", actions: ["read"] },
	},
	roles: {
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
});
const graph = hierarchyTypeGraph(baselinePolicy.resources);

/**
 * C0-3 (store-proof classification): save and activate the compatible baseline in the
 * qualified `rolebook` store BEFORE enrollment, so the store helpers' pre-walk proof finds a
 * current policy whose identity and graph match the admission. Returns the persisted pointer.
 */
async function activateBaseline(executor: ParameterizedSqliteExecutor) {
	const store = createSqlitePolicyStore({ executor });
	const digest = policyDigest(baselinePolicy);
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(baselinePolicy),
			createdAt: at,
			createdBy: actor,
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	expect(
		await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: actor,
			audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
		}),
	).toMatchObject({ status: "activated" });
	const active = await store.readActivePointer();
	expect(active).toMatchObject({ generation: "1", digest });
	return active;
}
const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "admin-1" },
});
const building = { authorityEpoch: "epoch-1", states: ["building"] } as const;
const folder = (id: string): HierarchyRef => ({ type: "folder", id });
const doc = (id: string): HierarchyRef => ({ type: "document", id });
const actor = { type: "user", id: "admin" } as const;
const occurredAt = new Date("2026-11-13T00:00:00.000Z");
const fence = createSqliteMembershipEligibilityFence({
	table: "member",
	tenantColumn: "organization_id",
	subjectIdColumn: "user_id",
});

type Driver = "bun" | "libsql" | "worker";
const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/**
 * A fresh WAL database file with the application and sharing schemas applied. The resource
 * migrations alone install the shared hierarchy control, unless `withoutHierarchyControl`.
 */
function databaseFile(options: { readonly withoutHierarchyControl?: boolean } = {}): {
	path: string;
	admin: Database;
} {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-hierarchy-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	// The enrolled hierarchy types are registered sharing families of the same control profile.
	const families = [hierarchyFamily("folder"), hierarchyFamily("document")];
	for (const family of families) admin.run(family.schema);
	for (const descriptor of [resource, ...families.map((family) => family.descriptor)])
		for (const migration of createResourceSharingMigrations(descriptor)) {
			if (
				options.withoutHierarchyControl &&
				(migration.name.startsWith("hierarchy-control:") ||
					migration.name.includes(":hierarchy-control-"))
			)
				continue;
			admin.run(migration.sql);
		}
	return { path, admin };
}

/** One independent connection of the chosen driver. */
function open(
	driver: Driver,
	path: string,
): { executor: ParameterizedSqliteExecutor; close(): Promise<void> } {
	if (driver === "bun") {
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		return {
			executor: createBunSqliteExecutor(database),
			close: async () => database.close(),
		};
	}
	if (driver === "libsql") {
		const client = createClient({ url: `file:${path}` });
		return { executor: createLibsqlExecutor(client), close: async () => client.close() };
	}
	// This existing test host runs real SQLite in a worker with alternate message delivery.
	// It is supplemental executor/protocol evidence, not qualification of the public default
	// host. The new hierarchy paths also need default-host coverage with plain awaited
	// settlement or a standalone process; the assertion-only repro did not establish a Bun bug.
	const executor = createBunSqliteQueryExecutorWithHost(
		{ filename: path, maxConnections: 1 },
		portWorkerHost(),
	);
	return { executor, close: () => executor.close() };
}

const retry = { attempts: 100, backoffMs: () => 5 } as const;

/** Independent oracle: exact heights and depths from parent pointers alone. */
function oracle(admin: Database, tenantId: string) {
	return admin
		.query(
			`WITH RECURSIVE walk (start_type, start_id, ancestor_type, ancestor_id, distance) AS (
  SELECT resource_type, resource_id, resource_type, resource_id, 0 FROM ${tables.link} WHERE tenant_id = ?1
  UNION ALL
  SELECT w.start_type, w.start_id, l.parent_type, l.parent_id, w.distance + 1
  FROM walk w JOIN ${tables.link} l ON l.tenant_id = ?1 AND l.resource_type = w.ancestor_type AND l.resource_id = w.ancestor_id
  WHERE l.parent_type IS NOT NULL AND w.distance < 40
)
SELECT l.resource_type, l.resource_id, l.subtree_height AS stored,
  (SELECT COALESCE(max(w.distance), 0) FROM walk w WHERE w.ancestor_type = l.resource_type AND w.ancestor_id = l.resource_id) AS exact_height,
  (SELECT max(w.distance) FROM walk w WHERE w.start_type = l.resource_type AND w.start_id = l.resource_id) AS depth
FROM ${tables.link} l WHERE l.tenant_id = ?1`,
		)
		.all(tenantId) as {
		resource_id: string;
		stored: number;
		exact_height: number;
		depth: number;
	}[];
}

function expectExactHeights(admin: Database, tenantId: string) {
	const rows = oracle(admin, tenantId);
	for (const row of rows) {
		expect({ id: row.resource_id, height: row.stored }).toEqual({
			id: row.resource_id,
			height: row.exact_height,
		});
		expect(row.depth).toBeLessThanOrEqual(16);
	}
	return rows;
}

describe.each(["bun", "libsql", "worker"] as const)("hierarchy on SQLite (%s)", (driver) => {
	test("barrier and admission rows are permanent; migrations are idempotent", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createHierarchyControlMigrations({ tablePrefix: PREFIX }))
			admin.run(migration.sql);
		const connection = open(driver, path);
		try {
			await withImmediateRetry(connection.executor, (tx) =>
				assertFlatTenants(sqliteHierarchySession(tx, tables), ["t1"]),
			);
			await withImmediateRetry(connection.executor, (tx) =>
				enrollHierarchyTenant(
					sqliteHierarchySession(tx, tables),
					graph,
					enrollment("t1"),
					testDoubleEnrollmentPolicy(tables.profileId),
				),
			);
			expect(() => admin.run(`DELETE FROM ${tables.admission}`)).toThrow("permanent");
			expect(() => admin.run(`DELETE FROM ${tables.barrier}`)).toThrow("permanent");
			expect(
				admin
					.query(`SELECT revision, enrollment_lifecycle AS lifecycle FROM ${tables.barrier}`)
					.all(),
			).toEqual([{ revision: 1, lifecycle: 1 }]);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("codec parity: SQLite control keys are exact text (uuid-like spellings never normalized)", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createHierarchyControlMigrations({ tablePrefix: PREFIX }))
			admin.run(migration.sql);
		const connection = open(driver, path);
		const lower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const upper = lower.toUpperCase();
		try {
			// Two spellings are two distinct exact-text tenants: separate barrier rows.
			await withImmediateRetry(connection.executor, (tx) =>
				assertFlatTenants(sqliteHierarchySession(tx, tables), [upper, lower]),
			);
			expect(
				admin.query(`SELECT tenant_id FROM ${tables.barrier} ORDER BY tenant_id`).all(),
			).toEqual([{ tenant_id: upper }, { tenant_id: lower }]);
			// Enrolling the UPPERCASE spelling admits exactly those bytes; the lowercase one stays flat.
			await withImmediateRetry(connection.executor, (tx) =>
				enrollHierarchyTenant(
					sqliteHierarchySession(tx, tables),
					graph,
					enrollment(upper),
					testDoubleEnrollmentPolicy(tables.profileId),
				),
			);
			expect(admin.query(`SELECT tenant_id FROM ${tables.admission}`).all()).toEqual([
				{ tenant_id: upper },
			]);
			await withImmediateRetry(connection.executor, (tx) =>
				assertFlatTenants(sqliteHierarchySession(tx, tables), [lower]),
			);
			await expect(
				withImmediateRetry(connection.executor, (tx) =>
					assertFlatTenants(sqliteHierarchySession(tx, tables), [upper]),
				),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			// SQLite has no codec header relation.
			expect(
				admin.query("SELECT name FROM sqlite_master WHERE name LIKE '%tenant_key_codec%'").all(),
			).toEqual([]);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("enrollment waits for an in-flight flat writer, then flat writers are refused", async () => {
		const { path, admin } = databaseFile();
		const first = open(driver, path);
		const second = open(driver, path);
		try {
			const holding = deferred();
			const release = deferred();
			const writer = withImmediateRetry(first.executor, async (tx) => {
				await assertFlatTenants(sqliteHierarchySession(tx, tables), ["t-race"]);
				await tx.query("INSERT INTO member (organization_id, user_id) VALUES ('t-race', 'flat')");
				holding.resolve();
				await release.promise;
			});
			await holding.promise;
			let enrolledAt = 0;
			const enrolled = withImmediateRetry(
				second.executor,
				(tx) =>
					enrollHierarchyTenant(
						sqliteHierarchySession(tx, tables),
						graph,
						enrollment("t-race"),
						testDoubleEnrollmentPolicy(tables.profileId),
					),
				retry,
			).then((result) => {
				enrolledAt = Date.now();
				return result;
			});
			await Bun.sleep(150);
			expect(enrolledAt).toBe(0);
			const releasedAt = Date.now();
			release.resolve();
			await writer;
			expect(await enrolled).toEqual({ status: "enrolled", lifecycleGeneration: "1" });
			expect(enrolledAt).toBeGreaterThanOrEqual(releasedAt);
			expect(
				admin.query("SELECT user_id FROM member WHERE organization_id = 't-race'").all(),
			).toEqual([{ user_id: "flat" }]);
			await expect(
				withImmediateRetry(first.executor, (tx) =>
					assertFlatTenants(sqliteHierarchySession(tx, tables), ["t-race", "t-other"]),
				),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
		} finally {
			await Promise.all([first.close(), second.close()]);
			admin.close();
		}
	}, 30_000);

	test("adapter writers keep flat outcomes, then refuse after enrollment; caller-owned refusals are rollback-only", async () => {
		const { path, admin } = databaseFile();
		const connection = open(driver, path);
		try {
			admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', 'admin')");
			for (const id of ["p1", "p2", "p3", "p4"])
				admin.run(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', ?, 'v1', 'private')",
					[id],
				);
			const adapter = createSqliteSharingAdapter({
				executor: connection.executor,
				resource,
				lockEligibleSubjects: fence,
			});
			for (const id of ["p1", "p3", "p4"])
				expect(
					await adapter.initializeResource({
						tenantId: "w",
						resourceId: id,
						owner: actor,
						actor,
						occurredAt,
					}),
				).toBe("applied");
			const revision = (id: string) =>
				String(
					(
						admin
							.query(
								"SELECT CAST(rolebook_sharing_revision AS TEXT) AS r FROM project WHERE id = ?",
							)
							.get(id) as {
							r: string;
						}
					).r,
				);
			const grant = (key: string): ApplyMutationRequest => ({
				tenantId: "w",
				resourceId: "p1",
				expectedResourceVersion: "v1",
				expectedSharingRevision: revision("p1"),
				actor,
				requiredEligibleSubjects: [actor],
				mutation: {
					kind: "grantRole",
					subject: { type: "user", id: `viewer-${key}` },
					role: "viewer",
				},
				audit: {
					id: `audit-${key}`,
					tenantId: "w",
					resourceType: "project",
					resourceId: "p1",
					actor,
					action: "member.granted",
					subject: { type: "user", id: `viewer-${key}` },
					occurredAt,
					idempotencyKey: key,
				},
				idempotencyKey: key,
				idempotencyFingerprint: `fp-${key}`,
			});
			expect(await adapter.applyMutation(grant("g1"))).toMatchObject({ status: "applied" });

			await (
				await registeredHierarchyStore({
					executor: connection.executor,
					tablePrefix: PREFIX,
				})
			).enroll(graph, enrollment("w"));
			const members = () =>
				(admin.query("SELECT count(*) AS n FROM project_rolebook_member").get() as { n: number }).n;
			const before = members();
			await expect(adapter.applyMutation(grant("g2"))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			expect(members()).toBe(before);

			// Each caller-owned entry: the application writes first, the entry refuses, and even a
			// caller that swallows the refusal commits nothing (rollback-only).
			const marker = () =>
				admin
					.query("SELECT count(*) AS n FROM member WHERE organization_id = 'w-marker'")
					.get() as { n: number };
			const lifecycleInput = (id: string) => ({
				actor,
				requiredEligibleSubjects: [actor],
				idempotencyKey: `k-${id}`,
				idempotencyFingerprint: `fp-${id}`,
				occurredAt,
				expectedResourceVersion: "v1",
				expectedSharingRevision: revision(id),
			});
			// Captured before any transaction opens.
			const inputs = { p3: lifecycleInput("p3"), p4: lifecycleInput("p4") };
			const lifecycle = (id: "p3" | "p4") => inputs[id];
			const entries: [string, (tx: ImmediateSqliteTransaction) => Promise<unknown>][] = [
				[
					"initialize",
					(tx) =>
						adapter.initializeResourceInTransaction(tx, {
							tenantId: "w",
							resourceId: "p2",
							owner: actor,
							actor,
							occurredAt,
						}),
				],
				[
					"delete",
					(tx) =>
						adapter.resourceDeletedInTransaction(tx, {
							...lifecycle("p3"),
							tenantId: "w",
							resourceId: "p3",
							deleteResource: async () => "applied",
						}),
				],
				[
					"move",
					(tx) =>
						adapter.resourceMovedInTransaction(tx, {
							...lifecycle("p4"),
							fromTenantId: "w",
							toTenantId: "w",
							resourceId: "p4",
							resultingResourceVersion: "v2",
							moveResource: async () => "applied",
						}),
				],
			];
			for (const [name, entry] of entries) {
				let refusal: unknown;
				const outcome = adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("INSERT INTO member (organization_id, user_id) VALUES ('w-marker', ?)", [
						name,
					]);
					try {
						await entry(tx);
					} catch (error) {
						refusal = error; // swallowed on purpose
					}
					return "callback-finished";
				});
				await expect(outcome).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "enrolled",
				});
				expect(refusal).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
				expect(marker().n).toBe(0);
			}
			expect(
				admin
					.query("SELECT count(*) AS n FROM project_rolebook_owner WHERE resource_id = 'p2'")
					.get(),
			).toEqual({ n: 0 });
			expect(
				admin.query("SELECT version FROM project WHERE id IN ('p3', 'p4') ORDER BY id").all(),
			).toEqual([{ version: "v1" }, { version: "v1" }]);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("closure F1: an enrolled tenant with NO active policy is policy_incompatible at the store helper before any walk; a compatible active policy applies", async () => {
		const { path, admin } = databaseFile();
		const connection = open(driver, path);
		try {
			const store = await registeredHierarchyStore({
				executor: connection.executor,
				tablePrefix: PREFIX,
			});
			// Enrolled at generation 0: the qualified store has no active version at all.
			await store.enroll(graph, enrollment("t"));
			const control = () => ({
				b: admin.query(`SELECT * FROM "${tables.barrier}" ORDER BY tenant_id`).all(),
				a: admin.query(`SELECT * FROM "${tables.admission}" ORDER BY tenant_id`).all(),
				h: admin.query(`SELECT * FROM "${tables.hierarchyTenant}" ORDER BY tenant_id`).all(),
				links: admin
					.query(`SELECT * FROM "${tables.link}" ORDER BY resource_type, resource_id`)
					.all(),
			});
			const before = control();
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
				expect(control()).toEqual(before);
			}
			// Control (the helper is not globally disabled): once a compatible policy is active, a
			// tenant enrolled under its generation applies through the same helper.
			const baseline = await activateBaseline(connection.executor);
			await store.enroll(graph, { ...enrollment("u"), policyGeneration: baseline.generation });
			expect(await store.structure(graph, "u", building, root)).toMatchObject({
				status: "applied",
			});
			expect(
				admin.query(`SELECT resource_id FROM "${tables.link}" WHERE tenant_id = 'u'`).all(),
			).toEqual([{ resource_id: "r" }]);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("structure: depth 16/17, exact heights across shared ancestors, cycles, non-leaf delete", async () => {
		const { path, admin } = databaseFile();
		const connection = open(driver, path);
		try {
			const store = await registeredHierarchyStore({
				executor: connection.executor,
				tablePrefix: PREFIX,
			});
			// The compatible baseline is ACTIVE before enrollment and the first structure call.
			const baseline = await activateBaseline(connection.executor);
			await store.enroll(graph, { ...enrollment("t"), policyGeneration: baseline.generation });
			const run = (command: HierarchyStructureCommand) =>
				store.structure(graph, "t", building, command);
			await run({ kind: "create", target: folder("f0"), parent: null });
			for (let i = 1; i <= 15; i += 1)
				expect(
					await run({ kind: "create", target: folder(`f${i}`), parent: folder(`f${i - 1}`) }),
				).toMatchObject({
					status: "applied",
				});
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
			expect(await run({ kind: "create", target: doc("d17"), parent: folder("f16") })).toEqual({
				status: "refused",
				refusal: "ancestry_cap",
			});
			expect(await run({ kind: "delete", target: folder("f15") })).toEqual({
				status: "refused",
				refusal: "hierarchy_not_leaf",
			});
			for (const [id, parent] of [
				["r", null],
				["a", "r"],
				["b", "a"],
				["c", "b"],
				["x", "r"],
				["y", "x"],
			] as const)
				await run({
					kind: "create",
					target: folder(id),
					parent: parent === null ? null : folder(parent),
				});
			await run({ kind: "create", target: doc("d"), parent: folder("c") });
			for (const [id, parent] of [
				["b", "y"],
				["b", "r"],
				["x", "c"],
				["a", null],
				["y", "a"],
			] as const) {
				expect(
					await run({
						kind: "move",
						target: folder(id),
						parent: parent === null ? null : folder(parent),
					}),
				).toMatchObject({ status: "applied" });
				expectExactHeights(admin, "t");
			}
			expect(await run({ kind: "move", target: folder("a"), parent: folder("y") })).toEqual({
				status: "refused",
				refusal: "hierarchy_cycle",
			});
			expect(await run({ kind: "move", target: folder("f1"), parent: folder("c") })).toEqual({
				status: "refused",
				refusal: "ancestry_cap",
			});
			const rows = expectExactHeights(admin, "t");
			expect(rows.find((row) => row.resource_id === "f0")?.stored).toBe(16);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 60_000);

	test("corruption: detection rolls back, separate confirmation quarantines, stale evidence does not", async () => {
		const { path, admin } = databaseFile();
		const connection = open(driver, path);
		try {
			const store = await registeredHierarchyStore({
				executor: connection.executor,
				tablePrefix: PREFIX,
			});
			// The compatible baseline is ACTIVE before enrollment and the first structure call.
			const baseline = await activateBaseline(connection.executor);
			await store.enroll(graph, { ...enrollment("t"), policyGeneration: baseline.generation });
			const run = (command: HierarchyStructureCommand) =>
				store.structure(graph, "t", building, command);
			await run({ kind: "create", target: folder("r"), parent: null });
			await run({ kind: "create", target: folder("a"), parent: folder("r") });
			const corrupt = () =>
				admin.run(
					`UPDATE ${tables.link} SET parent_type = 'folder', parent_id = 'a', subtree_height = 5 WHERE resource_id = 'r'`,
				);
			const repair = () =>
				admin.run(
					`UPDATE ${tables.link} SET parent_type = NULL, parent_id = NULL, subtree_height = 1 WHERE resource_id = 'r'`,
				);
			corrupt();
			const detected = await withImmediateRetry(connection.executor, (tx) =>
				applyHierarchyStructure(sqliteHierarchySession(tx, tables), graph, "t", building, {
					kind: "create",
					target: folder("n"),
					parent: folder("a"),
				}),
			);
			expect(detected).toMatchObject({ status: "corrupt", reason: "repeated_reference" });
			repair();
			if (detected.status === "corrupt")
				expect(await store.confirmQuarantine(graph, "t", "epoch-1", detected.start)).toEqual({
					status: "not_corrupt",
				});
			corrupt();
			await expect(
				run({ kind: "create", target: folder("n"), parent: folder("a") }),
			).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
			expect(
				admin
					.query(
						`SELECT state, resumes_state, quarantine_reason FROM ${tables.admission} WHERE tenant_id = 't'`,
					)
					.all(),
			).toEqual([
				{
					state: "quarantined",
					resumes_state: "building",
					quarantine_reason: "repeated_reference",
				},
			]);
			expect(admin.query(`SELECT 1 FROM ${tables.link} WHERE resource_id = 'n'`).all()).toEqual([]);
			await expect(
				run({ kind: "create", target: folder("z"), parent: null }),
			).rejects.toMatchObject({
				reason: "quarantined",
			});
			await expect(
				store.structure(
					graph,
					"t",
					{ ...building, authorityEpoch: "epoch-2" },
					{
						kind: "create",
						target: folder("z"),
						parent: null,
					},
				),
			).rejects.toMatchObject({ reason: "epoch_mismatch" });
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("a plain adapter on a schema without the control tables is unavailable, never unfenced", async () => {
		const { path, admin } = databaseFile({ withoutHierarchyControl: true });
		const connection = open(driver, path);
		try {
			admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', 'admin')");
			admin.run(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', 'p1', 'v1', 'private')",
			);
			const adapter = createSqliteSharingAdapter({
				executor: connection.executor,
				resource,
				lockEligibleSubjects: fence,
			});
			await expect(
				adapter.initializeResource({
					tenantId: "w",
					resourceId: "p1",
					owner: actor,
					actor,
					occurredAt,
				}),
				// The immutable profile binding is validated first: no registry, no binding → unbound.
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			expect(admin.query("SELECT count(*) AS n FROM project_rolebook_owner").get()).toEqual({
				n: 0,
			});
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("one tenant barrier covers every resource type and sharing prefix", async () => {
		const { path, admin } = databaseFile();
		const connection = open(driver, path);
		try {
			admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', 'admin')");
			admin.run(
				"CREATE TABLE note (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			admin.run(
				"INSERT INTO note (workspace_id, id, version, visibility) VALUES ('w', 'n1', 'v1', 'private')",
			);
			const noteResource = {
				...resource,
				resourceType: "note",
				table: "note",
				sharingTablePrefix: "note",
			} as const;
			for (const migration of createResourceSharingMigrations(noteResource))
				admin.run(migration.sql);
			const notes = createSqliteSharingAdapter({
				executor: connection.executor,
				resource: noteResource,
				lockEligibleSubjects: fence,
			});
			// Enrolling through the shared control (as any resource type's enrollment would) fences
			// this other resource type's writers too.
			await (
				await registeredHierarchyStore({ executor: connection.executor })
			).enroll(graph, enrollment("w"));
			await expect(
				notes.initializeResource({
					tenantId: "w",
					resourceId: "n1",
					owner: actor,
					actor,
					occurredAt,
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			expect(admin.query(`SELECT tenant_id FROM ${tables.barrier}`).all()).toEqual([
				{ tenant_id: "w" },
			]);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);
});
