import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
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

const database = new PGlite();
const executor = pgliteExecutor(database);
const adapter = createPostgresSharingAdapter({
	executor,
	resource,
	lockEligibleSubjects: async () => true,
});

afterAll(async () => {
	await database.close();
});

async function candidateIds(input: {
	readonly includeAllTenantResources?: boolean;
	readonly resourceIds?: readonly string[];
	readonly memberRoles?: readonly string[];
	readonly limit?: number;
	readonly cursor?: string;
}): Promise<readonly string[]> {
	const page = await adapter.listCandidates({
		tenantId: "workspace-a",
		principals: [{ type: "user", id: "member" }],
		includeAllTenantResources: input.includeAllTenantResources ?? false,
		resourceIds: input.resourceIds ?? [],
		limit: input.limit ?? 100,
		...(input.memberRoles === undefined ? {} : { memberRoles: input.memberRoles }),
		...(input.cursor === undefined ? {} : { cursor: input.cursor }),
	});
	return page.candidates.map((candidate) => candidate.resourceId);
}

describe("PostgreSQL listing pre-filter", () => {
	beforeAll(async () => {
		await database.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
`);
		for (const migration of createResourceSharingMigrations(resource)) {
			await database.exec(migration.sql);
		}
		await database.exec(`
INSERT INTO app.project (workspace_id, id, version, visibility) VALUES
  ('workspace-a','p1','1','private'), ('workspace-a','p2','1','private'),
  ('workspace-a','p3','1','private'), ('workspace-a','p4','1','private'),
  ('workspace-a','p5','1','private'), ('workspace-a','p6','1','private'),
  ('workspace-a','p7','1','private');
INSERT INTO "project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES
  ('workspace-a','p1','user','owner','2025-01-01T00:00:00Z','user','owner'),
  ('workspace-a','p2','user','owner','2025-01-01T00:00:00Z','user','owner'),
  ('workspace-a','p3','user','owner','2025-01-01T00:00:00Z','user','owner'),
  ('workspace-a','p4','user','owner','2025-01-01T00:00:00Z','user','owner'),
  ('workspace-a','p5','user','member','2025-01-01T00:00:00Z','user','owner'),
  ('workspace-a','p7','user','owner','2025-01-01T00:00:00Z','user','owner');
INSERT INTO "project_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES
  ('workspace-a','p1','user','member','viewer','2025-01-01T00:00:00Z','user','owner',NULL),
  ('workspace-a','p2','user','member','editor','2025-01-01T00:00:00Z','user','owner',NULL),
  ('workspace-a','p3','user','member','editor','2025-01-01T00:00:00Z','user','owner','2000-01-01T00:00:00Z'),
  ('workspace-a','p4','user','member','editor','2025-01-01T00:00:00Z','user','owner','2999-01-01T00:00:00Z'),
  ('workspace-a','p7','user','member','ghost','2025-01-01T00:00:00Z','user','owner',NULL);
`);
	});

	test("Q1 keeps expired memberships when memberRoles is omitted", async () => {
		expect(await candidateIds({})).toEqual(["p1", "p2", "p3", "p4", "p5", "p7"]);
	});

	test("Q2 keeps editor memberships and owned rows", async () => {
		expect(await candidateIds({ memberRoles: ["editor"] })).toEqual(["p2", "p3", "p4", "p5"]);
	});

	test("Q3 with an empty memberRoles list keeps owned rows only", async () => {
		expect(await candidateIds({ memberRoles: [] })).toEqual(["p5"]);
	});

	// p6 is an application row Sharing never initialized (no owner row): not a Sharing resource,
	// so a hint for it names no candidate (ROLEBOOK-33). An initialized hinted resource still joins.
	test("Q4 still unions resource id hints for initialized resources only", async () => {
		expect(await candidateIds({ memberRoles: ["editor"], resourceIds: ["p6", "p1"] })).toEqual([
			"p1",
			"p2",
			"p3",
			"p4",
			"p5",
		]);
	});

	test("Q5 ignores memberRoles on the tenant-wide path and drops unowned rows", async () => {
		expect(
			await candidateIds({ includeAllTenantResources: true, memberRoles: ["editor"] }),
		).toEqual(["p1", "p2", "p3", "p4", "p5", "p7"]);
	});

	test("Q6 pages the editor filter in order", async () => {
		const ids: string[] = [];
		let cursor: string | undefined;
		for (let calls = 0; calls < 20; calls += 1) {
			const page = await adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: false,
				resourceIds: [],
				memberRoles: ["editor"],
				limit: 1,
				...(cursor === undefined ? {} : { cursor }),
			});
			ids.push(...page.candidates.map((candidate) => candidate.resourceId));
			if (page.exhausted) break;
			if (page.nextCursor === undefined) throw new Error("a non-exhausted page must continue");
			cursor = page.nextCursor;
		}
		expect(ids).toEqual(["p2", "p3", "p4", "p5"]);
	});

	test("Q7 hydration still drops an expired membership", async () => {
		const snapshots = await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p3"],
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			requestingPrincipals: [{ type: "user", id: "member" }],
		});
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.memberships).toHaveLength(0);
	});
});
