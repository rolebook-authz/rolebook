import { expect } from "bun:test";
import { admit } from "../src/admission.js";
import { decodeCatalog, fetchCatalog, preamble } from "../src/catalog.js";
import { fixedRowCertificate } from "../src/certificate.js";
import { qualified } from "../src/sql.js";
import { col, documents, simple, tickets } from "./fixtures.js";
import { inspect, postgres, registry } from "./postgres.js";

postgres(
	"catalog-admission: both example schemas, unread values and drift",
	async ({ schema, other, admin, reader, major }) => {
		await admin.query(`
 create type visibility as enum ('public','internal');
 create table documents(tenant text not null,doc text not null,project_id text not null,visibility visibility,archived boolean,has_archived boolean not null,title text,primary key(tenant,doc),
 constraint doc_len check(octet_length(doc)>=1 and octet_length(doc)<=128),
 check(octet_length(project_id)>=1 and octet_length(project_id)<=128));
 create type ${other}.priority as enum ('low','high');
 create table ${other}.tickets(tenant uuid,ticket uuid,queue_id uuid not null,owner_id uuid,has_owner boolean not null,priority ${other}.priority,subject varchar,created_at timestamptz,primary key(tenant,ticket));
 create table ${other}.documents(tenant text,doc text);
 insert into documents values ('a','same','p','public',true,true,'Mine'),('b','same','q','internal',null,false,'Other'),('b','foreign','q','public',false,true,'Foreign');
 insert into ${other}.tickets(tenant,ticket,queue_id,owner_id,has_owner,priority)
 select t::uuid,k::uuid,t::uuid,o::uuid,true,'high' from (values
 ('aaaaaaaa-0000-0000-0000-000000000000','11111111-0000-0000-0000-000000000000','aaaaaaaa-0000-0000-0000-000000000000'),
 ('bbbbbbbb-0000-0000-0000-000000000000','11111111-0000-0000-0000-000000000000','bbbbbbbb-0000-0000-0000-000000000000'),
 ('bbbbbbbb-0000-0000-0000-000000000000','22222222-0000-0000-0000-000000000000','aaaaaaaa-0000-0000-0000-000000000000')
 ) seed(t,k,o);
 `);
		const docs = registry(documents(schema)),
			service = registry(tickets(other));
		const a = await inspect(reader, docs);
		expect(a.major).toBe(major);
		expect(a.admission.storageCertified).toBe(true);
		expect(
			fixedRowCertificate(
				docs.source,
				{
					resources: {
						document: { actions: ["read"], parent: "project" },
						project: { actions: ["read"], parent: "organization" },
						organization: { actions: ["read"] },
					},
					roles: {},
				},
				a.admission.storageCertified,
			),
		).toBe(true);
		const b = await inspect(reader, service);
		expect(b.admission.storageCertified).toBe(true);
		expect(
			fixedRowCertificate(
				service.source,
				{
					resources: {
						ticket: { actions: ["read"], parent: "queue" },
						queue: { actions: ["read"] },
					},
					roles: {},
				},
				b.admission.storageCertified,
			),
		).toBe(true);
		const tenant = "aaaaaaaa-0000-0000-0000-000000000000";
		expect(
			(
				await reader.query(`select doc,project_id from "${schema}"."documents" where tenant=$1`, [
					"a",
				])
			).rows,
		).toEqual([{ doc: "same", project_id: "p" }]);
		expect(
			(
				await reader.query(`select ticket,owner_id from "${other}"."tickets" where tenant=$1`, [
					tenant,
				])
			).rows,
		).toEqual([{ ticket: "11111111-0000-0000-0000-000000000000", owner_id: tenant }]);
		const catalog = decodeCatalog(a.rows).catalog;
		expect(catalog.constraint.some((c) => c.kind === "n")).toBe(major === 18);
		expect(catalog.constraint.every((c) => c.enforced === (major === 18 ? true : null))).toBe(true);
		expect(admit(docs, [...a.rows].reverse(), a.admission).admission).toEqual(a.admission);
		await admin.query(
			"alter table documents add column unused int;create unique index secondary on documents(title);alter table documents add check(unused>0)",
		);
		await inspect(reader, docs, a.admission);
		await admin.query(
			"alter table documents drop constraint doc_len;alter table documents add constraint doc_len check(octet_length(doc)>=1 and octet_length(doc)<=128)",
		);
		await expect(inspect(reader, docs, a.admission)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query(`alter type ${other}.priority add value 'medium'`);
		await expect(inspect(reader, service, b.admission)).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"catalog-admission: schema and temporary shadows, quoted names and nested domains",
	async ({ schema, other, admin, reader }) => {
		await admin.query(`create domain short as varchar(256);
 create domain nested as short;
 create table documents(tenant varchar not null,doc bigint generated always as identity primary key, title nested,
 stored int generated always as (1) stored);
 create table ${other}.documents(tenant text not null,doc text not null,primary key(doc,tenant));
 create table "Odd"".table" ("Tenant" text not null,"d""oc" text not null,extra int);
 create unique index reversed on "Odd"".table" ("d""oc" text_pattern_ops,"Tenant") include(extra)`);
		const temp = await reader.query(
			"select has_database_privilege(current_database(),'TEMP') as ok",
		);
		if (temp.rows[0].ok)
			await reader.query("create temp table documents(x int);create temp table pg_class(x int)");
		const first = registry({
			...simple(schema),
			key: col("doc", "int8"),
			facts: [
				{ fact: "title", value: col("title") },
				{ fact: "stored", value: col("stored", "int4"), as: "id" },
			],
		});
		const second = registry(simple(other));
		const odd = registry({
			...simple(schema),
			table: 'Odd".table',
			key: col('d"oc'),
			tenant: col("Tenant"),
		});
		const a = await inspect(reader, first);
		expect(a.admission.storageCertified).toBe(true);
		expect((await inspect(reader, odd)).admission.scans[qualified(odd.source)]).toBe(
			`ONLY "${schema}"."Odd"".table"`,
		);
		const b = await inspect(reader, second);
		await admin.query(
			`drop table ${other}.documents;create table ${other}.documents(tenant text not null,doc text not null primary key)`,
		);
		await expect(inspect(reader, second, b.admission)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query("alter table documents alter column title type varchar(256)");
		await expect(inspect(reader, first, a.admission)).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"catalog-admission: incomplete or incompatible evidence never qualifies",
	async ({ schema, admin, reader, major }) => {
		const r = registry(simple(schema));
		const cases = [
			"create table documents(tenant text not null,wrong text primary key)",
			"create table documents(tenant text,doc text primary key)",
			"create table documents(tenant text not null,doc text unique)",
			"create table documents(tenant text not null unique,doc text not null)",
			"create table documents(tenant text not null,doc text not null);create unique index partial on documents(doc) where doc<>''",
			"create table documents(tenant text not null,doc text not null);create unique index expr on documents(lower(doc))",
			"create table documents(tenant text not null,doc text not null);create unique index included on documents(tenant) include(doc)",
			"create table documents(tenant text not null,doc text not null unique deferrable)",
			"create table documents(tenant text not null,doc char(10) primary key)",
			"create unlogged table documents(tenant text not null,doc text primary key)",
			"create table documents(tenant text not null,doc text primary key);create table derived() inherits(documents)",
			"create table documents(tenant text not null,doc text not null) partition by list(tenant);create table child partition of documents default;create unique index local_only on child(doc)",
		];
		if (major === 18)
			cases.push(
				"create table documents(tenant text,doc text primary key); alter table documents add constraint tenant_required not null tenant not valid",
			);
		if ((await admin.query("select 1 from pg_collation where collprovider='i' limit 1")).rowCount) {
			await admin.query(
				"create collation insensitive(provider=icu,locale='und-u-ks-level2',deterministic=false)",
			);
			cases.push(
				"create table documents(tenant text collate insensitive not null,doc text primary key)",
				"create table documents(tenant text not null,doc text not null);create unique index locale on documents(doc collate insensitive)",
			);
		}
		if (
			(
				await admin.query(
					"select 1 from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname='public' and typname='citext'",
				)
			).rowCount
		)
			cases.push("create table documents(tenant text not null,doc public.citext primary key)");
		for (const ddl of cases) {
			await admin.query(ddl);
			await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
			await admin.query("drop table documents cascade");
		}
		await admin.query("create view documents as select 'a'::text tenant,'b'::text doc");
		await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
	},
);

postgres(
	"catalog-admission: partition counterparts, local attnums, child roots and detach",
	async ({ schema, reader, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc bigint not null,primary key(tenant,doc)) partition by list(tenant);
 create table sub partition of documents for values in ('a') partition by range(doc);
 create table leaf(doc bigint not null,tenant text not null);
 alter table sub attach partition leaf default;
 create table rest partition of documents default;
 insert into documents values('a',1),('z',1)`);
		const source = { ...simple(schema), key: col("doc", "int8") };
		const r = registry(source);
		const a = await inspect(reader, r);
		expect(a.admission.storageCertified).toBe(true);
		expect(a.admission.scans[qualified(source)]).toBe(qualified(source));
		await expect(inspect(reader, registry({ ...source, table: "leaf" }))).rejects.toThrow(
			"SOURCE_INVALID",
		);
		const mutated = a.rows.map((row) => {
			if (row[5] !== "link") return row;
			const v = JSON.parse(String(row[6]));
			v[2] = true;
			return [...row.slice(0, 6), JSON.stringify(v), ...row.slice(7)];
		});
		expect(() => admit(r, mutated)).toThrow("SOURCE_INVALID");
		await admin.query("alter table sub detach partition leaf");
		await expect(inspect(reader, r, a.admission)).rejects.toThrow("SOURCE_CHANGED");
		const b = await inspect(reader, r);
		await admin.query("alter table sub attach partition leaf default");
		await expect(inspect(reader, r, b.admission)).rejects.toThrow("SOURCE_CHANGED");
		if (
			(
				await admin.query(
					"select 1 from pg_foreign_server where srvname='rolebook_fixture' and has_server_privilege(oid,'USAGE')",
				)
			).rowCount
		) {
			await admin.query(
				"create table members(tenant text not null) partition by list(tenant); create foreign table remote partition of members default server rolebook_fixture",
			);
			await expect(
				inspect(
					reader,
					registry(source, [
						{ schema, table: "members", name: "members", tenant: source.tenant, columns: [] },
					]),
				),
			).rejects.toThrow("SOURCE_INVALID");
		}
	},
);

postgres(
	"catalog-admission: empty, incomplete and version-incompatible records fail closed",
	async ({ schema, admin, reader, major }) => {
		await admin.query("create table documents(tenant text not null,doc text primary key)");
		const r = registry(simple(schema));
		const a = await inspect(reader, r);
		const replace = (i: number, x: unknown) =>
			a.rows.map((row) => row.map((v, j) => (j === i ? x : v)));
		for (const rows of [
			[],
			a.rows.slice(1),
			replace(0, "120000"),
			replace(0, "190000"),
			replace(1, "LATIN1"),
			replace(2, "SQL_ASCII"),
			replace(4, "0"),
			replace(5, "unknown"),
			replace(6, "null"),
			replace(6, "[]"),
		]) {
			expect(() => admit(r, rows)).toThrow("SOURCE_INVALID");
		}
		expect(() => admit(r, replace(3, "changed"), a.admission)).toThrow("SOURCE_CHANGED");
		expect(() => admit(registry({ ...r.source, revision: "v2" }), a.rows, a.admission)).toThrow(
			"SOURCE_CHANGED",
		);
		for (const [kind, position, value] of [
			["coll", 1, false],
			["slot", 5, false],
			["slot", 12, "user"],
			["slot", 13, "bad_ops"],
			["constraint", 5, false],
			["constraint", 6, major === 18 ? null : true],
		] as const) {
			const rows = a.rows.map((row) => {
				if (row[5] !== kind) return row;
				const v = JSON.parse(String(row[6]));
				v[position] = value;
				return [...row.slice(0, 6), JSON.stringify(v), ...row.slice(7)];
			});
			expect(() => admit(r, rows)).toThrow("SOURCE_INVALID");
		}
	},
);

postgres(
	"catalog-admission: pin the shortest identity and ignore domain promises",
	async ({ schema, reader, admin }) => {
		await admin.query(`create domain identifier as text not null check(octet_length(value)>=1 and octet_length(value)<=128);
 create table documents(tenant text not null,doc identifier,amount numeric, day date, at_time timestamptz, metadata jsonb);
 create unique index composite on documents(tenant,doc);
 create unique index shortest on documents(doc);
 create unique index alternate on documents(doc)`);
		const source = {
			...simple(schema),
			observable: [
				{ name: "amount", column: col("amount", "numeric") },
				{ name: "day", column: col("day", "date") },
				{ name: "instant", column: col("at_time", "timestamptz") },
			],
		};
		const r = registry(source, [
			{
				schema,
				table: "documents",
				name: "authority",
				tenant: source.tenant,
				columns: [col("metadata", "jsonb"), col("amount", "numeric")],
			},
		]);
		await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
		await admin.query("alter table documents alter column doc set not null");
		const a = await inspect(reader, r);
		expect(a.admission.storageCertified).toBe(false);
		expect(a.admission.identityIndex).toBe(
			Number((await admin.query("select 'shortest'::regclass::oid as id")).rows[0].id),
		);
		await admin.query("drop index shortest");
		await expect(inspect(reader, r, a.admission)).rejects.toThrow("SOURCE_CHANGED");
		await inspect(reader, r);
	},
);

postgres(
	"catalog-admission: mixed-case PG_ schema is distinct from system schemas",
	async ({ other, admin, reader }) => {
		const schema = `PG_${other}`;
		await admin.query(`alter schema ${other} rename to "${schema}"`);
		try {
			await admin.query(`create table "${schema}".documents(tenant text not null,doc text primary key);
   insert into "${schema}".documents values ('a','mine'),('b','other')`);
			const source = simple(schema);
			const r = registry(source);
			const { admission } = await inspect(reader, r);
			await inspect(reader, r, admission, "a", async (proof) => {
				const scan = proof.scans[qualified(source)];
				expect(scan).toBe(`ONLY "${schema}"."documents"`);
				expect(
					(await reader.query(`select "doc" from ${scan} where "tenant"=$1`, ["a"])).rows,
				).toEqual([{ doc: "mine" }]);
			});
		} finally {
			await admin.query(`alter schema "${schema}" rename to ${other}`);
		}
	},
);

postgres(
	"catalog-admission: an installed extension cannot supply the tenant namespace",
	async ({ schema, reader, admin }) => {
		await admin.query("create table documents(tenant text not null,doc text primary key)");
		const extension = await reader.query(
			"select extname from pg_catalog.pg_extension where extname in ('citext','postgres_fdw')",
		);
		for (const { extname } of extension.rows) {
			const collision = registry(simple(schema), [], `${extname}.tenant`);
			await expect(inspect(reader, collision)).rejects.toThrow("SOURCE_INVALID");
			// A stale active registration must never set an extension's parameter.
			try {
				await reader.query(preamble(collision));
				expect(await fetchCatalog(reader, collision, { activeRls: true }, "a")).toEqual([]);
				const setting = await reader.query("select current_setting($1,true) as value", [
					collision.tenantSetting,
				]);
				expect(setting.rows).toEqual([{ value: null }]);
			} finally {
				await reader.query("ROLLBACK");
			}
		}
		const r = registry(simple(schema), [], "our_app.tenant");
		const { rows, admission } = await inspect(reader, r);
		// Model a newly loaded module exposing a GUC in a formerly free namespace.
		const header = rows[0];
		if (!header) throw Error("missing catalog records");
		const drift = [
			...rows,
			[...header.slice(0, 5), "namespace", JSON.stringify(["our_app"]), ...header.slice(7)],
		].map((row) => [...row.slice(0, 7), String(rows.length + 1), row[8]]);
		expect(() => admit(r, drift, admission)).toThrow("SOURCE_CHANGED");
	},
);
