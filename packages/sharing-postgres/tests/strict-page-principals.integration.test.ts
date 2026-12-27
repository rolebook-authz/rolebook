/**
 * Strict hydration checks every returned membership against the principals the page asked for: a
 * known (type, id) pair, at most once per resource. PostgreSQL runs every statement; the refusal
 * cases change only the membership rows on their way back.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import { postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { postgresHierarchySession } from "../src/hierarchy-store.js";
import {
	createPgExecutor,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type SqlRow,
} from "../src/index.js";
import { readQueryAccessBatchInTransaction } from "../src/reads.js";
import type { PostgresAdapterContext } from "../src/statements.js";
import { postgresTestUrl } from "./postgres-gate.js";

const RESOURCES = 200;
const tenantId = "tenant_a";
const actor: ResourceRef = { type: "user", id: "alice" };
const UNAVAILABLE = { code: "CONSISTENCY_UNAVAILABLE", reason: "dependency_unavailable" };
type Rows = readonly SqlRow[];

/** The actor, then groups whose IDs repeat under two types. */
function principals(count: number): readonly ResourceRef[] {
	return Array.from({ length: count }, (_, index) =>
		index === 0
			? actor
			: { type: index % 2 === 0 ? "team" : "unit", id: `g${Math.floor((index - 1) / 2)}` },
	);
}

const server = postgresTestUrl ? describe : describe.skip;

