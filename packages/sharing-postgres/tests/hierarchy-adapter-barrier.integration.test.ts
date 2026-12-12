/**
 * R6 §2 on real PostgreSQL through the owning adapter API: every adapter (no option exists to omit
 * the control) keeps flat outcomes until enrollment, then refuses before any effect (no flat
 * fallback); an unmigrated schema is unavailable; one tenant barrier covers every resource type. The legacy
 * caller-owned lifecycle entries may already hold application row locks when they reach the
 * barrier; a resulting deadlock against enrollment is 40P01 (retried) or rollback-only, never a
 * partial effect.
 */
import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import type { ApplyMutationRequest } from "@rolebook/sharing";
import {
	enrollHierarchyTenant,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import { postgresHierarchySession } from "../src/hierarchy-store.js";
import {
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type SerializablePostgresTransaction,
	withSerializableRetry,
} from "../src/index.js";
import {
	backendPid,
	type BunSql,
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
const actor = { type: "user", id: "admin" } as const;
const occurredAt = new Date("2026-11-13T00:00:00.000Z");

async function seed(sql: BunSql, tenantId: string, ids: readonly string[]) {
	await sql.unsafe(
		"INSERT INTO member (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
		[tenantId, "admin"],
	);
	for (const id of ids)
		await sql.unsafe("INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, 'v1')", [
			tenantId,
			id,
		]);
}

async function projectState(sql: BunSql, tenantId: string, id: string) {
	const rows = await sql.unsafe(
		"SELECT version, rolebook_sharing_revision::text AS revision FROM project WHERE workspace_id = $1 AND id = $2",
		[tenantId, id],
	);
	return rows[0] as { version: string; revision: string } | undefined;
}

function grant(tenantId: string, key: string): ApplyMutationRequest {
	return {
		tenantId,
		resourceId: "p1",
		expectedResourceVersion: "v1",
		expectedSharingRevision: "1",
		actor,
		requiredEligibleSubjects: [actor],
		mutation: { kind: "grantRole", subject: { type: "user", id: "viewer" }, role: "viewer" },
		audit: {
			id: `audit-${key}`,
			tenantId,
			resourceType: "document",
			resourceId: "p1",
			actor,
			action: "member.granted",
			subject: { type: "user", id: "viewer" },
			occurredAt,
			idempotencyKey: key,
		},
		idempotencyKey: key,
		idempotencyFingerprint: `fp-${key}`,
	};
}

postgresTest(
	"flat writers keep their outcomes until enrollment, then refuse with no effect",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			await seed(sql, "w1", ["p1", "p2"]);
			const adapter = createPostgresSharingAdapter({
				executor: executorFor(sql),
				resource: fixture.resource,
				lockEligibleSubjects: fixture.lockEligibleSubjects,
			});
			await expect(
				adapter.initializeResource({
					tenantId: "w1",
					resourceId: "p1",
					owner: actor,
					actor,
					occurredAt,
				}),
			).resolves.toBe("applied");
			const revision = (await projectState(sql, "w1", "p1"))?.revision ?? "missing";
			await expect(
				adapter.applyMutation({ ...grant("w1", "g1"), expectedSharingRevision: revision }),
			).resolves.toMatchObject({ status: "applied" });
			expect([...(await sql.unsafe(`SELECT tenant_id FROM ${tables.barrier}`))]).toEqual([
				{ tenant_id: "w1" },
			]);

			await withSerializableRetry(executorFor(sql), (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("w1"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			const members = async () =>
				Number(
					(
						await sql.unsafe(
							`SELECT count(*)::int AS n FROM ${fixture.resource.sharingTablePrefix}_rolebook_member`,
						)
					)[0]?.n,
				);
			const before = await members();
			const after = (await projectState(sql, "w1", "p1"))?.revision ?? "missing";
			await expect(
				adapter.applyMutation({
					...grant("w1", "g2"),
					expectedSharingRevision: after,
					mutation: { kind: "grantRole", subject: { type: "user", id: "editor" }, role: "viewer" },
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			await expect(
				adapter.initializeResource({
					tenantId: "w1",
					resourceId: "p2",
					owner: actor,
					actor,
					occurredAt,
				}),
			).rejects.toBeInstanceOf(HierarchyUnavailableError);
			expect(await members()).toBe(before);
			expect(
				Number(
					(
						await sql.unsafe(
							`SELECT count(*)::int AS n FROM ${fixture.resource.sharingTablePrefix}_rolebook_owner WHERE resource_id = 'p2'`,
						)
					)[0]?.n,
				),
			).toBe(0);
			await expect(
				adapter.readOwnerInventory?.({
					tenantId: "w1",
					type: fixture.resource.resourceType,
					owner: actor,
					limit: 1,
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			// Flat decision reads refuse the enrolled tenant too (an ancestor deny must never be skipped).
			await expect(
				adapter.readAccess({
					tenantId: "w1",
					resourceId: "p1",
					requiredEligibleSubjects: [actor],
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			await expect(
				adapter.readAccessBatch({
					tenantId: "w1",
					resourceIds: ["p1"],
					requiredEligibleSubjects: [actor],
				}),
			).rejects.toMatchObject({ reason: "enrolled" });
			// Old processes are fenced by credentials instead (hierarchy-legacy-role suite, R6 §6).
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"a plain adapter on a schema without the control tables is unavailable, never unfenced",
	async () => {
		const fixture = await createHierarchyFixture(1, { withoutHierarchyControl: true });
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			await seed(sql, "w1", ["p1"]);
			const adapter = createPostgresSharingAdapter({
				executor: executorFor(sql),
				resource: fixture.resource,
				lockEligibleSubjects: fixture.lockEligibleSubjects,
			});
			await expect(
				adapter.initializeResource({
					tenantId: "w1",
					resourceId: "p1",
					owner: actor,
					actor,
					occurredAt,
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			await expect(adapter.applyMutation(grant("w1", "g1"))).rejects.toMatchObject({
				reason: "profile_unbound",
			});
			const outcome = adapter.withLifecycleTransaction((tx) =>
				adapter.resourceDeletedInTransaction(tx, {
					tenantId: "w1",
					resourceId: "p1",
					actor,
					requiredEligibleSubjects: [actor],
					idempotencyKey: "d1",
					idempotencyFingerprint: "d1",
					occurredAt,
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					deleteResource: async () => "applied",
				}),
			);
			await expect(outcome).rejects.toMatchObject({ reason: "profile_unbound" });
			const owners = await sql.unsafe(
				`SELECT 1 FROM ${fixture.resource.sharingTablePrefix}_rolebook_owner`,
			);
			expect(owners.length).toBe(0);
			expect((await sql.unsafe("SELECT 1 FROM project")).length).toBe(1);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

postgresTest(
	"one tenant barrier covers every resource type and sharing prefix",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			await seed(sql, "w1", ["p1"]);
			await sql.unsafe(
				"CREATE TABLE note (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			await sql.unsafe("INSERT INTO note (workspace_id, id, version) VALUES ('w1', 'n1', 'v1')");
			const noteResource = {
				resourceType: "note",
				table: [fixture.schema, "note"] as const,
				sharingTablePrefix: `${fixture.resource.sharingTablePrefix}_note`,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "note", id: String(row.id) }, [], {}),
			} as const;
			for (const migration of createResourceSharingMigrations(noteResource))
				await sql.unsafe(migration.sql);
			const adapters = [fixture.resource, noteResource].map((resource) =>
				createPostgresSharingAdapter({
					executor: executorFor(sql),
					resource,
					lockEligibleSubjects: fixture.lockEligibleSubjects,
				}),
			);
			const [projects, notes] = adapters;
			if (!projects || !notes) throw new Error("adapters");
			await expect(
				projects.initializeResource({
					tenantId: "w1",
					resourceId: "p1",
					owner: actor,
					actor,
					occurredAt,
				}),
			).resolves.toBe("applied");
			await withSerializableRetry(executorFor(sql), (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("w1"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			// Enrolling through the shared control fences the other type's writers too.
			await expect(
				notes.initializeResource({
					tenantId: "w1",
					resourceId: "n1",
					owner: actor,
					actor,
					occurredAt,
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			const barriers = await sql.unsafe(`SELECT tenant_id FROM ${tables.barrier}`);
			expect(barriers.map((row) => row.tenant_id)).toEqual(["w1"]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

type Entry = "initialize" | "delete" | "move";

async function deadlockRegression(entry: Entry) {
	const fixture = await createHierarchyFixture(2);
	try {
		const [x, y] = fixture.connections;
		if (!x || !y) throw new Error("connections");
		const tenantId = `w-${entry}`;
		await seed(x, tenantId, ["p1"]);
		const adapter = createPostgresSharingAdapter({
			executor: executorFor(x),
			resource: fixture.resource,
			lockEligibleSubjects: fixture.lockEligibleSubjects,
			serializableRetry: { attempts: 3, backoffMs: () => 0 },
		});
		if (entry !== "initialize")
			await expect(
				adapter.initializeResource({ tenantId, resourceId: "p1", owner: actor, actor, occurredAt }),
			).resolves.toBe("applied");
		const state = await projectState(x, tenantId, "p1");
		if (!state) throw new Error("project row");
		const lifecycle = {
			actor,
			requiredEligibleSubjects: [actor],
			idempotencyKey: `${entry}-1`,
			idempotencyFingerprint: `${entry}-fp`,
			occurredAt,
			expectedResourceVersion: state.version,
			expectedSharingRevision: state.revision,
		};
		const runEntry = (tx: SerializablePostgresTransaction) => {
			if (entry === "initialize")
				return adapter.initializeResourceInTransaction(tx, {
					tenantId,
					resourceId: "p1",
					owner: actor,
					actor,
					occurredAt,
				});
			if (entry === "delete")
				return adapter.resourceDeletedInTransaction(tx, {
					...lifecycle,
					tenantId,
					resourceId: "p1",
					deleteResource: async (inner) => {
						const deleted = await inner.query(
							"DELETE FROM project WHERE workspace_id = $1 AND id = $2 AND version = $3 RETURNING 1",
							[tenantId, "p1", state.version],
						);
						return deleted.rows.length === 1 ? "applied" : "conflict";
					},
				});
			return adapter.resourceMovedInTransaction(tx, {
				...lifecycle,
				fromTenantId: tenantId,
				toTenantId: tenantId,
				resourceId: "p1",
				resultingResourceVersion: "v2",
				moveResource: async (inner) => {
					const moved = await inner.query(
						"UPDATE project SET version = 'v2' WHERE workspace_id = $1 AND id = $2 AND version = $3 RETURNING 1",
						[tenantId, "p1", state.version],
					);
					return moved.rows.length === 1 ? "applied" : "conflict";
				},
			});
		};
		const xLocked = deferred();
		const yHoldsBarrier = deferred();
		const pidX = await backendPid(x);
		let attempts = 0;
		const errors: string[] = [];
		// X: the application locks its own row first (legacy ordering), then reaches the barrier.
		const caller = adapter.withLifecycleTransaction(async (tx) => {
			attempts += 1;
			try {
				await tx.query("SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [
					tenantId,
					"p1",
				]);
				if (attempts === 1) {
					xLocked.resolve();
					await yHoldsBarrier.promise;
				}
				return await runEntry(tx);
			} catch (error) {
				errors.push(sqlState(error) ?? (error as Error).name);
				throw error;
			}
		});
		await xLocked.promise;
		// Y: enrollment holds B exclusive, then needs the same application row (as enrollment's
		// bootstrap read or any later-ranked lock would).
		let yError: string | undefined;
		const enrolling = withSerializableRetry(
			executorFor(y),
			async (tx) => {
				await enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment(tenantId),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				);
				yHoldsBarrier.resolve();
				await waitForLockWait(fixture.observer, pidX);
				await tx.query("SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [
					tenantId,
					"p1",
				]);
			},
			{ attempts: 1 },
		).catch((error: unknown) => {
			yError = sqlState(error) ?? String(error);
		});
		const outcome = await caller.then(
			(value) => ({ status: "resolved" as const, value }),
			(error: unknown) => ({ status: "rejected" as const, error }),
		);
		await enrolling;
		const admitted = (
			await x.unsafe(`SELECT state FROM ${tables.admission} WHERE tenant_id = $1`, [tenantId])
		).length;
		const owners = Number(
			(
				await x.unsafe(
					`SELECT count(*)::int AS n FROM ${fixture.resource.sharingTablePrefix}_rolebook_owner WHERE tenant_id = $1`,
					[tenantId],
				)
			)[0]?.n,
		);
		const after = await projectState(x, tenantId, "p1");
		// A real deadlock happened, and PostgreSQL chose exactly one victim.
		expect([errors[0], yError].filter((code) => code === "40P01")).toHaveLength(1);
		console.log(
			`[R6 40P01 ${entry}] victim=${errors[0] === "40P01" ? "caller-owned lifecycle" : "enrollment"} attempts=${attempts} errors=${errors.join(",")}`,
		);
		if (errors[0] === "40P01") {
			// The caller's legacy transaction was the victim: its first attempt rolled back whole.
			// An immediate retry whose snapshot predates enrollment's commit meets a serialization
			// failure on B (40001) and is retried again; the attempt that sees the committed
			// enrollment refuses before any effect. Every attempt is accounted for, within the
			// adapter's three-attempt budget.
			expect(attempts).toBe(errors.length);
			expect(attempts).toBeGreaterThanOrEqual(2);
			expect(attempts).toBeLessThanOrEqual(3);
			expect(errors.at(-1)).toBe("HierarchyUnavailableError");
			for (const code of errors.slice(1, -1)) expect(code).toBe("40001");
			expect(outcome).toMatchObject({ status: "rejected" });
			if (outcome.status === "rejected")
				expect(outcome.error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			expect(admitted).toBe(1);
			expect(after).toEqual(state);
			expect(owners).toBe(entry === "initialize" ? 0 : 1);
		} else {
			// Enrollment was the victim and rolled back whole; the flat entry applied.
			expect(yError).toBe("40P01");
			expect(outcome).toEqual({ status: "resolved", value: "applied" });
			expect(admitted).toBe(0);
		}
	} finally {
		await fixture.close();
	}
}

for (const entry of ["initialize", "delete", "move"] as const) {
	postgresTest(
		`caller-owned ${entry} entry: deadlock with enrollment is 40P01 or rollback-only, never partial`,
		() => deadlockRegression(entry),
		30_000,
	);
}

postgresTest(
	"caller-owned entries: a swallowed refusal still rolls the application's work back",
	async () => {
		const fixture = await createHierarchyFixture(1);
		try {
			const [sql] = fixture.connections;
			if (!sql) throw new Error("connection");
			await seed(sql, "w", ["p1", "p2", "p3"]);
			const adapter = createPostgresSharingAdapter({
				executor: executorFor(sql),
				resource: fixture.resource,
				lockEligibleSubjects: fixture.lockEligibleSubjects,
			});
			for (const id of ["p2", "p3"])
				await expect(
					adapter.initializeResource({
						tenantId: "w",
						resourceId: id,
						owner: actor,
						actor,
						occurredAt,
					}),
				).resolves.toBe("applied");
			await withSerializableRetry(executorFor(sql), (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("w"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			const lifecycle = async (id: string) => {
				const state = await projectState(sql, "w", id);
				return {
					actor,
					requiredEligibleSubjects: [actor],
					idempotencyKey: `k-${id}`,
					idempotencyFingerprint: `fp-${id}`,
					occurredAt,
					expectedResourceVersion: state?.version ?? "missing",
					expectedSharingRevision: state?.revision ?? "missing",
				};
			};
			// Capture caller-supplied expectations before reserving the only connection. Querying
			// the base pool inside its transaction would wait on that transaction's own lease.
			const deleteLifecycle = await lifecycle("p2");
			const moveLifecycle = await lifecycle("p3");
			const entries: [string, (tx: SerializablePostgresTransaction) => Promise<unknown>][] = [
				[
					"initialize",
					(tx) =>
						adapter.initializeResourceInTransaction(tx, {
							tenantId: "w",
							resourceId: "p1",
							owner: actor,
							actor,
							occurredAt,
						}),
				],
				[
					"delete",
					async (tx) =>
						adapter.resourceDeletedInTransaction(tx, {
							...deleteLifecycle,
							tenantId: "w",
							resourceId: "p2",
							deleteResource: async () => "applied",
						}),
				],
				[
					"move",
					async (tx) =>
						adapter.resourceMovedInTransaction(tx, {
							...moveLifecycle,
							fromTenantId: "w",
							toTenantId: "w",
							resourceId: "p3",
							resultingResourceVersion: "v2",
							moveResource: async () => "applied",
						}),
				],
			];
			for (const [name, entry] of entries) {
				let refusal: unknown;
				const outcome = adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("UPDATE project SET version = $1 WHERE workspace_id = 'w'", [
						`touched-${name}`,
					]);
					try {
						await entry(tx);
					} catch (error) {
						refusal = error; // swallowed on purpose: rollback-only must still win
					}
					return "callback-finished";
				});
				await expect(outcome).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "enrolled",
				});
				expect(refusal).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
				const versions = await sql.unsafe(
					"SELECT DISTINCT version FROM project WHERE workspace_id = 'w'",
				);
				expect([...versions]).toEqual([{ version: "v1" }]);
			}
			const owners = await sql.unsafe(
				`SELECT resource_id FROM ${fixture.resource.sharingTablePrefix}_rolebook_owner WHERE tenant_id = 'w' ORDER BY 1`,
			);
			expect(owners.map((row) => row.resource_id)).toEqual(["p2", "p3"]);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);
