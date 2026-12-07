import type { Database } from "bun:sqlite";
import { type RolebookPolicy } from "@rolebook/core";
import { planRoleTableImport, type ImportPlan } from "@rolebook/migrate";
import { Hono } from "hono";
import { createMigrationApplication, MigrationConflict } from "./sqlite-application.js";

export function createDocumentApplication(
	db: Database,
	tenant: string,
	initialPolicy: RolebookPolicy,
) {
	const store = createMigrationApplication(db, tenant, initialPolicy);
	db.exec(`
        CREATE TABLE IF NOT EXISTS roles (
            tenant TEXT NOT NULL, user_id TEXT NOT NULL, document_id TEXT NOT NULL, role TEXT NOT NULL,
            PRIMARY KEY (tenant, user_id, document_id, role)
        );
        CREATE TABLE IF NOT EXISTS documents (
            tenant TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (tenant, id)
        );
        CREATE TABLE IF NOT EXISTS exports (
            tenant TEXT NOT NULL, job_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (tenant, job_id)
        );`);

	function source(policy: RolebookPolicy) {
		const rows = db
			.query<{ user_id: string; document_id: string; role: string }, [string]>(
				"SELECT user_id, document_id, role FROM roles WHERE tenant = ? ORDER BY user_id, document_id, role",
			)
			.all(tenant);
		return {
			importId: "document-roles",
			policy,
			rows: rows.map((row) => ({
				subject: { type: "user", id: row.user_id },
				resource: { type: "document", id: row.document_id },
				role: row.role,
			})),
		};
	}
	function loadDocument(id: string) {
		return db
			.query<{ id: string; body: string; version: number }, [string, string]>(
				"SELECT id, body, version FROM documents WHERE tenant = ? AND id = ?",
			)
			.get(tenant, id);
	}
	function readDocument(user: string, id: string) {
		const row = loadDocument(id);
		return row && store.checkDocument(user, row.id, "read").allowed ? row : null;
	}
	return {
		store,
		plan: (policy: RolebookPolicy) => planRoleTableImport(source(policy)),
		commit(reviewed: ImportPlan, revision: number) {
			// Re-read legacy rows under the same writer lock as destination CAS and receipt creation.
			return db
				.transaction(() => store.apply(source(reviewed.policy), reviewed, revision))
				.immediate();
		},
		routes(authenticate: (request: Request) => { tenant: string; user: string } | undefined) {
			return new Hono().get("/documents/:id", (c) => {
				const session = authenticate(c.req.raw);
				if (!session || session.tenant !== tenant) return c.body(null, 403);
				const row = db.transaction(() => readDocument(session.user, c.req.param("id")))();
				return row ? c.text(row.body) : c.body(null, 404);
			});
		},
		// The trusted queue records the authenticated requester, never a cached authorization decision.
		runExport(job: { tenant: string; requester: string; document: string; id: string }) {
			if (job.tenant !== tenant) return false;
			return db
				.transaction(() => {
					const row = readDocument(job.requester, job.document);
					if (!row) return false;
					db.query("INSERT INTO exports VALUES (?, ?, ?)").run(tenant, job.id, row.body);
					return true;
				})
				.immediate();
		},
		updateDocument(
			user: string,
			id: string,
			body: string,
			expectedRevision: number,
			expectedVersion: number,
		) {
			return db
				.transaction(() => {
					const row = loadDocument(id);
					if (!row || !store.checkDocument(user, row.id, "write", expectedRevision).allowed)
						return false;
					const result = db
						.query(
							"UPDATE documents SET body = ?, version = version + 1 WHERE tenant = ? AND id = ? AND version = ?",
						)
						.run(body, tenant, row.id, expectedVersion);
					if (result.changes !== 1) throw new MigrationConflict("STALE");
					return true;
				})
				.immediate();
		},
	};
}
