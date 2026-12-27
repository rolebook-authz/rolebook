/**
 * How `writeTenantRoleSet` reads a tenant's stored roles on PostgreSQL: one query for a tenant within
 * the record limit, the same refusals in the same order whatever is stored, and nothing written by a
 * refused or failed set.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
	isPolicyStoreRowError,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_POLICY_COUNTER,
	type PolicyAuditEvent,
	type TenantRoleSetWrite,
} from "@rolebook/sharing";
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPostgresPolicyStore,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { pgliteExecutor } from "./policy-postgres-harness.js";

type Label = `custom:${string}`;
type Ref = readonly [resourceType: string, name: Label];

const actor = { type: "user", id: "owner" } as const;
const now = new Date("2025-01-01T00:00:00.000Z");
const LIVE = MAX_CUSTOM_ROLES_PER_TENANT;
const RECORDS = MAX_CUSTOM_ROLE_RECORDS_PER_TENANT;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

const label = (prefix: string, index: number): Label =>
	`custom:${prefix}${String(index).padStart(3, "0")}`;
const project = (...names: Label[]): Ref[] => names.map((name) => ["project", name]);
const range = (prefix: string, length: number): Ref[] =>
	Array.from({ length }, (_, index) => ["project", label(prefix, index)]);

let writes = 0;
function roleSet(input: {
	readonly tenantId?: string;
	readonly define?: readonly Ref[];
	readonly remove?: readonly Ref[];
	readonly revision: string;
	readonly generation?: string;
}): TenantRoleSetWrite {
	const { tenantId = "tenant_a", define = [], remove = [] } = input;
	const id = `set-${++writes}`;
	const event =
		(action: PolicyAuditEvent["action"], prefix: string) =>
		([resourceType, roleName]: Ref, index: number): PolicyAuditEvent => ({
			id: `${id}-${prefix}-${index}`,
			tenantId,
			action,
			resourceType,
			roleName,
			actor,
			occurredAt: now,
		});
	return {
		tenantId,
		define: define.map(([resourceType, name]) => ({
			tenantId,
			resourceType,
			name,
			template: "viewer",
			rules: "[]",
			createdAt: now,
			createdBy: actor,
			updatedAt: now,
			updatedBy: actor,
		})),
		remove: remove.map(([resourceType, name]) => ({ resourceType, name })),
		expectedRevision: input.revision,
		expectedGeneration: input.generation ?? "0",
		removedAt: now,
		removedBy: actor,
		audit: [
			...define.map(event("custom_role.defined", "d")),
			...remove.map(event("custom_role.deleted", "r")),
		],
	};
}

type Rows = readonly SqlRow[];

/** A migrated store whose transactions are recorded, and may have a statement changed or failed. */
async function openStore() {
	const database = new PGlite();
	cleanup.push(() => database.close());
	for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
	const inner = pgliteExecutor(database);
	const statements: string[] = [];
	const hooks: {
		/** Replaces the rows a query on the role table answers. */
		rows?: ((sql: string, rows: Rows) => Rows) | undefined;
		/** Throws in place of a statement. */
		before?: ((sql: string) => void) | undefined;
	} = {};
	const recorded: ParameterizedSqlExecutor = {
		query: (sql, values) => inner.query(sql, values),
		transaction: (options, operation) =>
			inner.transaction(options, (transaction) =>
				operation(
					asSerializablePostgresTransaction({
						async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
							hooks.before?.(sql);
							statements.push(sql);
							const result = await transaction.query<TRow>(sql, values);
							if (!hooks.rows || !ROLE_QUERY.test(sql)) return result;
							return { ...result, rows: hooks.rows(sql, result.rows) as readonly TRow[] };
						},
						transaction: transaction.transaction.bind(transaction),
					}),
				),
			),
	};
	const store = createPostgresPolicyStore({ executor: recorded });
	const write = store.writeTenantRoleSet;
	if (!write) throw new Error("the PostgreSQL store implements writeTenantRoleSet");
	return {
		store,
		hooks,
		set: (input: Parameters<typeof roleSet>[0]) => write.call(store, roleSet(input)),
		/** The queries one set makes on the role table itself, not on its revision table. */
		async roleQueries(input: Parameters<typeof roleSet>[0]) {
			statements.length = 0;
			const result = await write.call(store, roleSet(input));
			return { result, queries: statements.filter((sql) => ROLE_QUERY.test(sql)) };
		},
		/** Stores rows directly, as something other than this store could. */
		async insertRoles(roles: readonly Ref[], deleted: boolean, tenantId = "tenant_a") {
			for (const [resourceType, name] of roles) {
				await inner.query(
					`INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id, deleted_at
) VALUES ($1, $2, $3, 'viewer', '[]', 1, $4, 'user', 'owner', $4, 'user', 'owner', $5)`,
					[tenantId, resourceType, name, now, deleted ? now : null],
				);
			}
		},
		async setRevision(revision: string, tenantId = "tenant_a") {
			await inner.query(
				`INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('${tenantId}', ${revision})
ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision`,
			);
		},
		/** Every row a role set can write. */
		async stored() {
			const tables = [
				"rolebook_tenant_role ORDER BY tenant_id, resource_type, name",
				"rolebook_tenant_role_revision ORDER BY tenant_id",
				"rolebook_policy_audit ORDER BY event_id",
			];
			const rows: Rows[] = [];
			for (const table of tables) rows.push((await inner.query(`SELECT * FROM ${table}`)).rows);
			return rows;
		},
	};
}

