import { Database } from "bun:sqlite";
/**
 * `countRoleUsage` on SQLite: live memberships and open invitations per role label, counted in one
 * tenant only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	bunExecutor,
	hierarchyFamily,
	registeredHierarchyStore,
	resource,
} from "./support.js";

const NOW = Date.parse("2025-06-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1_000;
const databases: Database[] = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

async function usageFixture() {
	const database = new Database(":memory:");
	databases.push(database);
	const executor = bunExecutor(database);
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, resource);
	for (const [tenant, id] of [
		["tenant_a", "p1"],
		["tenant_a", "p2"],
		["tenant_b", "p1"],
	] as const) {
		await executor.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, '1', 'private')",
			[tenant, id],
		);
		await executor.query(
			"INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES (?, ?, 'user', 'owner', ?, 'user', 'owner', ?)",
			[tenant, id, NOW - DAY, `${tenant}-${id}`],
		);
	}
	const member = (tenant: string, id: string, subject: string, role: string, expires?: number) =>
		executor.query(
			"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, 'user', ?, ?, ?, 'user', 'owner', ?)",
			[tenant, id, subject, role, NOW - DAY, expires ?? null],
		);
	await member("tenant_a", "p1", "u1", "custom:reader");
	await member("tenant_a", "p2", "u1", "custom:reader");
	await member("tenant_a", "p2", "u2", "custom:reader", NOW - 1_000);
	await member("tenant_a", "p1", "u3", "viewer");
	await member("tenant_b", "p1", "u1", "custom:reader");
	const invitation = (
		id: string,
		tenant: string,
		expires: number,
		state: "open" | "consumed" | "revoked" = "open",
	) =>
		executor.query(
			"INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id, consumed_at, consumed_by_type, consumed_by_id, revoked_at, revoked_by_type, revoked_by_id) VALUES (?, 'p1', ?, 'user', 'invitee', 'custom:reader', 'digest', ?, ?, 'user', 'owner', ?, ?, ?, ?, ?, ?)",
			[
				tenant,
				id,
				expires,
				NOW - DAY,
				state === "consumed" ? NOW - 1_000 : null,
				state === "consumed" ? "user" : null,
				state === "consumed" ? "invitee" : null,
				state === "revoked" ? NOW - 1_000 : null,
				state === "revoked" ? "user" : null,
				state === "revoked" ? "owner" : null,
			],
		);
	await invitation("i1", "tenant_a", NOW + DAY);
	await invitation("i2", "tenant_a", NOW - 1_000);
	await invitation("i3", "tenant_a", NOW + DAY, "consumed");
	await invitation("i4", "tenant_a", NOW + DAY, "revoked");
	await invitation("i5", "tenant_b", NOW + DAY);
	return { executor, adapter: adapterOf(executor) };
}

function adapterOf(executor: ReturnType<typeof bunExecutor>) {
	return createSqliteSharingAdapter({
		executor,
		resource,
		clock: { now: () => new Date(NOW) },
		lockEligibleSubjects: async () => true,
	});
}

describe("SQLite countRoleUsage", () => {
	test("counts live memberships and open invitations in the named tenant only", async () => {
		const { adapter } = await usageFixture();
		expect(
			await adapter.countRoleUsage?.({
				tenantId: "tenant_a",
				roles: ["custom:reader", "viewer", "custom:none", "custom:reader"],
			}),
		).toEqual([
			{ role: "custom:reader", memberships: 2, invitations: 1 },
			{ role: "viewer", memberships: 1, invitations: 0 },
			{ role: "custom:none", memberships: 0, invitations: 0 },
		]);
		expect(
			await adapter.countRoleUsage?.({ tenantId: "tenant_b", roles: ["custom:reader"] }),
		).toEqual([{ role: "custom:reader", memberships: 1, invitations: 1 }]);
		expect(await adapter.countRoleUsage?.({ tenantId: "tenant_c", roles: [] })).toEqual([]);
	});

	test("counts a hierarchy-enrolled tenant the same way as a flat one", async () => {
		const { executor, adapter } = await usageFixture();
		const folder = hierarchyFamily("folder");
		await executor.query(folder.schema);
		await applyResourceSharingMigrations(executor, folder.descriptor);
		const store = await registeredHierarchyStore({ executor });
		expect(
			await store.enroll(
				hierarchyTypeGraph({
					tenant_admin: { actions: ["root_create"] },
					folder: { actions: ["read"], recursive: true },
				}),
				{
					tenantId: "tenant_a",
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "0",
					tenantRolesRevision: "0",
					enrolledTypes: ["folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				},
			),
		).toEqual({ status: "enrolled", lifecycleGeneration: "1" });
		// Refused before the fix with `HIERARCHY_UNAVAILABLE` (`enrolled`).
		expect(
			await adapter.countRoleUsage?.({ tenantId: "tenant_a", roles: ["custom:reader"] }),
		).toEqual([{ role: "custom:reader", memberships: 2, invitations: 1 }]);
	});
});
