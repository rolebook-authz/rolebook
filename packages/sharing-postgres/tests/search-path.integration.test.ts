import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
	assertPostgresSharingSearchPath,
	type ParameterizedSqlExecutor,
	PostgresSearchPathError,
	policyStoreFamilyTables,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	sharingTables,
} from "../src/index.js";

const database = new PGlite();
const sent: { readonly sql: string; readonly values: readonly SqlValue[] }[] = [];
const executor: ParameterizedSqlExecutor = {
	async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
		sent.push({ sql, values });
		const result = await database.query<TRow>(sql, [...values]);
		return { rows: result.rows, rowCount: result.rows.length } as SqlResult<TRow>;
	},
	async transaction() {
		throw new Error("The search-path check opens no transaction");
	},
};
const resource = { sharingTablePrefix: "Project" } as const;
const options = {
	expectedSchema: "rb_sharing",
	resources: [resource],
	policyStoreTablePrefix: "rolebook",
	journalPrefix: "app_authorization",
} as const;
const allTables = [
	...Object.values(sharingTables(resource as never)),
	"rolebook_access_delivery_origin",
	...policyStoreFamilyTables("rolebook"),
	...["receipt_v1", "outbox_v1", "dead_v1", "actions_v1"].map((s) => `app_authorization_${s}`),
];

beforeAll(async () => {
	await database.exec("CREATE SCHEMA rb_sharing; CREATE SCHEMA other_role;");
	for (const table of allTables) await database.exec(`CREATE TABLE rb_sharing."${table}" (id int)`);
});
afterAll(async () => {
	await database.close();
});

describe("assertPostgresSharingSearchPath", () => {
	test("passes when every adapter-owned table resolves to the expected schema", async () => {
		await database.exec("SET search_path = rb_sharing, public");
		sent.length = 0;
		const resolutions = await assertPostgresSharingSearchPath(executor, options);
		expect(resolutions.map((resolution) => resolution.table)).toEqual(allTables);
		expect(resolutions.every((resolution) => resolution.resolvedSchema === "rb_sharing")).toBe(
			true,
		);
		// One statement, the names bound as a parameter, never interpolated.
		expect(sent).toHaveLength(1);
		expect(sent[0]?.values).toEqual([allTables]);
		expect(sent[0]?.sql).not.toContain("Project");
	});

	test("reports every table as missing for a role whose search_path omits the schema", async () => {
		await database.exec("SET search_path = other_role, public");
		const failure = await assertPostgresSharingSearchPath(executor, options).catch(
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(PostgresSearchPathError);
		expect(failure).toMatchObject({ code: "SEARCH_PATH_MISMATCH", expectedSchema: "rb_sharing" });
		expect((failure as PostgresSearchPathError).mismatches).toEqual(
			allTables.map((table) => ({ table, resolvedSchema: null })),
		);
	});

	test("detects a same-named copy earlier on the search_path", async () => {
		await database.exec(`CREATE TABLE other_role."Project_rolebook_member" (id int)`);
		try {
			await database.exec("SET search_path = other_role, rb_sharing");
			await expect(assertPostgresSharingSearchPath(executor, options)).rejects.toMatchObject({
				mismatches: [{ table: "Project_rolebook_member", resolvedSchema: "other_role" }],
			});
			// Later on the path, the copy is not what an unqualified name reads.
			await database.exec("SET search_path = rb_sharing, other_role");
			await assertPostgresSharingSearchPath(executor, options);
		} finally {
			await database.exec(`DROP TABLE other_role."Project_rolebook_member"`);
		}
	});

	test("detects a temporary table that shadows an adapter-owned table", async () => {
		await database.exec("SET search_path = rb_sharing");
		await database.exec(`CREATE TEMP TABLE "rolebook_policy_active" (id int)`);
		try {
			const failure = (await assertPostgresSharingSearchPath(executor, options).catch(
				(error: unknown) => error,
			)) as PostgresSearchPathError;
			expect(failure.mismatches).toHaveLength(1);
			expect(failure.mismatches[0]?.table).toBe("rolebook_policy_active");
			expect(failure.mismatches[0]?.resolvedSchema).toStartWith("pg_temp");
		} finally {
			await database.exec(`DROP TABLE pg_temp."rolebook_policy_active"`);
		}
	});

	test("checks the policy header and catalog, not only the six data tables", async () => {
		expect(allTables).toContain("rolebook_policy_header");
		expect(allTables).toContain("rolebook_policy_catalog");
		for (const table of ["rolebook_policy_header", "rolebook_policy_catalog"]) {
			await database.exec(`CREATE TABLE other_role."${table}" (id int)`);
			try {
				await database.exec("SET search_path = other_role, rb_sharing");
				await expect(assertPostgresSharingSearchPath(executor, options)).rejects.toMatchObject({
					mismatches: [{ table, resolvedSchema: "other_role" }],
				});
			} finally {
				await database.exec(`DROP TABLE other_role."${table}"`);
			}
		}
	});

	test("compares the schema name exactly", async () => {
		await database.exec("SET search_path = rb_sharing");
		await expect(
			assertPostgresSharingSearchPath(executor, { ...options, expectedSchema: "RB_SHARING" }),
		).rejects.toBeInstanceOf(PostgresSearchPathError);
	});

	test("validates its options before any SQL", async () => {
		sent.length = 0;
		await expect(
			assertPostgresSharingSearchPath(executor, { ...options, expectedSchema: 'x"; DROP' }),
		).rejects.toThrow("SQL identifiers");
		await expect(
			assertPostgresSharingSearchPath(executor, { ...options, journalPrefix: "bad-prefix" }),
		).rejects.toThrow("SQL identifiers");
		await expect(
			assertPostgresSharingSearchPath(executor, { expectedSchema: "rb_sharing" }),
		).rejects.toThrow("requires resources");
		expect(sent).toHaveLength(0);
	});

	test("refuses a malformed executor answer instead of passing", async () => {
		const lying: ParameterizedSqlExecutor = {
			...executor,
			async query<TRow extends SqlRow = SqlRow>() {
				return { rows: [], rowCount: 0 } as SqlResult<TRow>;
			},
		};
		await expect(assertPostgresSharingSearchPath(lying, options)).rejects.toThrow(
			"unexpected number of rows",
		);
		const wrongName: ParameterizedSqlExecutor = {
			...executor,
			async query<TRow extends SqlRow = SqlRow>() {
				const rows = allTables.map(() => ({ table_name: "x", resolved_schema: "rb_sharing" }));
				return { rows, rowCount: rows.length } as unknown as SqlResult<TRow>;
			},
		};
		await expect(assertPostgresSharingSearchPath(wrongName, options)).rejects.toThrow(
			"unexpected row",
		);
	});
});
