/**
 * R6 writer barrier on the PUBLIC default worker host (`createBunSqliteQueryExecutor`), not the
 * alternate `portWorkerHost` test host. Every promise is settled by a plain `await` (no matcher-owned
 * wait), following the supervisor's passing diagnostic sequence. Covers the flat writers before
 * enrollment, then the exact enrolled refusal of applyMutation and of each caller-owned lifecycle
 * entry with full rollback of the caller's own write, then `executor.close()`.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApplyMutationRequest } from "@rolebook/sharing";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import {
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ImmediateSqliteTransaction,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	hierarchyFamily,
	registeredHierarchyStore,
	resource,
} from "./support.js";

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const actor = { type: "user", id: "admin" } as const;
const occurredAt = new Date("2026-11-13T00:00:00.000Z");

/** Plain settlement: the outcome of a promise as a value, awaited directly. */
async function settled<T>(promise: Promise<T>) {
	try {
		return { status: "fulfilled" as const, value: await promise };
	} catch (error) {
		return { status: "rejected" as const, error };
	}
}

test("public default worker host: flat writers, then exact enrolled refusal with full rollback", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-default-worker-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	// The resource migrations alone install the hierarchy control profile; the enrolled `folder`
	// type is a registered family of the same profile.
	const folderFamily = hierarchyFamily("folder");
	admin.run(folderFamily.schema);
	for (const descriptor of [resource, folderFamily.descriptor])
		for (const migration of createResourceSharingMigrations(descriptor)) admin.run(migration.sql);
	admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', 'admin')");
	for (const id of ["p1", "p2", "p3", "p4"])
		admin.run(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', ?, 'v1', 'private')",
			[id],
		);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: createSqliteMembershipEligibilityFence({
				table: "member",
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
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
						.query("SELECT CAST(rolebook_sharing_revision AS TEXT) AS r FROM project WHERE id = ?")
						.get(id) as { r: string }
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
			await registeredHierarchyStore({ executor })
		).enroll(
			hierarchyTypeGraph({
				tenant_admin: { actions: ["root_create"] },
				folder: { actions: ["read"], recursive: true },
			}),
			{
				tenantId: "w",
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				policyGeneration: "0",
				tenantRolesRevision: "0",
				enrolledTypes: ["folder"],
				bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
			},
		);

		const members = () =>
			(admin.query("SELECT count(*) AS n FROM project_rolebook_member").get() as { n: number }).n;
		const before = members();
		expect(await settled(adapter.applyMutation(grant("g2")))).toMatchObject({
			status: "rejected",
			error: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
		});
		expect(members()).toBe(before);
		if (!adapter.readOwnerInventory) throw new Error("Missing inventory capability");
		expect(
			await settled(
				adapter.readOwnerInventory({
					tenantId: "w",
					type: resource.resourceType,
					owner: actor,
					limit: 1,
				}),
			),
		).toMatchObject({
			status: "rejected",
			error: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
		});
		// Flat decision reads refuse the enrolled tenant (an ancestor deny must never be skipped).
		expect(
			await settled(
				adapter.readAccess({ tenantId: "w", resourceId: "p1", requiredEligibleSubjects: [actor] }),
			),
		).toMatchObject({
			status: "rejected",
			error: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
		});
		expect(
			await settled(
				adapter.readAccessBatch({
					tenantId: "w",
					resourceIds: ["p1"],
					requiredEligibleSubjects: [actor],
				}),
			),
		).toMatchObject({ status: "rejected", error: { reason: "enrolled" } });

		const lifecycleInput = (id: string) => ({
			actor,
			requiredEligibleSubjects: [actor],
			idempotencyKey: `k-${id}`,
			idempotencyFingerprint: `fp-${id}`,
			occurredAt,
			expectedResourceVersion: "v1",
			expectedSharingRevision: revision(id),
		});
		// Captured before any transaction reserves the single worker connection.
		const deleteInput = lifecycleInput("p3");
		const moveInput = lifecycleInput("p4");
		let deleteCallbacks = 0;
		let moveCallbacks = 0;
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
						...deleteInput,
						tenantId: "w",
						resourceId: "p3",
						deleteResource: async () => {
							deleteCallbacks += 1;
							return "applied";
						},
					}),
			],
			[
				"move",
				(tx) =>
					adapter.resourceMovedInTransaction(tx, {
						...moveInput,
						fromTenantId: "w",
						toTenantId: "w",
						resourceId: "p4",
						resultingResourceVersion: "v2",
						moveResource: async () => {
							moveCallbacks += 1;
							return "applied";
						},
					}),
			],
		];
		for (const [name, entry] of entries) {
			let refusal: unknown;
			const outcome = await settled(
				adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("INSERT INTO member (organization_id, user_id) VALUES ('w-marker', ?)", [
						name,
					]);
					try {
						await entry(tx);
					} catch (error) {
						refusal = error; // swallowed on purpose: rollback-only must still win
					}
					return "callback-finished";
				}),
			);
			expect(outcome).toMatchObject({
				status: "rejected",
				error: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
			});
			expect(refusal).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			expect(
				admin.query("SELECT count(*) AS n FROM member WHERE organization_id = 'w-marker'").get(),
			).toEqual({ n: 0 });
		}
		expect(deleteCallbacks).toBe(0);
		expect(moveCallbacks).toBe(0);
		expect(
			admin
				.query("SELECT count(*) AS n FROM project_rolebook_owner WHERE resource_id = 'p2'")
				.get(),
		).toEqual({ n: 0 });
		expect(
			admin.query("SELECT id, version FROM project WHERE id IN ('p3', 'p4') ORDER BY id").all(),
		).toEqual([
			{ id: "p3", version: "v1" },
			{ id: "p4", version: "v1" },
		]);
	} finally {
		await executor.close();
		admin.close();
	}
}, 30_000);