server("PostgreSQL strict page principal evidence", () => {
	const schema = `page_principals_${crypto.randomUUID().replaceAll("-", "")}`;
	const members = `"${schema}".project_rolebook_member`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 2,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool);
	let context: PostgresAdapterContext;
	let ids: readonly string[];

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		await pool.query(`CREATE TABLE project (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
		const resource: PostgresResourceDescriptor = {
			resourceType: "project",
			table: [schema, "project"],
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }, [], {}),
		};
		for (const migration of createResourceSharingMigrations(resource))
			await pool.query(migration.sql);
		await pool.query(
			"INSERT INTO project SELECT $1, 'r' || lpad(n::text, 3, '0'), '1' FROM generate_series(1, $2) AS n",
			[tenantId, RESOURCES],
		);
		await pool.query(
			`INSERT INTO project_rolebook_owner
  (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT workspace_id, id, 'user', 'owner', now(), 'user', 'owner' FROM project`,
		);
		context = getPostgresAdapterAuthority(
			createPostgresSharingAdapter({ executor, resource, lockEligibleSubjects: async () => true }),
		);
		ids = (await pool.query("SELECT id FROM project ORDER BY id")).rows.map((row) => row.id);
	}, 60_000);
	beforeEach(async () => {
		await pool.query(`DELETE FROM ${members}`);
	});
	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 60_000);

	/** Grants to `granted`, on every resource or on the resources whose turn it is. */
	const grant = (granted: readonly ResourceRef[], density: "dense" | "sparse" = "dense") =>
		pool.query(
			`INSERT INTO ${members}
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
SELECT $1, resource.id, subject.type, subject.id, 'role' || subject.position, now(), 'user', 'owner'
FROM unnest($2::text[]) WITH ORDINALITY AS resource(id, position)
CROSS JOIN unnest($3::text[], $4::text[]) WITH ORDINALITY AS subject(type, id, position)
WHERE $5 OR (resource.position % 5 = 0 AND subject.position = 1 + resource.position / 5 % cardinality($3))`,
			[
				tenantId,
				ids,
				granted.map((item) => item.type),
				granted.map((item) => item.id),
				density === "dense",
			],
		);

	const hydrate = (
		requested: readonly ResourceRef[],
		change: (rows: Rows) => Rows = (rows) => rows,
		using: PostgresAdapterContext = context,
	) =>
		executor.transaction({ isolationLevel: "serializable" }, (tx) => {
			const observed: ParameterizedSqlExecutor = {
				...tx,
				async query<TRow extends SqlRow = SqlRow>(
					sql: string,
					values?: Parameters<ParameterizedSqlExecutor["query"]>[1],
				) {
					const result = await tx.query<TRow>(sql, values);
					return sql.includes(` FROM ${context.memberTable} AS membership `)
						? { ...result, rows: change(result.rows) as readonly TRow[] }
						: result;
				},
			};
			return readQueryAccessBatchInTransaction(using, observed, {
				tenantId,
				resourceIds: ids,
				principals: requested,
				evaluatedAt: new Date().toISOString(),
			});
		});

	const refused = async (page: Promise<unknown>) =>
		expect(await page.catch((error: unknown) => error)).toMatchObject(UNAVAILABLE);

	for (const count of [1, 8, 65])
		for (const density of ["dense", "sparse"] as const)
			test(`${density} memberships of ${count} principals hydrate in SQL order`, async () => {
				const requested = principals(count);
				await grant(requested, density);
				// Another principal's grants are never part of the page.
				await grant([{ type: "team", id: "unrelated" }]);
				const stored = await pool.query(
					`SELECT resource_id, subject_type, subject_id, role FROM ${members}
WHERE subject_id <> 'unrelated' ORDER BY resource_id, subject_type, subject_id`,
				);
				expect(stored.rows).toHaveLength(density === "dense" ? RESOURCES * count : RESOURCES / 5);
				const states = await hydrate(requested);
				expect(states.map((state) => state.resourceId)).toEqual([...ids]);
				expect(
					states.flatMap((state) =>
						state.memberships.map((item) => ({
							resource_id: state.resourceId,
							subject_type: item.subject.type,
							subject_id: item.subject.id,
							role: item.role,
						})),
					),
				).toEqual(stored.rows);
				for (const { memberships } of states) {
					expect(Object.isFrozen(memberships)).toBe(true);
					expect(memberships.every((item) => Object.isFrozen(item))).toBe(true);
				}

				// The last row, so every earlier one has been accepted.
				const last = (rows: Rows) => rows.at(-1) as SqlRow;
				const faults: Record<string, (rows: Rows) => Rows> = {
					"repeated pair": (rows) => [...rows, { ...last(rows), role: "other" }],
					"unrequested type": (rows) => [...rows, { ...last(rows), subject_type: "robot" }],
					"unrequested ID": (rows) => [...rows, { ...last(rows), subject_id: "unrelated" }],
					"foreign tenant": (rows) => [...rows.slice(0, -1), { ...last(rows), tenant_id: "other" }],
					"unrequested resource": (rows) => [...rows, { ...last(rows), resource_id: "r999" }],
					"non-string resource": (rows) => [...rows, { ...last(rows), resource_id: 7 }],
					"undecodable role": (rows) => [...rows.slice(0, -1), { ...last(rows), role: null }],
				};
				for (const fault of Object.values(faults)) await refused(hydrate(requested, fault));
			}, 60_000);

	test("pairs that differ only by type, case or separator stay distinct", async () => {
		const requested = [
			actor,
			{ type: "team", id: "g1" },
			{ type: "unit", id: "g1" },
			{ type: "team", id: "G1" },
			{ type: "team:a", id: "b" },
			{ type: "team", id: "a:b" },
			{ type: "__proto__", id: "constructor" },
		];
		await grant(requested);
		const states = await hydrate(requested);
		for (const state of states) {
			expect(state.memberships).toHaveLength(requested.length);
			expect(new Set(state.memberships.map((item) => item.role)).size).toBe(requested.length);
		}
		// Without one of the pair, its row is not the other's.
		for (const omitted of requested.slice(1)) {
			const others = requested.filter((item) => item !== omitted);
			await refused(
				hydrate(others, (rows) => [
					...rows,
					{ ...rows.at(-1), subject_type: omitted.type, subject_id: omitted.id },
				]),
			);
		}
	}, 60_000);

	test("groups the page reaches through nested teams are accepted, and no others", async () => {
		const child = { type: "team", id: "child" };
		const parent = { type: "team", id: "parent" };
		const directory = {
			async readDirectTeams({ subject }: { readonly subject: ResourceRef }) {
				return subject.id === actor.id ? [child] : [];
			},
			async readEndpoint() {
				return { present: true as const, incarnation: "1" };
			},
		};
		const tables = context.writerBarrier;
		if (!tables) throw new Error("control tables");
		const nested = {
			...context,
			groupSubjectTypes: new Set(["team"]),
			options: {
				...context.options,
				groupGraph: { teamType: "team", identityStability: "registry_incarnation", directory },
			},
		} as unknown as PostgresAdapterContext;
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await postgresHierarchySession(tx, tables).ensureBarrier(tenantId, "exclusive");
			const profile = {
				tenantId,
				profileId: tables.profileId,
				groupType: "team",
				identityStability: "registry_incarnation" as const,
			};
			const store = postgresGroupGraphStore(tx, tables, profile);
			await applyGroupGraphActivation(
				{
					store,
					profile,
					held: { barrier: "exclusive", graph: "exclusive", authorizedAction: "activate" },
				},
				{
					bootstrapDescriptor: `sha256:${"ab".repeat(32)}`,
					control: {
						bootstrapType: "tenant_admin",
						bootstrapId: "admin",
						bootstrapIncarnation: "1",
						policyStoreId: "store",
						controlBindingId: "control-binding",
						normalBindingId: "graph-binding",
						configurationId: `sha256:${"cd".repeat(32)}`,
					},
				},
			);
			await applyGroupGraphLink(
				{
					store,
					profile,
					held: { barrier: "shared", graph: "exclusive", authorizedAction: "link" },
					registry: directory,
				},
				child,
				parent,
			);
		});
		await grant([actor, child, parent, { type: "team", id: "stranger" }]);
		// Only the actor is requested; the stored lineage adds its teams.
		const states = await hydrate([actor], undefined, nested);
		for (const state of states)
			expect(state.memberships.map((item) => item.subject)).toEqual([child, parent, actor]);
		for (const subject_id of ["stranger", "parent"])
			await refused(
				hydrate(
					[actor],
					(rows) => [...rows, { ...rows.at(-1), subject_type: "team", subject_id }],
					nested,
				),
			);
	}, 60_000);
});
