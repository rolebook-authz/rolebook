import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import * as pg from "@rolebook/sharing-postgres";
import * as sqlite from "@rolebook/sharing-sqlite";
import { Client } from "pg";
import { postgresKeyMatches } from "../src/commands/sharing-storage.js";
import { run } from "./harness.js";

const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow() {
		throw new Error();
	},
};
const app =
	"CREATE TABLE project (workspace_id text NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(workspace_id,id))";
const tenant = "tenant-private-value";
const options = (cwd: string, url?: string) => ({ cwd, env: { ROLEBOOK_DATABASE_URL: url } });
function write(cwd: string, config: object) {
	writeFileSync(join(cwd, "rolebook.storage.json"), JSON.stringify(config));
}
test("SQLite doctor reports persisted state and leaves rows and journal mode alone", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "rb-storage-"));
	const db = new Database(join(cwd, "app.db"));
	let closed = false;
	try {
		write(cwd, {
			dialect: "sqlite",
			filename: "app.db",
			resources: [resource],
			policyStoreTablePrefix: "rolebook",
		});
		expect((await run(["doctor", "--db", "--config", "missing.json"], options(cwd))).code).toBe(2);
		expect((await run(["doctor", "--db"], options(cwd))).stdout).toContain("journal mode");
		db.exec(app);
		db.prepare("INSERT INTO project VALUES (?, 'id', 'v')").run(tenant);
		const plan = await run(["migrate", "plan"], options(cwd));
		expect(plan.stdout).toContain("CREATE TABLE");
		const check = () => run(["doctor", "--db", "--json"], options(cwd));
		expect((await check()).code).toBe(1);
		for (const step of [
			...sqlite.createPolicyStoreMigrations(),
			...sqlite.createResourceSharingMigrations(resource),
		])
			db.exec(step.sql);
		const nonWal = await check();
		expect(nonWal.code).toBe(1);
		const nonWalChecks = JSON.parse(nonWal.stdout).checks;
		expect(nonWalChecks).toContainEqual(expect.objectContaining({ id: "db.wal", status: "fail" }));
		expect(nonWalChecks).toContainEqual(
			expect.objectContaining({ id: "db.catalog", status: "ok" }),
		);
		expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
		db.exec("PRAGMA journal_mode = WAL");

		const result = await check();
		expect(result.stdout).toContain("runtime.bindings");
		expect(result.stdout).not.toContain(tenant);
		expect(result.code).toBe(0);
		db.exec(`INSERT INTO project(workspace_id, id, version) VALUES ('${tenant}', 'id-2', 'v')`);
		expect((await check()).code).toBe(0);
		expect(db.prepare("SELECT workspace_id FROM project").get()).toEqual({ workspace_id: tenant });
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		db.close();
		closed = true;
		rmSync(join(cwd, "app.db-wal"), { force: true });
		rmSync(join(cwd, "app.db-shm"), { force: true });
		expect((await check()).code).toBe(0);
		await run(["sharing", "add", "project"], options(cwd));
		expect(readFileSync(join(cwd, "sharing/project/adapter.test.ts"), "utf8")).toContain(
			"sharingAdapterContract",
		);
		expect((await run(["sharing", "add", "project"], options(cwd))).code).toBe(2);
		expect((await run(["sharing", "add", "../project"], options(cwd))).code).toBe(2);
	} finally {
		if (!closed) db.close();
		rmSync(cwd, { recursive: true });
	}
});

test("PostgreSQL keys match by name, nullability and declared type", () => {
	const columns = [
		{ attname: "id", attnotnull: true, typname: "uuid" },
		{ attname: "tenant", attnotnull: true, typname: "varchar" },
		{ attname: "label", attnotnull: true, typname: "text" },
		{ attname: "number", attnotnull: true, typname: "int8" },
		{ attname: "optional", attnotnull: false, typname: "uuid" },
	];
	expect(postgresKeyMatches(columns, "tenant", "text")).toBe(true);
	expect(postgresKeyMatches(columns, "label", "text")).toBe(true);
	expect(postgresKeyMatches(columns, "id", "uuid")).toBe(true);
	expect(postgresKeyMatches(columns, "tenant", "uuid")).toBe(false);
	expect(postgresKeyMatches(columns, "id", "text")).toBe(false);
	expect(postgresKeyMatches(columns, "number", "text")).toBe(false);
	expect(postgresKeyMatches(columns, "optional", "uuid")).toBe(false);
	expect(postgresKeyMatches(columns, "missing", "text")).toBe(false);
});

