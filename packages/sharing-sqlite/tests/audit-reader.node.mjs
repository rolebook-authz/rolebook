// The internal audit reader on Node, through the built adapter: node:sqlite, better-sqlite3 and
// libSQL read and bind text their own way, which audit-reader.integration.test.ts checks under Bun.
// Needs a build (`bun run build && bun run test:node`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createClient } from "@libsql/client";
import { trustedResource } from "@rolebook/core";
import {
	isUnsupportedAuditStore,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../dist/bun.js";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../dist/index.js";
import { createLibsqlExecutor } from "../dist/libsql.js";
import { betterSqliteHandle, nodeSqliteHandle } from "./fixtures/executor-ownership.mjs";

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3");

const EXECUTORS = {
	"node:sqlite": (file) => createBunSqliteExecutor(() => nodeSqliteHandle(new DatabaseSync(file))),
	"better-sqlite3": (file) =>
		createBunSqliteExecutor(() => betterSqliteHandle(new BetterSqlite(file, { timeout: 0 }))),
	libSQL: (file) => createLibsqlExecutor(() => createClient({ url: `file:${file}` })),
};

const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
};

/** SQL for exactly these bytes as text, whatever the driver does to a bound string. */
const text = (value) => `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`;

for (const [name, open] of Object.entries(EXECUTORS))
	test(`${name} on Node ${process.version}: whole IDs, in byte order, in both directions`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-audit-reader-"));
		const file = join(directory, "app.db");
		const setup = new DatabaseSync(file);
		setup.exec("PRAGMA journal_mode = WAL");
		setup.close();
		const executor = open(file);
		try {
			await executor.query(
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			await applyResourceSharingMigrations(executor, resource);
			const tenants = ["tenant", "tenant\0a", "\uFEFFtenant", "te\u0301nant"];
			const ids = [
				"cafe\u0301",
				"caf\u00e9",
				"project",
				"project\0a",
				"\uFEFFproject",
				"\u{1F600}",
			];
			for (const tenant of tenants)
				for (const id of ids)
					await executor.query(
						`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
VALUES (${text(id)}, ${text(tenant)}, ${text(id)}, 'user', ${text(tenant)}, 'resource.initialized', 1767323045123, 'key')`,
					);
			const reader = sharingAuditReader(
				createSqliteSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: async () => true,
				}),
			);
			for (const tenantId of tenants)
				for (const order of ["asc", "desc"]) {
					const input = {
						tenantId,
						resourceType: "project",
						range: { from: "2026-01-02T03:04:05.122001Z", to: "2026-01-02T03:04:05.123001Z" },
						order,
						limit: 1,
					};
					const read = [];
					for (let after = {}; ;) {
						const page = await reader.read({ ...input, ...after });
						for (const { position, event } of page.rows) {
							assert.equal(position.occurredAt, "2026-01-02T03:04:05.123000Z");
							assert.equal(position.eventId, event.resourceId);
							assert.equal(event.actor.id, tenantId);
							read.push(event.resourceId);
						}
						if (page.exhausted) break;
						after = { after: page.next };
					}
					assert.deepEqual(read, order === "asc" ? ids : ids.toReversed());
					for (const resourceId of ids) {
						const page = await reader.read({ ...input, resourceId });
						assert.deepEqual(
							page.rows.map((row) => row.event.resourceId),
							[resourceId],
						);
					}
				}
		} finally {
			await executor.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

for (const [name, open] of Object.entries(EXECUTORS))
	test(`${name} on Node ${process.version}: a UTF-16 database is refused with the mark`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-audit-reader-"));
		const file = join(directory, "app.db");
		const setup = new DatabaseSync(file);
		setup.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE fixed (id)");
		setup.close();
		const executor = open(file);
		try {
			const reader = sharingAuditReader(
				createSqliteSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: async () => true,
				}),
			);
			await assert.rejects(
				reader.read({
					tenantId: "tenant",
					resourceType: "project",
					range: { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" },
					order: "asc",
					limit: 1,
				}),
				(error) => {
					assert.equal(error.message, "The Sharing audit reader requires a UTF-8 SQLite database");
					assert.equal(isUnsupportedAuditStore(error), true);
					return true;
				},
			);
		} finally {
			await executor.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});
