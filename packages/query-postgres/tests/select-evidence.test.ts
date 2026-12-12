import { expect } from "bun:test";
import type { Pool } from "pg";
import { registerExecutor as register } from "../src/lease.js";
import { context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";
import { ddl, source } from "./select-source.js";

postgres(
	"one lock per physical relation and independent proofs per role",
	async ({ schema, pool, admin }) => {
		await admin.query(ddl);
		const driver = instrument(pool);
		const input = source(schema, driver.pool);
		const run = await register(input);
		expect(driver.log[0]?.split("LOCK TABLE ")[1]).toBe(
			`"${schema}"."documents", "${schema}"."labels" IN ACCESS SHARE MODE`,
		);
		const [first, second] = input.dimensions;
		await expect(
			register({
				...input,
				dimensions: [first, { ...second, key: { ...second.key, name: "other" } }],
			}),
		).rejects.toThrow("SOURCE_INVALID");
		await admin.query("alter table labels add column other int not null");
		await expect(
			register({
				...input,
				dimensions: [first, { ...second, key: { ...second.key, name: "other" } }],
			}),
		).rejects.toThrow("SOURCE_INVALID");
		await admin.query("alter table labels add unique(tenant,other)");
		const dual = await register({
			...input,
			dimensions: [first, { ...second, key: { ...second.key, name: "other" } }],
		});
		await admin.query("alter table labels drop constraint labels_tenant_other_key");
		await expect(dual(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		expect(await run(context, async () => true)).toBe(true);
		await admin.query(
			"alter table labels enable row level security; alter table labels force row level security",
		);
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"create policy visible on labels using (tenant=current_setting('app.tenant_id'))",
		);
		const rls = await register(input);
		expect(await rls(context, async () => true)).toBe(true);
		await admin.query(
			"alter table labels drop constraint labels_pkey; alter table labels add primary key(tenant,doc)",
		);
		await expect(rls(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
	},
);

function customConfig(schema: string, pool: Pool) {
	const input = source(schema, pool);
	const [first] = input.dimensions;
	return {
		...input,
		dimensions: [
			{
				...first,
				observable: [{ ...first.observable[0], searchConfig: { schema, name: "custom" } }],
			},
		],
	};
}

postgres(
	"configuration OID, ordered map, trusted schemas, dictionary options and reader privileges",
	async ({ schema, pool, admin, reader }) => {
		await admin.query(ddl);
		const custom = customConfig(schema, pool);
		await expect(register(custom)).rejects.toThrow("SOURCE_INVALID");
		const create = "create text search configuration custom (copy=pg_catalog.english)";
		await admin.query(create);
		const run = await register(custom);
		await admin.query(
			"create text search dictionary local_dict (template=pg_catalog.simple, accept=true); alter text search configuration custom alter mapping for asciiword with local_dict",
		);
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		const mapped = await register(custom);
		await admin.query("alter text search dictionary local_dict (accept=false)");
		await expect(mapped(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query(`drop text search configuration custom; ${create}`);
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		const role = (await reader.query("select quote_ident(current_user) as name")).rows[0].name;
		await admin.query(`grant create on schema ${schema} to ${role}`);
		await expect(register(custom)).rejects.toThrow("SOURCE_INVALID");
	},
	"reader",
);

postgres(
	"thesaurus dictionaries cannot delegate to a reader-owned dictionary",
	async ({ schema, other, pool, admin, reader }) => {
		const role = (await reader.query("select quote_ident(current_user) as name")).rows[0].name;
		await admin.query(`${ddl};
 grant create on schema ${other} to ${role};
 create text search configuration custom (copy=pg_catalog.simple)`);
		await reader.query(`create text search dictionary ${other}.sub (template=pg_catalog.simple)`);
		const input = customConfig(schema, pool);
		const original = await register(input);
		await admin.query(`create text search dictionary th
 (template=pg_catalog.thesaurus, dictfile=thesaurus_sample, dictionary='${other}.sub');
 alter text search configuration custom alter mapping for asciiword with th`);
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
		await expect(original(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query(
			`alter text search configuration custom alter mapping for asciiword with ${other}.sub`,
		);
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
	},
	"reader",
);

postgres(
	"cloned templates are refused directly and through a thesaurus",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};
 create text search dictionary cloned (template=rolebook_query_fixture.copy_template);
 create text search configuration custom (copy=pg_catalog.simple);
 alter text search configuration custom alter mapping for asciiword with cloned`);
		const input = customConfig(schema, pool);
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(`create text search dictionary th
 (template=pg_catalog.thesaurus, dictfile=thesaurus_sample, dictionary='${schema}.cloned');
 alter text search configuration custom alter mapping for asciiword with th`);
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
	},
	"template",
);

postgres(
	"dimension identity must be immediate, total and unique across the full scan",
	async ({ schema, pool, admin }) => {
		await admin.query(ddl);
		const input = source(schema, pool);
		const options = { ...input, authorityTables: [], dimensions: [input.dimensions[0]] };
		await register(options);
		await admin.query("alter table labels drop constraint labels_pkey");
		for (const change of [
			"alter table labels add unique(tenant,doc) deferrable",
			"create unique index on labels(tenant,doc) where doc > 0",
			"create unique index on labels(tenant,(doc+1))",
			"alter table labels add unique(tenant,doc,title)",
			"alter table labels rename to parent; create table labels(primary key(tenant,doc)) inherits(parent)",
			`alter table labels rename to original;
 create table labels(like original) partition by list(tenant);
 create table leaf partition of labels default;
 alter table leaf add primary key(tenant,doc)`,
		]) {
			await admin.query(change);
			await expect(register(options)).rejects.toThrow("SOURCE_INVALID");
			await admin.query(
				"drop table labels cascade; create table labels(tenant text not null,doc int not null,title text)",
			);
		}
	},
);