const ROLE_QUERY = /^SELECT\b[\s\S]*\bFROM \S*rolebook_tenant_role"/;

describe("PostgreSQL writeTenantRoleSet queries", () => {
	test("replacing every live role reads the role table once", async () => {
		const { set, roleQueries } = await openStore();
		expect(await set({ define: range("a", LIVE), revision: "0" })).toMatchObject({
			status: "applied",
		});
		const { result, queries } = await roleQueries({
			define: range("b", LIVE),
			remove: range("a", LIVE),
			revision: "1",
		});
		expect(result).toEqual({ status: "applied", revision: "2" });
		expect(queries).toHaveLength(1);
	}, 30_000);

	test("a single edit reads the role table once", async () => {
		const { set, roleQueries } = await openStore();
		await set({ define: project("custom:a"), revision: "0" });
		const { result, queries } = await roleQueries({ define: project("custom:a"), revision: "1" });
		expect(result).toEqual({ status: "applied", revision: "2" });
		expect(queries).toHaveLength(1);
	}, 30_000);

	test("only a tenant over the record limit is counted and looked up role by role", async () => {
		const { insertRoles, roleQueries } = await openStore();
		await insertRoles(range("r", RECORDS), true);
		const atLimit = await roleQueries({ remove: project("custom:missing"), revision: "0" });
		expect(atLimit.result).toEqual({ status: "not_found" });
		expect(atLimit.queries).toHaveLength(1);
		await insertRoles(project("custom:extra"), true);
		const over = await roleQueries({ remove: project("custom:missing"), revision: "0" });
		expect(over.result).toEqual({ status: "not_found" });
		expect(over.queries).toHaveLength(3);
	}, 30_000);
});