test("PostgreSQL migrate plan creates the policy store in expectedSchema, whatever the search_path", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "rb-storage-"));
	try {
		write(cwd, {
			dialect: "postgres",
			expectedSchema: "rb_app",
			resources: [{ ...resource, table: ["rb_app", "project"] }],
			policyStoreTablePrefix: "policy",
		});
		const plan = await run(["migrate", "plan"], options(cwd));
		expect(plan.stderr).toBe("");
		expect(plan.code).toBe(0);
		const policy = pg.createPolicyStoreMigrations({ tablePrefix: "policy", schema: "rb_app" });
		for (const step of policy)
			expect(plan.stdout).toContain(`-- ${step.name}\n${step.sql.trim().replace(/;?$/, ";")}`);
		expect(plan.stdout).toContain('"rb_app"."policy_policy_version"');
		expect(plan.stdout).toContain('"rb_app"."policy_policy_catalog"');
		expect(plan.stdout).not.toMatch(/CREATE TABLE IF NOT EXISTS "?policy_policy_version/);
	} finally {
		rmSync(cwd, { recursive: true });
	}
});

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL;
async function postgresFixture() {
	const schema = `rb_doctor_${randomUUID().replaceAll("-", "")}`;
	const scoped = new URL(url ?? "");
	scoped.searchParams.set("options", `-c search_path=${schema}`);
	const client = new Client({ connectionString: scoped.href });
	await client.connect();
	try {
		await client.query(`CREATE SCHEMA ${schema}`);
	} catch (error) {
		await client.end();
		throw error;
	}
	const cwd = mkdtempSync(join(tmpdir(), "rb-storage-"));
	return {
		cwd,
		schema,
		scoped,
		client,
		async close() {
			try {
				await client.query(`DROP SCHEMA ${schema} CASCADE`);
			} finally {
				rmSync(cwd, { recursive: true });
				await client.end();
			}
		},
	};
}

test.skipIf(!url)(
	"PostgreSQL doctor checks each application key against its own descriptor",
	async () => {
		const { cwd, schema, scoped, client, close } = await postgresFixture();
		try {
			const tenantId = randomUUID();
			const check = (descriptor: object) => {
				write(cwd, { dialect: "postgres", expectedSchema: schema, resources: [descriptor] });
				return run(["doctor", "--db", "--tenant", tenantId, "--json"], options(cwd, scoped.href));
			};
			for (const [name, types, columns] of [
				[
					"project",
					{ tenantSqlType: "uuid" },
					"id varchar(64) NOT NULL, workspace_id uuid NOT NULL",
				],
				["folder", { resourceSqlType: "uuid" }, "id uuid NOT NULL, workspace_id varchar NOT NULL"],
				[
					"document",
					{ tenantSqlType: "uuid", resourceSqlType: "uuid" },
					"id uuid NOT NULL, workspace_id uuid NOT NULL",
				],
			] as const) {
				await client.query(`CREATE TABLE ${name} (${columns}, version text NOT NULL)`);
				const d = {
					...resource,
					...types,
					table: [schema, name],
					resourceType: name,
					sharingTablePrefix: name,
				};
				for (const step of pg.createResourceSharingMigrations(d)) await client.query(step.sql);
				const healthy = await check(d);
				expect(healthy.code).toBe(0);
				expect(JSON.parse(healthy.stdout).checks).toContainEqual(
					expect.objectContaining({ id: "db.keys", status: "ok" }),
				);
			}

			const project = { ...resource, table: [schema, "project"], tenantSqlType: "uuid" };
			await client.query(`CREATE DOMAIN ${schema}."uuid" AS uuid`);
			await client.query(
				`ALTER TABLE project ADD COLUMN other ${schema}."uuid" NOT NULL, ADD COLUMN num integer NOT NULL, ADD COLUMN optional text`,
			);
			for (const overrides of [
				{ tenantSqlType: "text" },
				{ resourceSqlType: "uuid" },
				{ tenantColumn: "other" },
				{ tenantColumn: "num", tenantSqlType: "text" },
				{ idColumn: "optional" },
				{ idColumn: "missing" },
				{ idColumn: "workspace_id", resourceSqlType: "uuid" },
			]) {
				const result = await check({ ...project, ...overrides });
				expect(result.code).toBe(1);
				expect(JSON.parse(result.stdout).checks).toContainEqual(
					expect.objectContaining({ id: "db.keys", status: "fail" }),
				);
				expect(result.stdout).not.toContain("db.unplaced");
			}
			for (const overrides of [
				{ tenantSqlType: null },
				{ resourceSqlType: "varchar" },
				{ resourceSQLType: "uuid" },
				{ tenantSqlType: "uuid; SELECT 1" },
				{ idColumn: "id; SELECT 1" },
			]) {
				const result = await check({ ...project, ...overrides });
				expect(result.code).toBe(1);
				expect(JSON.parse(result.stdout).checks).toContainEqual(
					expect.objectContaining({ id: "db.catalog", status: "fail" }),
				);
				expect(result.stdout).not.toContain("SELECT 1");
			}
		} finally {
			await close();
		}
	},
	30000,
);

