import { afterAll, describe, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	sharingListAccessContract,
	sharingListAccessScopeContract,
} from "@rolebook/sharing-testkit";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
} from "../src/index.js";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { walFile } from "./bun-query-support.js";
import { APPLICATION_SCHEMA } from "./support.js";

// Strict listing pages need the worker executor over a file-backed WAL database (an in-memory
// database is capability_missing; see contract.integration.test.ts), so both listing contracts
// run there: these are the SQLite strict-page contract evidence.
const opened: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const close of opened.splice(0)) await close();
});
async function workerExecutor() {
	const file = walFile();
	const executor = createBunSqliteQueryExecutor({ filename: file.filename, maxConnections: 2 });
	opened.push(async () => {
		await executor.close();
		file.dispose();
	});
	return executor;
}

describe("SQLite listAccess contract (worker executor, file WAL)", () => {
	for (const contract of sharingListAccessContract(sqliteAdapterContractFactory(workerExecutor))) {
		test(contract.name, contract.run, 60_000);
	}
});

/** The contract fixture's descriptor, with each resource under its tenant's workspace. */
const scopedResource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			[{ type: "workspace", id: String(row.workspace_id) }],
			{ archived: row.visibility === "archived" },
		),
} as const satisfies SqliteResourceDescriptor;

describe("SQLite listAccess scope contract (worker executor, file WAL)", () => {
	for (const contract of sharingListAccessScopeContract({
		async create({ clock }) {
			const executor = await workerExecutor();
			for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
			await applyResourceSharingMigrations(executor, scopedResource);
			const adapter = createSqliteSharingAdapter({
				clock,
				executor,
				resource: scopedResource,
				lockEligibleSubjects: async ({ tenantId }) => tenantId === "tenant_a",
				// The same tenant rule as strict-page evidence; it depends on no time.
				readEligibleSubjects: async ({ tenantId }) => ({
					eligible: tenantId === "tenant_a",
					expiryDependencies: [],
				}),
			});
			return {
				adapter,
				async archive({ tenantId, id }) {
					await executor.query(
						"UPDATE project SET visibility = 'archived', version = version || '+' WHERE workspace_id = ? AND id = ?",
						[tenantId, id],
					);
				},
				async seed({ tenantId, id, owner, memberships = [] }) {
					await withImmediateTransaction(executor, async (transaction) => {
						await transaction.query(
							"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
							[tenantId, id],
						);
						// Initialization fences the owner; this fixture's fence admits only tenant_a, so a
						// second-tenant resource is written directly.
						if (tenantId !== "tenant_a") {
							await transaction.query(
								`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
								[tenantId, id, owner.type, owner.id, owner.type, owner.id, `inc-${id}`],
							);
							return;
						}
						const initialized = await adapter.initializeResourceInTransaction(transaction, {
							tenantId,
							resourceId: id,
							owner,
							actor: owner,
							occurredAt: new Date("2026-01-01T00:00:00.000Z"),
						});
						if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
					});
					for (const membership of memberships)
						await executor.query(
							`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
							[
								tenantId,
								id,
								membership.subject.type,
								membership.subject.id,
								membership.role,
								owner.type,
								owner.id,
								membership.expiresAt?.getTime() ?? null,
							],
						);
				},
			};
		},
	})) {
		test(contract.name, contract.run, 60_000);
	}
});
