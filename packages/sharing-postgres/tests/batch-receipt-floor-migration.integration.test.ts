import { afterAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createHierarchyControlMigrations } from "../src/hierarchy-store.js";

const databases: PGlite[] = [];

afterAll(async () => {
	await Promise.all(databases.map((database) => database.close()));
});

test("an existing admission row defaults to floor 2 and a second upgrade does not change it", async () => {
	const profile = { schema: "app", prefix: "rolebook_control" } as const;
	const tables = hierarchyControlTables(profile);
	const floor = createHierarchyControlMigrations(profile).find((step) =>
		step.name.endsWith(":batch-receipt-floor"),
	);
	if (!floor) throw new Error("missing batch receipt floor migration");
	const database = new PGlite();
	databases.push(database);
	const barrier = `"${profile.schema}"."${tables.names.barrier}"`;
	const admission = `"${profile.schema}"."${tables.names.admission}"`;
	await database.exec(`CREATE SCHEMA ${profile.schema};
CREATE TABLE ${barrier} (tenant_id text PRIMARY KEY);
CREATE TABLE ${admission} (
  tenant_id text PRIMARY KEY REFERENCES ${barrier} (tenant_id),
  state text NOT NULL,
  resumes_state text,
  lifecycle_generation bigint NOT NULL,
  authority_epoch text NOT NULL,
  protocol_floor integer NOT NULL,
  configuration_generation text NOT NULL,
  policy_generation bigint NOT NULL,
  tenant_roles_revision bigint NOT NULL,
  enrolled_types text NOT NULL,
  inheriting_types text NOT NULL,
  bootstrap_type text NOT NULL,
  bootstrap_id text NOT NULL,
  bootstrap_incarnation text NOT NULL,
  membership_revision bigint NOT NULL,
  receipt_digest text,
  quarantine_type text,
  quarantine_id text,
  quarantine_reason text,
  policy_store_id text,
  policy_control_profile_id text,
  policy_active_digest text,
  policy_catalog_generation bigint,
  bootstrap_descriptor_digest text,
  receipt_bootstrap_digest text
);
INSERT INTO ${barrier} (tenant_id) VALUES ('t1');
INSERT INTO ${admission} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor,
  configuration_generation, policy_generation, tenant_roles_revision, enrolled_types,
  inheriting_types, bootstrap_type, bootstrap_id, bootstrap_incarnation, membership_revision
) VALUES ('t1', 'active', 1, 'epoch', 1, '1', 1, 1, '[]', '[]', 'tenant_admin', 'admin', '1', 0);`);
	await database.exec(floor.sql);
	await database.exec(floor.sql);
	const row = (
		await database.query<{ protected_batch_receipt_floor: number }>(
			`SELECT protected_batch_receipt_floor FROM ${admission} WHERE tenant_id = 't1'`,
		)
	).rows[0];
	expect(row?.protected_batch_receipt_floor).toBe(2);
});
