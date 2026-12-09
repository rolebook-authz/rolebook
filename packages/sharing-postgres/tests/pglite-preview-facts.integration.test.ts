import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";

/**
 * `readCommandPreviewFacts` answers three different things: the stored-state facts, `null`
 * for a resource that is gone or has no sharing owner (changed evidence, which the preview
 * answers as `CONFLICT`), and `undefined` for evidence that cannot be established (a
 * malformed or duplicate row, or a driver result whose `rowCount` disagrees with its rows;
 * answered as `PREVIEW_UNAVAILABLE`).
 */

const tenantId = "workspace";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const projectId = "project";

/** When set, results for SQL mentioning this text report one more row than they carry. */
const corruptCountFor = { pattern: undefined as string | undefined };

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			const rowCount = result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0);
			return {
				rows: result.rows,
				rowCount:
					corruptCountFor.pattern && sql.includes(corruptCountFor.pattern)
						? rowCount + 1
						: rowCount,
			};
		},
		transaction,
	};
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("Nested transactions are not supported by the test executor");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

const resource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const;

async function setup(options: { readonly clockAt?: string } = {}) {
	corruptCountFor.pattern = undefined;
	const database = new PGlite();
	const executor = pgliteExecutor(database);
	await database.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
INSERT INTO app.project VALUES ('${tenantId}', '${projectId}', '1', 'private');`);
	for (const migration of createResourceSharingMigrations(resource)) {
		await database.exec(migration.sql);
	}
	const adapter = createPostgresSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
		...(options.clockAt ? { clock: { now: () => new Date(options.clockAt as string) } } : {}),
	});
	await adapter.initializeResource({
		tenantId,
		resourceId: projectId,
		owner,
		actor: owner,
		occurredAt: new Date("2025-01-01T00:00:00.000Z"),
	});
	const facts = () =>
		adapter.readCommandPreviewFacts?.({
			tenantId,
			resourceId: projectId,
			resourceVersion: "1",
			sharingRevision: "0",
			mutationKind: "changeRole",
			subject: viewer,
		});
	return { adapter, database, facts };
}

describe("PostgreSQL readCommandPreviewFacts evidence classes", () => {
	test("a healthy resource returns the stored-state facts", async () => {
		const { database, facts } = await setup();
		try {
			await expect(facts()).resolves.toMatchObject({
				resourceVersion: "1",
				membership: { stored: null, live: false },
			});
		} finally {
			await database.close();
		}
	});

	test("no sharing owner after delete and same-id reinsert is null, not undefined", async () => {
		const { database, facts } = await setup();
		try {
			await database.exec(`
DELETE FROM project_rolebook_owner WHERE tenant_id = '${tenantId}' AND resource_id = '${projectId}';
DELETE FROM app.project WHERE workspace_id = '${tenantId}' AND id = '${projectId}';
INSERT INTO app.project VALUES ('${tenantId}', '${projectId}', '1', 'private');`);
			await expect(facts()).resolves.toBeNull();
		} finally {
			await database.close();
		}
	});

	test("a malformed owner row is undefined, not null", async () => {
		const { database, facts } = await setup();
		try {
			await database.exec(
				`UPDATE project_rolebook_owner SET subject_id = '' WHERE tenant_id = '${tenantId}' AND resource_id = '${projectId}';`,
			);
			await expect(facts()).resolves.toBeUndefined();
		} finally {
			await database.close();
		}
	});

	test("duplicate owner rows are undefined, not null", async () => {
		const { database, facts } = await setup();
		try {
			// The shipped schema's primary key forbids duplicates; drop it to prove the read
			// still refuses duplicate evidence on a damaged database.
			await database.exec(`
DO $$ DECLARE c text; BEGIN
  SELECT conname INTO c FROM pg_constraint
  WHERE conrelid = 'project_rolebook_owner'::regclass AND contype = 'p';
  EXECUTE format('ALTER TABLE project_rolebook_owner DROP CONSTRAINT %I', c);
END $$;
INSERT INTO project_rolebook_owner SELECT * FROM project_rolebook_owner;`);
			await expect(facts()).resolves.toBeUndefined();
		} finally {
			await database.close();
		}
	});

	test("a rowCount that disagrees with its rows is undefined, never absent evidence", async () => {
		const { database, facts } = await setup();
		try {
			// The owner result claims a row it does not carry (or vice versa): `single` alone
			// would read it as "no owner" and the preview would call it a conflict.
			corruptCountFor.pattern = "project_rolebook_owner";
			await expect(facts()).resolves.toBeUndefined();
			// The membership result lying about its count must not read as a missing row.
			corruptCountFor.pattern = "project_rolebook_member";
			await expect(facts()).resolves.toBeUndefined();
			corruptCountFor.pattern = undefined;
			await expect(facts()).resolves.toMatchObject({ resourceVersion: "1" });
		} finally {
			corruptCountFor.pattern = undefined;
			await database.close();
		}
	});

	test("a resource result whose rowCount disagrees with its rows is undefined", async () => {
		const { database, facts } = await setup();
		try {
			// The resource row itself is evidence: a count-inconsistent driver result must
			// not yield usable facts built on the first row, nor read as an absent resource.
			corruptCountFor.pattern = 'FROM "app"."project"';
			await expect(facts()).resolves.toBeUndefined();
			corruptCountFor.pattern = undefined;
			await expect(facts()).resolves.toMatchObject({ resourceVersion: "1" });
		} finally {
			corruptCountFor.pattern = undefined;
			await database.close();
		}
	});

	test("a proposed expiry is judged in SQL at the adapter clock, boundary included", async () => {
		const { adapter, database } = await setup({ clockAt: "2025-01-01T00:00:00.000Z" });
		try {
			const at = (proposedExpiresAt: Date) =>
				adapter.readCommandPreviewFacts?.({
					tenantId,
					resourceId: projectId,
					resourceVersion: "1",
					sharingRevision: "0",
					mutationKind: "grantRole",
					subject: viewer,
					proposedExpiresAt,
				});
			await expect(at(new Date("2025-01-01T00:00:00.000Z"))).resolves.toMatchObject({
				proposedExpiryLive: false,
			});
			await expect(at(new Date("2025-01-01T00:00:00.001Z"))).resolves.toMatchObject({
				proposedExpiryLive: true,
			});
		} finally {
			await database.close();
		}
	});
});
