/**
 * How `writeTenantRoleSet` looks up a tenant's stored roles on SQLite: one query per 256 roles a set
 * names, keys compared by the database, the same refusals in the same order whatever is stored, and
 * nothing written by a refused or failed set.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	isPolicyStoreRowError,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_POLICY_COUNTER,
	type PolicyAuditEvent,
	type TenantRoleSetWrite,
} from "@rolebook/sharing";
import {
	applyPolicyStoreMigrations,
	createSqlitePolicyStore,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { openMemoryPolicyDatabase } from "./policy-sqlite-harness.js";
import { temporaryDirectory } from "./support.js";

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

async function bunExecutor(): Promise<ParameterizedSqliteExecutor> {
	const database = await openMemoryPolicyDatabase();
	cleanup.push(() => database.dispose());
	return database.executor;
}

async function libsqlExecutor(): Promise<ParameterizedSqliteExecutor> {
	const directory = temporaryDirectory();
	cleanup.push(async () => directory.dispose());
	const url = `file:${join(directory.path, "policy.sqlite")}`;
	const executor = createLibsqlExecutor(() => createClient({ url }));
	cleanup.push(() => executor.close());
	await applyPolicyStoreMigrations(executor);
	return executor;
}

/** A migrated store whose transactions are recorded, and may have a statement changed or failed. */
async function openStore(open = bunExecutor) {
	const inner = await open();
	const statements: string[] = [];
	const hooks: {
		/** Replaces the rows a query on the role table answers. */
		rows?: ((sql: string, rows: Rows) => Rows) | undefined;
		/** Throws in place of a statement. */
		before?: ((sql: string) => void) | undefined;
	} = {};
	const recorded: ParameterizedSqliteExecutor = {
		query: (sql, values) => inner.query(sql, values),
		transaction: (options, operation) =>
			inner.transaction(options, (transaction) =>
				operation({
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
	};
	const store = createSqlitePolicyStore({ executor: recorded });
	const write = store.writeTenantRoleSet;
	if (!write) throw new Error("the SQLite store implements writeTenantRoleSet");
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
) VALUES (?, ?, ?, 'viewer', '[]', 1, ?, 'user', 'owner', ?, 'user', 'owner', ?)`,
					[
						tenantId,
						resourceType,
						name,
						now.getTime(),
						now.getTime(),
						deleted ? now.getTime() : null,
					],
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
		/** The state of the role stored under exactly this key, which the database compares. */
		async stateOf([resourceType, name]: Ref, tenantId = "tenant_a") {
			const { rows } = await inner.query(
				`SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'tombstoned' END AS state
FROM rolebook_tenant_role WHERE tenant_id = ? AND resource_type = ? AND name = ?`,
				[tenantId, resourceType, name],
			);
			return rows[0]?.state;
		},
	};
}

const ROLE_QUERY = /^(?:SELECT|WITH)\b[\s\S]*\bFROM \S*rolebook_tenant_role"/;

describe("SQLite writeTenantRoleSet queries", () => {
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

	test("a tenant over the record limit is read with one query too", async () => {
		const { insertRoles, roleQueries } = await openStore();
		await insertRoles(range("r", RECORDS + 1), true);
		const { result, queries } = await roleQueries({
			remove: project("custom:missing"),
			revision: "0",
		});
		expect(result).toEqual({ status: "not_found" });
		expect(queries).toHaveLength(1);
	}, 30_000);

	test("a set that names more than 256 roles looks them up 256 at a time", async () => {
		const { insertRoles, roleQueries, stored } = await openStore();
		await insertRoles(project("custom:gone"), true);
		await insertRoles(project("custom:kept"), false);
		const before = await stored();
		const page = range("n", 256);
		const cases = [
			[{ define: page }, "too_many", 1],
			[{ define: range("n", 257) }, "too_many", 2],
			// The only role of the second page is judged by its own state.
			[{ define: [...page, ...project("custom:gone")] }, "retired", 2],
			[{ define: page, remove: project("custom:gone") }, "not_found", 2],
			[{ define: page, remove: project("custom:kept") }, "too_many", 2],
		] as const;
		for (const [change, status, count] of cases) {
			const { result, queries } = await roleQueries({ ...change, revision: "0" });
			expect(result).toEqual({ status });
			expect(queries).toHaveLength(count);
		}
		expect(await stored()).toEqual(before);
	}, 30_000);
});

describe("SQLite writeTenantRoleSet role lookup", () => {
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

	const unusual = ["", "a😀b", "a\ud800", "\udc00a", "a\ud800b", "\ufeffa", "\ufffea"];
	for (const resourceType of unusual) {
		test(`type ${JSON.stringify(resourceType)} is a key like any other`, async () => {
			const { roleQueries, stateOf, stored } = await openStore();
			const role: Ref = [resourceType, "custom:a"];
			let revision = 0;
			const applied = async (change: { define: Ref[] } | { remove: Ref[] }) => {
				const { result, queries } = await roleQueries({ ...change, revision: String(revision) });
				revision += 1;
				expect(result).toEqual({ status: "applied", revision: String(revision) });
				expect(queries).toHaveLength(1);
			};
			await applied({ define: [role] });
			await applied({ define: [role] });
			await applied({ remove: [role] });
			expect(await stateOf(role)).toBe("tombstoned");
			const before = await stored();
			const again = await roleQueries({ define: [role], revision: "3" });
			expect(again.result).toEqual({ status: "retired" });
			expect(again.queries).toHaveLength(1);
			const gone = await roleQueries({ remove: [role], revision: "3" });
			expect(gone.result).toEqual({ status: "not_found" });
			expect(gone.queries).toHaveLength(1);
			expect(await stored()).toEqual(before);
			await applied({ define: project("custom:a") });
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

// The local libSQL client cuts text at U+0000 as it reads it, so these two types read back as one.
describe("SQLite writeTenantRoleSet with a type the driver reads back changed", () => {
	const cut: Ref = ["document\0x", "custom:a"];
	const plain: Ref = ["document", "custom:a"];

	test("a role deleted under it stays retired, found with one query", async () => {
		const { roleQueries, set, stateOf, store, stored } = await openStore(libsqlExecutor);
		await set({ define: [cut], revision: "0" });
		expect(
			await store.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: cut[0],
				name: cut[1],
				expectedRevision: "1",
				deletedAt: now,
				deletedBy: actor,
				audit: {
					id: "delete",
					tenantId: "tenant_a",
					action: "custom_role.deleted",
					resourceType: cut[0],
					roleName: cut[1],
					actor,
					occurredAt: now,
				},
			}),
		).toEqual({ status: "applied", revision: "2" });
		const before = await stored();
		const { result, queries } = await roleQueries({ define: [cut], revision: "2" });
		expect(result).toEqual({ status: "retired" });
		expect(queries).toHaveLength(1);
		expect(await stored()).toEqual(before);
		expect(await stateOf(cut)).toBe("tombstoned");
	}, 30_000);

	test("a set removes the stored role only when it names the stored type", async () => {
		const { set, stateOf, stored } = await openStore(libsqlExecutor);
		await set({ define: [cut], revision: "0" });
		const before = await stored();
		expect(await set({ remove: [plain], revision: "1" })).toEqual({ status: "not_found" });
		expect(await stored()).toEqual(before);
		expect(await stateOf(cut)).toBe("live");
		expect(await set({ remove: [cut], revision: "1" })).toEqual({
			status: "applied",
			revision: "2",
		});
		expect(await stateOf(cut)).toBe("tombstoned");
	}, 30_000);

	test("defining the type it reads back as counts as a new role at both limits", async () => {
		const live = await openStore(libsqlExecutor);
		await live.insertRoles([cut, ...range("a", LIVE - 1)], false);
		expect(await live.set({ define: [plain], revision: "0" })).toEqual({ status: "too_many" });
		expect(await live.stateOf(plain)).toBeUndefined();
		const records = await openStore(libsqlExecutor);
		await records.insertRoles([cut], false);
		await records.insertRoles(range("gone", RECORDS - 1), true);
		expect(await records.set({ define: [plain], revision: "0" })).toEqual({ status: "too_many" });
		expect(await records.stateOf(plain)).toBeUndefined();
	}, 30_000);
});

describe("SQLite writeTenantRoleSet failures", () => {
	/** Changes one of the two rows the lookup of a set of two roles returns. */
	const change = (index: 0 | 1, fields: SqlRow) => (rows: Rows) =>
		rows.map((row, at) => (at === index ? { ...row, ...fields } : row));
	const notCounts = [
		undefined,
		null,
		true,
		"",
		"-1",
		-1,
		1.5,
		"1.0",
		"01",
		" 1",
		"1e3",
		"-0",
		2 ** 53,
		2n ** 53n,
		1e20,
	];
	const notSlots = [undefined, null, true, "", "-1", -1, -1n, 0.5, "00", "+1", "1 ", 2, 2n, "2"];
	const corrupt: readonly (readonly [string, (rows: Rows) => Rows])[] = [
		...notCounts.flatMap((value) => [
			["count", change(0, { live: value })] as const,
			["count", change(0, { total: value })] as const,
			["count", change(1, { live: value })] as const,
			["count", change(1, { total: value })] as const,
		]),
		["count", change(1, { live: "0" })],
		["count", change(1, { total: "2" })],
		...notSlots.map((value) => ["slot", change(1, { slot: value })] as const),
		["slot", (rows) => rows.slice(1)],
		["slot", () => []],
		["duplicate role", (rows) => [...rows, ...rows.slice(1)]],
		["duplicate role", (rows) => rows.map((row) => ({ ...row, slot: 0 }))],
		...[undefined, null, true, 1, "", "LIVE", "retired"].map(
			(value) => ["state", change(1, { state: value })] as const,
		),
	];
	test("a lookup row that does not decode rejects the set, which writes nothing", async () => {
		const { hooks, set, stored } = await openStore();
		await set({ define: project("custom:a"), revision: "0" });
		const before = await stored();
		const two = { define: project("custom:b", "custom:c"), revision: "1" };
		for (const [index, [reason, corrupted]] of corrupt.entries()) {
			hooks.rows = (_sql, rows) => corrupted(rows);
			const error = await set(two).catch((thrown: unknown) => thrown);
			expect([index, isPolicyStoreRowError(error)]).toEqual([index, true]);
			expect(error).toMatchObject({ table: "rolebook_tenant_role", reason });
		}
		hooks.rows = undefined;
		expect(await stored()).toEqual(before);
		expect(await set(two)).toMatchObject({ status: "applied" });
	}, 30_000);

	test("a second page that disagrees with the first or is incomplete rejects the set", async () => {
		const { hooks, set, stored } = await openStore();
		await set({ define: project("custom:a"), revision: "0" });
		const before = await stored();
		const pages: readonly (readonly [string, (rows: Rows) => Rows])[] = [
			["count", (rows) => rows.map((row) => ({ ...row, live: "0" }))],
			["count", (rows) => rows.map((row) => ({ ...row, total: "2" }))],
			["slot", () => []],
			["slot", (rows) => rows.map((row) => ({ ...row, slot: 256 }))],
		];
		for (const [reason, corrupted] of pages) {
			let page = 0;
			hooks.rows = (_sql, rows) => (++page === 2 ? corrupted(rows) : rows);
			const error = await set({ define: range("n", 257), revision: "1" }).catch(
				(thrown: unknown) => thrown,
			);
			expect(page).toBe(2);
			expect(isPolicyStoreRowError(error)).toBe(true);
			expect(error).toMatchObject({ table: "rolebook_tenant_role", reason });
		}
		expect(await stored()).toEqual(before);
	}, 30_000);

	test("numbers may arrive as bigints or text, and the rows in any order", async () => {
		const { hooks, set, stateOf } = await openStore();
		const accepted: readonly ((rows: Rows) => Rows)[] = [
			(rows) => rows.map((row) => ({ ...row, slot: BigInt(row.slot as number) })),
			(rows) => rows.map((row) => ({ ...row, slot: String(row.slot) })),
			(rows) => rows.map((row) => ({ ...row, live: 1, total: 1n })),
			(rows) => rows.toReversed(),
		];
		for (const [index, changed] of accepted.entries()) {
			const tenantId = `tenant_${index}`;
			hooks.rows = undefined;
			await set({ tenantId, define: project("custom:a"), revision: "0" });
			hooks.rows = (_sql, rows) => changed(rows);
			// Exchanged positions would find nothing to remove.
			expect(
				await set({
					tenantId,
					define: project("custom:b"),
					remove: project("custom:a"),
					revision: "1",
				}),
			).toEqual({ status: "applied", revision: "2" });
			expect(await stateOf(["project", "custom:a"], tenantId)).toBe("tombstoned");
			expect(await stateOf(["project", "custom:b"], tenantId)).toBe("live");
		}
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
