import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { exerciseImport } from "../../sharing/tests/import-contract.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	importSharingResourcesInTransaction,
	rollbackSharingImportInTransaction,
} from "../src/index.js";
import { memoryExecutor, sqlAll, sqlExec, sqlRun } from "./support.js";
test("reviewed import and rollback use one immediate transaction per resource", async () => {
	const db = memoryExecutor();
	const executor = db;
	await sqlExec(
		db,
		"CREATE TABLE document(tenant TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(tenant,id)); INSERT INTO document VALUES ('org','book','1'),('org','other','1')",
	);
	const resource = {
		resourceType: "document",
		table: "document",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		resourceFromRow: (r: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(r.id) }, []),
	};
	await applyResourceSharingMigrations(executor, resource);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		fencePolicy: async ({ expectedPolicy }) =>
			expectedPolicy.generation === "1" && expectedPolicy.tenantRolesRevision === "0"
				? true
				: "policy_generation_changed",
		async lockEligibleSubjects({ subjects }) {
			return subjects.every((s) => s.id !== "ineligible");
		},
	});
	await exerciseImport(
		(cmd, fence) => importSharingResourcesInTransaction(adapter, cmd, fence),
		(cmd, fence) => rollbackSharingImportInTransaction(adapter, cmd, fence),
		async (n) => {
			await sqlRun(db, "UPDATE document SET rolebook_sharing_revision=?", n);
		},
	);
	const events = await sqlAll(
		db,
		"SELECT action,subject_id,source,actor_id,plan_digest FROM doc_rolebook_audit WHERE resource_id='book' ORDER BY action",
	);
	expect(events).toEqual([
		{
			action: "member.granted",
			subject_id: "reader",
			source: "import",
			actor_id: "operator",
			plan_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		},
		{
			action: "member.revoked",
			subject_id: "reader",
			source: "import_rollback",
			actor_id: "operator",
			plan_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		},
		{
			action: "resource.deleted",
			subject_id: "owner",
			source: "import_rollback",
			actor_id: "operator",
			plan_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		},
		{
			action: "resource.initialized",
			subject_id: "owner",
			source: "import",
			actor_id: "operator",
			plan_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		},
	]);
	await sqlExec(db, "ALTER TABLE doc_rolebook_import_receipt RENAME COLUMN digest TO broken");
	await expect(applyResourceSharingMigrations(executor, resource)).rejects.toThrow();
});