describe("PostgreSQL writeTenantRoleSet role lookup", () => {
	test("a name is looked up in its own resource type and tenant", async () => {
		const { set, stored } = await openStore();
		const both: Ref[] = [
			["project", "custom:a"],
			["document", "custom:a"],
		];
		await set({ define: both, revision: "0" });
		await set({ tenantId: "tenant_b", define: both, revision: "0" });
		expect(await set({ remove: [["project", "custom:a"]], revision: "1" })).toMatchObject({
			status: "applied",
		});
		const before = await stored();
		expect(await set({ define: [["project", "custom:a"]], revision: "2" })).toEqual({
			status: "retired",
		});
		expect(await set({ remove: [["project", "custom:a"]], revision: "2" })).toEqual({
			status: "not_found",
		});
		expect(await set({ remove: [["folder", "custom:a"]], revision: "2" })).toEqual({
			status: "not_found",
		});
		expect(await stored()).toEqual(before);
		expect(await set({ define: [["document", "custom:a"]], revision: "2" })).toEqual({
			status: "applied",
			revision: "3",
		});
		expect(await set({ remove: [["document", "custom:a"]], revision: "3" })).toEqual({
			status: "applied",
			revision: "4",
		});
		expect(await set({ tenantId: "tenant_b", define: both, revision: "1" })).toEqual({
			status: "applied",
			revision: "2",
		});
	}, 30_000);

	test("an empty resource type is a key like any other", async () => {
		const { roleQueries, set, stored } = await openStore();
		const empty: Ref[] = [["", "custom:a"]];
		expect(await set({ define: empty, revision: "0" })).toEqual({
			status: "applied",
			revision: "1",
		});
		const other = await roleQueries({ define: project("custom:a"), revision: "1" });
		expect(other.result).toEqual({ status: "applied", revision: "2" });
		expect(other.queries).toHaveLength(1);
		const removed = await roleQueries({ remove: empty, revision: "2" });
		expect(removed.result).toEqual({ status: "applied", revision: "3" });
		expect(removed.queries).toHaveLength(1);
		const before = await stored();
		expect(await set({ define: empty, revision: "3" })).toEqual({ status: "retired" });
		expect(await stored()).toEqual(before);
	}, 30_000);

	for (const resourceType of ["a\ud800", "\ufeffa"]) {
		test(`a removed role of type ${JSON.stringify(resourceType)} stays retired`, async () => {
			const { roleQueries, set, stored } = await openStore();
			const role: Ref[] = [[resourceType, "custom:a"]];
			expect(await set({ define: role, revision: "0" })).toEqual({
				status: "applied",
				revision: "1",
			});
			expect(await set({ remove: role, revision: "1" })).toEqual({
				status: "applied",
				revision: "2",
			});
			const before = await stored();
			// The count, then the lookup by key.
			const again = await roleQueries({ define: role, revision: "2" });
			expect(again.result).toEqual({ status: "retired" });
			expect(again.queries).toHaveLength(2);
			expect(await set({ remove: role, revision: "2" })).toEqual({ status: "not_found" });
			expect(await stored()).toEqual(before);
			const normal = await roleQueries({ define: project("custom:a"), revision: "2" });
			expect(normal.result).toEqual({ status: "applied", revision: "3" });
			expect(normal.queries).toHaveLength(1);
		}, 30_000);
	}

	test("refusals keep their order and write nothing", async () => {
		const { store, set, setRevision, insertRoles, stored } = await openStore();
		await insertRoles(range("live", LIVE), false);
		await insertRoles(project("custom:gone"), true);
		await setRevision("5");
		// Another writer publishes after the caller read generation 0.
		const digest = `sha256:${"ab".repeat(32)}`;
		await store.saveVersion({
			version: { digest, document: "{}", createdAt: now, createdBy: actor },
			audit: { id: "save", action: "policy.version_saved", actor, occurredAt: now },
		});
		expect(
			await store.activate({
				digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: { id: "activate", action: "policy.activated", actor, occurredAt: now },
			}),
		).toEqual({ status: "activated", generation: "1" });
		const before = await stored();
		const over = project("custom:new");
		const retired = project("custom:gone");
		const missing = project("custom:missing");
		// Each set would also earn every refusal after the one it gets.
		const all = { define: [...over, ...retired], remove: missing };
		expect(await set({ ...all, revision: "4", generation: "0" })).toEqual({
			status: "generation_conflict",
		});
		expect(await set({ ...all, revision: "4", generation: "1" })).toEqual({ status: "conflict" });
		expect(await set({ ...all, revision: "5", generation: "1" })).toEqual({ status: "retired" });
		expect(await set({ define: over, remove: missing, revision: "5", generation: "1" })).toEqual({
			status: "not_found",
		});
		expect(await set({ define: over, remove: retired, revision: "5", generation: "1" })).toEqual({
			status: "not_found",
		});
		expect(await set({ define: over, revision: "5", generation: "1" })).toEqual({
			status: "too_many",
		});
		expect(await stored()).toEqual(before);
		await setRevision(MAX_POLICY_COUNTER.toString());
		const exhausted = await stored();
		expect(await set({ ...all, revision: MAX_POLICY_COUNTER.toString(), generation: "1" })).toEqual(
			{ status: "exhausted" },
		);
		expect(await stored()).toEqual(exhausted);
	}, 30_000);

	test("the live limit is counted on the result", async () => {
		const { set, stored } = await openStore();
		expect(await set({ define: range("a", LIVE + 1), revision: "0" })).toEqual({
			status: "too_many",
		});
		expect((await stored()).flat()).toEqual([]);
		expect(await set({ define: range("a", LIVE), revision: "0" })).toMatchObject({
			status: "applied",
		});
		const before = await stored();
		expect(await set({ define: project("custom:b"), revision: "1" })).toEqual({
			status: "too_many",
		});
		expect(await stored()).toEqual(before);
		expect(
			await set({ define: project("custom:b"), remove: project(label("a", 0)), revision: "1" }),
		).toEqual({ status: "applied", revision: "2" });
	}, 30_000);

	test("the record limit counts tombstones, and a removal makes no room", async () => {
		const { insertRoles, set, stored } = await openStore();
		await insertRoles(range("gone", RECORDS - 2), true);
		await insertRoles(project("custom:kept"), false);
		const before = await stored();
		expect(await set({ define: project("custom:x", "custom:y"), revision: "0" })).toEqual({
			status: "too_many",
		});
		expect(await stored()).toEqual(before);
		expect(await set({ define: project("custom:x"), revision: "0" })).toEqual({
			status: "applied",
			revision: "1",
		});
		const full = await stored();
		expect(
			await set({ define: project("custom:y"), remove: project("custom:x"), revision: "1" }),
		).toEqual({ status: "too_many" });
		expect(await stored()).toEqual(full);
		// At exactly the limit, roles that already have a row can still change.
		expect(
			await set({ define: project("custom:kept"), remove: project("custom:x"), revision: "1" }),
		).toEqual({ status: "applied", revision: "2" });
	}, 30_000);

	test("a tenant stored over the record limit gets the same refusals", async () => {
		const { insertRoles, set, stored } = await openStore();
		const gone = range("gone", RECORDS + 40);
		await insertRoles(gone, true);
		await insertRoles(project("custom:zlive"), false);
		await insertRoles(project("custom:zz"), true);
		const before = await stored();
		const last = gone.at(-1) as Ref;
		expect(await set({ define: [last], revision: "0", generation: "9" })).toEqual({
			status: "generation_conflict",
		});
		expect(await set({ define: [last], revision: "1" })).toEqual({ status: "conflict" });
		// The last rows lie past the first page in both insertion and key order.
		for (const name of ["custom:gone000", last[1], "custom:zz"] as Label[]) {
			expect(
				await set({
					define: project("custom:new", name),
					remove: project("custom:missing"),
					revision: "0",
				}),
			).toEqual({ status: "retired" });
			expect(
				await set({ define: project("custom:new"), remove: project(name), revision: "0" }),
			).toEqual({
				status: "not_found",
			});
		}
		expect(await set({ remove: project("custom:missing"), revision: "0" })).toEqual({
			status: "not_found",
		});
		// A live role is found, so only the record limit refuses these.
		expect(await set({ remove: project("custom:zlive"), revision: "0" })).toEqual({
			status: "too_many",
		});
		expect(await set({ define: project("custom:zlive"), revision: "0" })).toEqual({
			status: "too_many",
		});
		expect(await stored()).toEqual(before);
	}, 30_000);
});

