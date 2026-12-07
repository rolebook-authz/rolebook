import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import { exerciseImport } from "../../sharing/tests/import-contract.js";
import {
	createResourceSharingMigrations,
	createPostgresSharingAdapter,
	importSharingResourcesInTransaction,
	rollbackSharingImportInTransaction,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";
test.skipIf(!postgresTestUrl)(
	"reviewed import and rollback run under serializable isolation",
	async () => {
		const schema = `imp_${crypto.randomUUID().replaceAll("-", "")}`;
		const pool = new Pool({
			connectionString: postgresTestUrl,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		try {
			await pool.query(
				`CREATE SCHEMA ${schema}; CREATE TABLE document(tenant text NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(tenant,id)); INSERT INTO document VALUES ('org','book','1'),('org','other','1')`,
			);
			const resource = {
				resourceType: "document",
				table: "document",
				tenantColumn: "tenant",
				idColumn: "id",
				resourceVersionColumn: "version",
				hierarchyControl: { schema },
				sharingTablePrefix: "doc",
				resourceFromRow: (r: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "document", id: String(r.id) }, []),
			};
			for (const step of createResourceSharingMigrations(resource)) await pool.query(step.sql);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource,
				fencePolicy: async ({ expectedPolicy }) =>
					expectedPolicy.generation === "1" && expectedPolicy.tenantRolesRevision === "0"
						? true
						: "policy_generation_changed",
				async lockEligibleSubjects({ executor: tx, subjects }) {
					expect(
						(await tx.query("SHOW transaction_isolation")).rows[0]?.transaction_isolation,
					).toBe("serializable");

					return subjects.every((s) => s.id !== "ineligible");
				},
			});
			await exerciseImport(
				(cmd, fence) => importSharingResourcesInTransaction(adapter, cmd, fence),
				(cmd, fence) => rollbackSharingImportInTransaction(adapter, cmd, fence),
				async (n) => {
					await pool.query("UPDATE document SET rolebook_sharing_revision=$1", [n]);
				},
			);
			const events = (
				await pool.query(
					"SELECT action,subject_id,source,actor_id,plan_digest FROM doc_rolebook_audit WHERE resource_id='book' ORDER BY action",
				)
			).rows;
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
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await pool.end();
		}
	},
);
