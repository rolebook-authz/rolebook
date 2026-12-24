/** A static Sharing instance over a SQLite file of its own, with any resource types and journal. */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedResource } from "@rolebook/core";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { createMemoryConnectorStateStore } from "../src/index.js";
import {
	type AuditWorld,
	createTap,
	insertSqlite,
	resourceConfiguration,
	staticSharing,
	type StoredRow,
	type Tap,
	tapped,
} from "./audit-read-fixture.js";
import { ENVIRONMENT } from "./fixture.js";

export interface FileWorld extends AuditWorld {
	readonly path: string;
	readonly tap: Tap;
	insertInto(type: string, rows: readonly StoredRow[]): void;
}

export async function openFileWorld(
	options: { readonly types?: readonly string[]; readonly rollbackJournal?: boolean } = {},
): Promise<FileWorld> {
	const { types = ["project"], rollbackJournal = false } = options;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-audit-read-"));
	const path = join(directory, "app.sqlite");
	const setup = createBunSqliteExecutor(path);
	const descriptions = types.map((type) => ({
		resourceType: type,
		table: type,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow: (stored: Readonly<Record<string, unknown>>) =>
			trustedResource({ type, id: String(stored.id) }, [
				{ type: "workspace", id: String(stored.workspace_id) },
			]),
	}));
	for (const resource of descriptions) {
		await setup.query(
			`CREATE TABLE ${resource.table} (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`,
		);
		await applyResourceSharingMigrations(setup, resource);
	}
	await setup.close();
	const connect = () => {
		const db = new Database(path);
		// Migrations need WAL; the reader does not, and the path form would switch the file back.
		db.exec(`PRAGMA busy_timeout = 0; PRAGMA journal_mode = ${rollbackJournal ? "DELETE" : "WAL"}`);
		return db;
	};
	const own = createBunSqliteExecutor(connect);
	const tap = createTap();
	const executor = tapped(own, tap);
	const resources = Object.fromEntries(
		descriptions.map((resource) => [
			resource.resourceType,
			resourceConfiguration(
				createSqliteSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: async () => true,
				}),
				resource.resourceType,
			),
		]),
	);
	const db = connect();
	const insertInto = (type: string, rows: readonly StoredRow[]) =>
		insertSqlite(db, rows, `${type}_rolebook_audit`);
	return {
		sharing: staticSharing(resources),
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		path,
		tap,
		insertInto,
		insert: async (rows) => insertInto("project", rows),
		async close() {
			await own.close();
			db.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