describe("PostgreSQL writeTenantRoleSet failures", () => {
	const corrupt: readonly (readonly [string, (row: SqlRow) => Rows])[] = [
		["no name", ({ name: _, ...row }) => [row]],
		["an empty name", (row) => [{ ...row, name: "" }]],
		["a name that is not text", (row) => [{ ...row, name: true }]],
		["no resource type", ({ resource_type: _, ...row }) => [row]],
		["a null resource type", (row) => [{ ...row, resource_type: null }]],
		["a numeric resource type", (row) => [{ ...row, resource_type: 42 }]],
		["a bigint resource type", (row) => [{ ...row, resource_type: 42n }]],
		["a numeric name", (row) => [{ ...row, name: 42 }]],
		["a bigint name", (row) => [{ ...row, name: 42n }]],
		["the same role twice", (row) => [row, { ...row, deleted_at: null }]],
	];
	test("a returned role row that does not decode rejects the set, which writes nothing", async () => {
		const { hooks, set, stored } = await openStore();
		await set({ define: project("custom:a"), revision: "0" });
		const before = await stored();
		for (const [what, change] of corrupt) {
			hooks.rows = (_sql, rows) => rows.flatMap(change);
			const error = await set({ define: project("custom:b"), revision: "1" }).catch(
				(thrown: unknown) => thrown,
			);
			expect([what, isPolicyStoreRowError(error)]).toEqual([what, true]);
			expect(error).toMatchObject({ table: "rolebook_tenant_role" });
		}
		hooks.rows = undefined;
		expect(await stored()).toEqual(before);
		expect(await set({ define: project("custom:b"), revision: "1" })).toMatchObject({
			status: "applied",
		});
	}, 30_000);

	test("a count that does not decode rejects a set for a tenant over the record limit", async () => {
		const { hooks, insertRoles, set, stored } = await openStore();
		await insertRoles(range("gone", RECORDS + 1), true);
		const before = await stored();
		hooks.rows = (sql, rows) => (sql.includes("count(*)") ? [{ live: null, total: "1" }] : rows);
		const error = await set({ define: project("custom:a"), revision: "0" }).catch(
			(thrown: unknown) => thrown,
		);
		expect(isPolicyStoreRowError(error)).toBe(true);
		expect(error).toMatchObject({ table: "rolebook_tenant_role", reason: "count" });
		expect(await stored()).toEqual(before);
	}, 30_000);

	test("a failed audit insert rolls back every change of the set", async () => {
		const { hooks, set, stored } = await openStore();
		await set({ define: project("custom:a", "custom:b"), revision: "0" });
		const before = await stored();
		const change = {
			define: project("custom:b", "custom:c"),
			remove: project("custom:a"),
			revision: "1",
		};
		// The last of three events fails, after every role change, the bump and two events.
		let audits = 0;
		hooks.before = (sql) => {
			if (/^INSERT INTO \S*rolebook_policy_audit"/.test(sql) && ++audits === 3)
				throw new Error("audit insert failed");
		};
		await expect(set(change)).rejects.toThrow("audit insert failed");
		hooks.before = undefined;
		expect(audits).toBe(3);
		expect(await stored()).toEqual(before);
		expect(await set(change)).toEqual({ status: "applied", revision: "2" });
	}, 30_000);
});