test.skipIf(!url)(
	"PostgreSQL doctor diagnoses drift and reports only the unplaced count",
	async () => {
		const { cwd, schema, scoped, client, close } = await postgresFixture();
		try {
			expect((await run(["migrate", "apply"], options(cwd))).code).toBe(2);
			await client.query(app);
			const d = { ...resource, table: [schema, "project"] };
			const config = {
				dialect: "postgres",
				expectedSchema: schema,
				resources: [d],
				policyStoreTablePrefix: "rolebook",
			};
			write(cwd, config);
			expect((await run(["migrate", "plan"], options(cwd))).stdout).toContain("ON UPDATE RESTRICT");
			for (const step of [
				...pg.createPolicyStoreMigrations(),
				...pg.createResourceSharingMigrations(d),
			])
				await client.query(step.sql);
			const check = () =>
				run(["doctor", "--db", "--tenant", tenant, "--json"], options(cwd, scoped.href));
			expect((await run(["doctor", "--db"], options(cwd))).code).toBe(1);
			const healthy = await check();
			expect(healthy.stdout).toContain("0 unplaced resources");
			expect(healthy.code).toBe(0);
			await client.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,'id','1')", [
				tenant,
			]);
			const unplaced = await check();
			expect(unplaced.stdout).toContain("1 unplaced resources");
			expect(unplaced.stdout).not.toContain(tenant);
			expect(unplaced.code).toBe(1);
			const fk = await client.query(
				"SELECT conname FROM pg_constraint WHERE contype='f' AND conrelid='project_rolebook_member'::regclass",
			);
			await client.query(
				`ALTER TABLE project_rolebook_member DROP CONSTRAINT ${pg.quoteIdentifier(
					fk.rows[0].conname,
				)}`,
			);
			await client.query(
				"ALTER TABLE project_rolebook_member ADD CONSTRAINT project_rolebook_member_no_restrict_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES project (workspace_id, id) ON DELETE CASCADE",
			);
			const drift = JSON.parse((await check()).stdout).checks;
			expect(drift).toContainEqual(
				expect.objectContaining({ id: "db.foreign_keys", status: "fail" }),
			);
			expect(drift).toContainEqual(expect.objectContaining({ id: "db.columns", status: "ok" }));
			scoped.searchParams.set("options", "-c search_path=public");
			expect(JSON.parse((await check()).stdout).checks).toContainEqual(
				expect.objectContaining({ id: "db.search_path", status: "fail" }),
			);
		} finally {
			await close();
		}
	},
	30000,
);

test("schema selects exactly one offline emitter and fails closed before printing SQL", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "rb-schema-"));
	try {
		for (const flags of [
			[],
			["--"],
			["extra", "--drizzle"],
			["--drizzle", "--prisma"],
			["--prisma", "--prisma"],
			["--config"],
			["--unknown"],
			["--drizzle=false"],
		])
			expect((await run(["schema", ...flags], options(cwd))).code).toBe(2);
		for (const dialect of ["postgres", "sqlite"] as const) {
			const r = { ...resource, table: dialect === "postgres" ? "public.project" : "project" };
			const config = {
				dialect,
				...(dialect === "postgres" ? { expectedSchema: "public" } : { filename: "never.db" }),
				resources: [r],
				policyStoreTablePrefix: "policy",
				journalPrefixes: ["managed"],
			};
			write(cwd, config);
			for (const format of ["drizzle", "prisma"] as const) {
				const result = await run(
					["schema", `--${format}`, "--config", "rolebook.storage.json"],
					options(cwd),
				);
				expect(result.code).toBe(0);
				expect(result.stdout).toBe(
					dialect === "postgres"
						? pg.emitPostgresSchema(format, { ...config, expectedSchema: "public" })
						: sqlite.emitSqliteSchema(format, config),
				);
			}
			for (const malformed of [
				{ ...config, typo: true },
				{ ...config, resources: [{ ...r, typo: 1 }] },
				{ ...config, resources: [{ ...r, resourceColumns: ["?"] }] },
				{ ...config, resources: [{ ...r, hierarchyControl: { unexpected: true } }] },
				{ ...config, resources: [{ ...r, hierarchyControl: { prefix: 42 } }] },
				{ ...config, resources: [{ ...r, idColumn: "!" }] },
			]) {
				write(cwd, malformed);
				const result = await run(["schema", "--prisma"], options(cwd));
				expect(result.code).toBe(2);
				expect(result.stdout).toBe("");
			}
		}
		expect(readdirSync(cwd)).toEqual(["rolebook.storage.json"]);
	} finally {
		rmSync(cwd, { recursive: true });
	}
});
