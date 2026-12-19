import { describe, expect, test } from "bun:test";
import type { OwnedExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	applyResourceSharingRollbackMigrations,
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	memoryExecutor,
	resource,
	sqlAll,
	sqlRun,
} from "./support.js";

const invoice = {
	...resource,
	resourceType: "invoice",
	table: "invoice",
	sharingTablePrefix: "invoice",
} as const;

async function sharingDatabase() {
	const database = memoryExecutor();
	await applyStatements(database, [
		...APPLICATION_SCHEMA,
		"CREATE TABLE invoice (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	]);
	return { database, executor: database };
}

async function tables(database: OwnedExecutor): Promise<readonly string[]> {
	return (
		(await sqlAll(
			database,
			"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
		)) as {
			name: string;
		}[]
	).map((row) => row.name);
}

describe("SQLite rollback descriptor ownership", () => {
	test("rejects a colliding descriptor before dropping another resource's sharing state", async () => {
		const { database, executor } = await sharingDatabase();
		await applyResourceSharingMigrations(executor, resource);
		const before = await tables(database);
		await expect(
			applyResourceSharingRollbackMigrations(executor, {
				...invoice,
				sharingTablePrefix: "project",
			}),
		).rejects.toThrow("rolebook sharing rollback prefix is bound to another concrete descriptor");
		expect(await tables(database)).toEqual(before);
	});

	test.each([
		["registry table", "DROP TABLE rolebook_sharing_descriptor_binding"],
		["registry row", "DELETE FROM rolebook_sharing_descriptor_binding"],
	])(
		"rejects surviving sharing state when its descriptor %s is missing",
		async (_missing, statement) => {
			const { database, executor } = await sharingDatabase();
			await applyResourceSharingMigrations(executor, resource);
			await sqlRun(database, statement);
			const before = await tables(database);
			await expect(applyResourceSharingRollbackMigrations(executor, resource)).rejects.toThrow(
				"rolebook sharing rollback requires its exact descriptor binding",
			);
			expect(await tables(database)).toEqual(before);
		},
	);

	test("allows exact-descriptor reruns and reapplication while retaining audit history", async () => {
		const { database, executor } = await sharingDatabase();
		await applyResourceSharingMigrations(executor, resource);
		await applyResourceSharingMigrations(executor, invoice);
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key) VALUES ('kept', 't', 'r', 'user', 'owner', 'member.granted', 0, 'k')",
		);
		await applyResourceSharingRollbackMigrations(executor, resource);
		await applyResourceSharingRollbackMigrations(executor, resource);
		expect(await tables(database)).toEqual([
			"invoice",
			"invoice_rolebook_audit",
			"invoice_rolebook_idempotency",
			"invoice_rolebook_import_receipt",
			"invoice_rolebook_invitation",
			"invoice_rolebook_lifecycle",
			"invoice_rolebook_member",
			"invoice_rolebook_owner",
			"invoice_rolebook_revision_floor",
			"member",
			"project",
			"project_rolebook_audit",
			// The hierarchy control profile (R6) and the immutable profile bindings are never
			// dropped by a per-resource rollback: other descriptors and enrolled tenants depend on them.
			"rolebook_control_admission_bootstrap",
			"rolebook_control_control_receipt",
			"rolebook_control_descriptor_profile",
			"rolebook_control_group_edge",
			"rolebook_control_group_graph",
			"rolebook_control_group_node",
			"rolebook_control_group_repair",
			"rolebook_control_hierarchy_admission",
			"rolebook_control_hierarchy_authority_semantics_v1",
			"rolebook_control_hierarchy_inventory",
			"rolebook_control_hierarchy_link",
			"rolebook_control_hierarchy_tenant",
			"rolebook_control_hierarchy_verifier_progress",
			"rolebook_control_policy_issuer",
			"rolebook_control_principal_generation",
			"rolebook_control_tenant_writer_barrier",
			"rolebook_descriptor_hierarchy_binding",
			"rolebook_sharing_descriptor_binding",
		]);
		// The guard read the dropped tables, so it goes too; the other descriptor keeps its own.
		expect(
			await sqlAll(database, "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'"),
		).toEqual([
			// The hierarchy control's permanence and immutability triggers stay with their tables.
			{
				name: "rolebook_control_tenant_writer_barrier_refuse_delete",
				tbl_name: "rolebook_control_tenant_writer_barrier",
			},
			{
				name: "rolebook_control_hierarchy_admission_refuse_delete",
				tbl_name: "rolebook_control_hierarchy_admission",
			},
			{
				name: "rolebook_control_hierarchy_admission_issuer_immutable",
				tbl_name: "rolebook_control_hierarchy_admission",
			},
			{
				name: "rolebook_control_descriptor_profile_refuse_delete",
				tbl_name: "rolebook_control_descriptor_profile",
			},
			{
				name: "rolebook_control_descriptor_profile_refuse_update",
				tbl_name: "rolebook_control_descriptor_profile",
			},
			{
				name: "rolebook_control_policy_issuer_refuse_delete",
				tbl_name: "rolebook_control_policy_issuer",
			},
			{
				name: "rolebook_control_policy_issuer_refuse_update",
				tbl_name: "rolebook_control_policy_issuer",
			},
			{
				name: "rolebook_control_admission_bootstrap_refuse_delete",
				tbl_name: "rolebook_control_admission_bootstrap",
			},
			{
				name: "rolebook_control_admission_bootstrap_bind",
				tbl_name: "rolebook_control_admission_bootstrap",
			},
			{
				name: "rolebook_control_admission_bootstrap_digest_immutable",
				tbl_name: "rolebook_control_admission_bootstrap",
			},
			{
				name: "rolebook_control_control_receipt_refuse_update",
				tbl_name: "rolebook_control_control_receipt",
			},
			{
				name: "rolebook_descriptor_hierarchy_binding_refuse_delete",
				tbl_name: "rolebook_descriptor_hierarchy_binding",
			},
			{
				name: "rolebook_descriptor_hierarchy_binding_refuse_update",
				tbl_name: "rolebook_descriptor_hierarchy_binding",
			},
			{
				name: "rolebook_control_descriptor_profile_refuse_adoption",
				tbl_name: "rolebook_control_descriptor_profile",
			},
			{
				name: "rolebook_control_descriptor_profile_refuse_rebind",
				tbl_name: "rolebook_control_descriptor_profile",
			},
			{ name: "invoice_rolebook_key_guard", tbl_name: "invoice" },
			{ name: "invoice_rolebook_delete_cleanup", tbl_name: "invoice" },
		]);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('t', 'r', 'v1', 'private')",
		);
		await sqlRun(database, "UPDATE project SET workspace_id = 'u' WHERE id = 'r'");
		// The application revision column and the canonical key (here the primary key) remain.
		expect(await sqlAll(database, "SELECT name FROM pragma_table_info('project')")).toContainEqual({
			name: "rolebook_sharing_revision",
		});
		await applyResourceSharingMigrations(executor, resource);
		expect(await sqlAll(database, "SELECT event_id FROM project_rolebook_audit")).toEqual([
			{ event_id: "kept" },
		]);
	});

	test("never drops a canonical resource key the migration created", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		const executor = database;
		await applyResourceSharingMigrations(executor, resource);
		await applyResourceSharingRollbackMigrations(executor, resource, { dropAudit: true });
		expect(
			await sqlAll(
				database,
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project'",
			),
		).toEqual([{ name: "project_rolebook_owner_resource_key" }]);
		expect(await tables(database)).toEqual([
			"project",
			"rolebook_control_admission_bootstrap",
			"rolebook_control_control_receipt",
			"rolebook_control_descriptor_profile",
			"rolebook_control_group_edge",
			"rolebook_control_group_graph",
			"rolebook_control_group_node",
			"rolebook_control_group_repair",
			"rolebook_control_hierarchy_admission",
			"rolebook_control_hierarchy_authority_semantics_v1",
			"rolebook_control_hierarchy_inventory",
			"rolebook_control_hierarchy_link",
			"rolebook_control_hierarchy_tenant",
			"rolebook_control_hierarchy_verifier_progress",
			"rolebook_control_policy_issuer",
			"rolebook_control_principal_generation",
			"rolebook_control_tenant_writer_barrier",
			"rolebook_descriptor_hierarchy_binding",
			"rolebook_sharing_descriptor_binding",
		]);
	});

	test("drops audit history only when asked", async () => {
		const { database, executor } = await sharingDatabase();
		await applyResourceSharingMigrations(executor, resource);
		await applyResourceSharingRollbackMigrations(executor, resource, { dropAudit: true });
		expect(await tables(database)).not.toContain("project_rolebook_audit");
		expect(createResourceSharingRollbackMigrations(resource).map((step) => step.sql)).not.toContain(
			'DROP TABLE IF EXISTS main."project_rolebook_audit"',
		);
	});

	test("drops the main sharing tables, never a same-named TEMP table", async () => {
		const { database, executor } = await sharingDatabase();
		await applyResourceSharingMigrations(executor, resource);
		// An unqualified DROP TABLE resolves to temp first, so it would drop this table instead.
		await sqlRun(database, "CREATE TEMP TABLE project_rolebook_owner (marker TEXT)");
		await sqlRun(database, "INSERT INTO temp.project_rolebook_owner VALUES ('kept')");
		await applyResourceSharingRollbackMigrations(executor, resource);
		expect(await tables(database)).not.toContain("project_rolebook_owner");
		expect(await sqlAll(database, "SELECT marker FROM temp.project_rolebook_owner")).toEqual([
			{ marker: "kept" },
		]);
		expect(createResourceSharingRollbackMigrations(resource).map((step) => step.sql)).toContain(
			'DROP TABLE IF EXISTS main."project_rolebook_owner"',
		);
	});

	test("keeps rollback of an absent sharing family idempotent", async () => {
		const { database, executor } = await sharingDatabase();
		const before = await tables(database);
		await applyResourceSharingRollbackMigrations(executor, resource);
		expect(await tables(database)).toEqual(before);
		expect(createResourceSharingMigrations(resource).length).toBeGreaterThan(0);
	});
});
