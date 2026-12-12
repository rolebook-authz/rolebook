import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource, type PolicyCondition } from "@rolebook/core";
import { captureOptions } from "../src/descriptor.js";
import { registerQuerySource as register, type RelationshipFact } from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { context, instrument } from "./lease-fixtures.js";
import { parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

const tenant = col("tenant"),
	key = col("v", "int4");
function role(schema: string) {
	return {
		schema,
		table: "roles",
		tenant,
		fact: "access",
		left: col("person"),
		leftValue: { from: "actor", type: "user" },
		right: col("target", "int4"),
		rightValue: { from: "key" },
		terms: [{ column: col("status"), values: ["active"] }],
		starts: { column: col("starts", "timestamptz") },
		expires: { column: col("expires", "timestamptz"), nullIsOpen: true },
		coverage: { schema, table: "markers", tenant, ready: "ready" },
		scalar: { column: col("val") },
	} as const satisfies RelationshipFact;
}
function source(schema: string, relationships: readonly RelationshipFact[] = [role(schema)]) {
	return {
		...simple(schema),
		key,
		ancestors: [{ type: "project", id: tenant }],
		relationships,
		observable: [
			{ name: "id", column: key },
			{ name: "flag", column: col("hit", "boolean") },
		],
	} as const;
}
const roots = `create table documents(tenant text not null,v int not null,hit boolean,primary key(tenant,v));
create table markers(tenant text primary key,ready boolean not null);
insert into markers values('a',true);`;
const columns =
	"tenant text not null,person text not null,target int not null,status text,starts timestamptz default '-infinity',expires timestamptz,val text";
const ddl = `${roots}create table roles(${columns}, unique(target,person,tenant) include(val));`;
const q = { context, size: 10 },
	project = { id: "root.id" } as const;
const present = { fact: "resource.access", operator: "exists", value: true } as const;
const member = {
	fact: "resource.access",
	operator: "oneOf",
	value: ["reader", "moderator"],
} as const;
const auth = (where: PolicyCondition = present, effect: "allow" | "deny" = "allow") =>
	parentAuthority(where, effect, "document", "project", "a");
test("scalar descriptors reject implicit identities, unsafe conversions and extraneous fields", () => {
	for (const scalar of [
		{ column: col("x", "int8") },
		{ column: col("x"), as: "id" },
		{ column: col("x", "int4"), as: "number" },
		{ column: col("x"), limit: 1 },
		{ column: col("status", "boolean") },
		...(["jsonb", "date", "numeric", "timestamptz"] as const).map((codec) => ({
			column: col("x", codec),
		})),
	]) {
		expect(() =>
			captureOptions(options(source("app", [{ ...role("app"), scalar } as RelationshipFact]))),
		).toThrow("SOURCE_INVALID");
	}
});

postgres(
	"scalar uniqueness precedes terms and pins the exact index and attached tree",
	async ({ schema, pool, admin }) => {
		await admin.query(`${roots}create table roles(${columns})`);
		const config = { ...options(source(schema)), pool, resolve: async () => auth() };
		for (const sql of [
			"unique(tenant,person,target,status)",
			"unique(tenant,person,target) deferrable",
			"unique(status) include(tenant,person,target)",
		]) {
			await admin.query(`alter table roles add constraint bad ${sql}`);
			await expect(register(config)).rejects.toThrow("SOURCE_INVALID");
			await admin.query("alter table roles drop constraint bad");
		}
		for (const def of [
			"(target) where status='active'",
			"((target+1))",
			"(person, status) include(target)",
		]) {
			await admin.query(`create unique index bad on roles ${def}`);
			await expect(register(config)).rejects.toThrow("SOURCE_INVALID");
			await admin.query("drop index bad");
		}
		await admin.query(
			"create unique index original on roles(target,person,tenant) include(status)",
		);
		const saved = await register(config);
		await admin.query("create unique index stronger on roles(target)");
		expect(await saved.count({ context })).toBe(0n);
		await admin.query("drop index original");
		await expect(saved.checkKey(context, "1")).rejects.toThrow("SOURCE_CHANGED");
		expect(await (await register(config)).count({ context })).toBe(0n);
		await admin.query(`drop table roles;create table roles(${columns}) partition by list(tenant);
 create table local_roles partition of roles default;
 create unique index local_only on local_roles(target);
 alter table roles enable row level security;
 create policy scoped on roles using (tenant=current_setting('app.tenant_id'))`);
		await expect(register(config)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(`create unique index attached on roles(tenant,target);
 insert into documents values('a',1,true);
 insert into roles(tenant,target,person,status,val) values('a',1,'u','active','reader')`);
		const partitioned = await register(config);
		expect(await partitioned.count({ context })).toBe(1n);
		await admin.query("alter table roles detach partition local_roles");
		await expect(partitioned.count({ context })).rejects.toThrow("SOURCE_CHANGED");
	},
	"reader",
);

postgres(
	"independent scalar oracle distinguishes missing, null, false EXISTS and qualifying membership under both effects",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl}alter table roles add constraint labels check(val in ('reader','moderator','guest'));
 insert into documents select 'a',i,true from generate_series(1,9) i;
 insert into roles(tenant,target,person,status,val) values
 ('b',1,'u','active','reader'),('a',1,'other','active','reader'),('a',2,'u','inactive','reader'),
 ('a',3,'u','active',null),('a',4,'u','active','reader'),('a',5,'u','active','guest'),('a',6,'u',null,'reader'),
 ('a',7,'u','active','moderator'),('a',8,'u','active','reader'),('a',9,'u','active','reader');
 update roles set expires='-infinity' where target=8;update roles set starts='infinity' where target=9`,
		);
		const { scalar, ...bool } = role(schema);
		const s = source(schema, [{ ...bool, fact: "linked" }, role(schema)]);
		const { rows: docs } = await admin.query("select v from documents where tenant='a' order by v");
		// Independent reads. This fixture uses only infinite and open clock endpoints.
		const { rows: edges } = await admin.query(
			"select tenant,person,target,status,starts::text,expires::text,val from roles",
		);
		const points = docs.map(({ v }) => {
			const row = edges.find(
				(e) =>
					e.tenant === "a" &&
					e.person === "u" &&
					e.target === v &&
					e.status === "active" &&
					e.starts === "-infinity" &&
					(e.expires === null || e.expires === "infinity"),
			);
			return trustedResource(
				{ type: "document", id: String(v) },
				[{ type: "project", id: "a" }],
				row ? { linked: true, access: row.val } : { linked: false },
			);
		});
		for (const where of [
			present,
			member,
			{ fact: "resource.access", operator: "equals", value: null },
			{
				all: [
					{ ...present, value: false },
					{ ...present, fact: "resource.linked" },
					{ fact: "resource.linked", operator: "equals", value: false },
				],
			},
		] as const) {
			for (const effect of ["allow", "deny"] as const) {
				const reference = auth(where, effect),
					bound = createAuthorizer(reference.policy).bind(reference.binding);
				const expected = points.map((resource) =>
					bound.check({ permission: "document:read", resource }),
				);
				const keys = points.filter((_, i) => expected[i]?.allowed).map((p) => p.ref.id);
				const config = {
					...options(s),
					source: s,
					pool,
					dimensions: [],
					resolve: async () => reference,
				} as const;
				const checked = await register(config);
				const rows = keys.map((id) => ({ id }));
				expect((await checked.projectPage(q, project)).rows).toEqual(rows);
				for (const strategy of ["checked", "domain", "occurring"] as const) {
					const run =
						strategy === "checked"
							? checked
							: await register({ ...config, mode: "database", strategy });
					for (const [i, p] of points.entries())
						expect((await run.checkKey(context, p.ref.id))?.code).toBe(expected[i]?.code);
					expect((await run.page(q)).keys).toEqual(keys);
					expect(await run.count({ context })).toBe(BigInt(keys.length));
					expect(await run.pageWithTotal(q)).toEqual({
						page: { keys, state: "end", cursor: null },
						total: BigInt(keys.length),
					});
					if ("select" in run) {
						expect((await run.select({ context }, { project })).rows).toEqual(rows);
						expect(
							(await run.aggregate({ context }, { project: { n: "count" }, group: [] })).rows,
						).toEqual([{ n: BigInt(keys.length) }]);
					}
				}
			}
		}
	},
);

postgres(
	"unobserved scalar validation covers denied prefixes, unread tails and only the selected point or U",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl}insert into documents select 'a',i,i<>1 from generate_series(1,4) i;
 insert into roles(tenant,target,person,status,val) select 'a',v,'u','active','reader' from documents;
 insert into roles(tenant,target,person,status,val) values('a',99,'u','active',repeat('x',513))`,
		);
		const s = { ...source(schema), facts: [{ fact: "visible", value: col("hit", "boolean") }] };
		const config = {
			...options(s),
			pool,
			resolve: async () => auth({ fact: "resource.visible", operator: "equals", value: true }),
		};
		const strict = await register({ ...config, mode: "database", strategy: "domain" });
		await expect(strict.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		for (const run of [
			await register(config),
			await register({ ...config, mode: "database", strategy: "occurring" }),
			await register({ ...config, mode: "database", strategy: "auto" }),
		]) {
			const first = await run.page({ context, size: 1 });
			expect(first.keys).toEqual(["2"]);
			if (!first.cursor) throw Error("expected continuation");
			for (const target of [1, 4]) {
				await admin.query("update roles set val=repeat('😀',257) where target=$1", [target]);
				await expect(run.page({ context, size: 1, after: first.cursor })).rejects.toThrow(
					"RESOURCE_INVALID",
				);
				await expect(run.pageWithTotal({ context, size: 1 })).rejects.toThrow("RESOURCE_INVALID");
				await expect(run.count({ context })).rejects.toThrow("RESOURCE_INVALID");
				await expect(run.checkKey(context, String(target))).rejects.toThrow("RESOURCE_INVALID");
				expect((await run.checkKey(context, "2"))?.allowed).toBe(true);
				expect(await run.count({ context, where: [{ column: "id", equals: "2" }] })).toBe(1n);
				await admin.query("update roles set val=repeat('😀',256) where target=$1", [target]);
			}
			await admin.query("delete from markers");
			await expect(run.count({ context, where: [{ column: "id", equals: "0" }] })).rejects.toThrow(
				"AUTHORITY_INVALID",
			);
			await expect(run.checkKey(context, "0")).rejects.toThrow("AUTHORITY_INVALID");
			await admin.query("insert into markers values('a',true)");
		}
	},
);

postgres(
	"typed scalar axes use private enum metadata, canonical identities and simultaneous pair observations",
	async ({ schema, other, admin, pool }) => {
		const uuid = "00000000-0000-0000-0000-0000000000ab";
		await admin.query(
			`${ddl}create type "Role.Label" as enum ('reader','guest');
 create domain role_kind as "Role.Label";
 alter table roles alter column val type role_kind using val::role_kind;
 alter table roles add column small int,add column large bigint,add column flag bool,add column owner uuid,add column label varchar(20);
 alter table documents add column val bigint;
 insert into documents select 'a',i,true,7 from generate_series(1,5)i;
 insert into roles(tenant,target,person,status,val,small,large,flag,owner,label) values
 ('a',1,'u','active','reader',7,7,false,'${uuid}','7'),
 ('a',2,'u','active','guest',7,8,true,null,'07'),
 ('a',3,'u','active',null,null,null,null,null,null),
 ('a',4,'u','active','guest',-2147483648,-9223372036854775808,false,null,'-2147483648');
 create type ${other}.different as enum ('other');
 create table ${other}.roles(tenant text not null,v int primary key,val ${other}.different not null);
 insert into ${other}.roles values('a',1,'other')`,
		);
		const edge = role(schema);
		const relationships: RelationshipFact[] = [
			{ ...edge, scalar: { column: col("val", "enum") } },
			{
				schema: other,
				table: "roles",
				tenant,
				left: key,
				leftValue: { from: "key" },
				coverage: "authoritative-table",
				fact: "external",
				scalar: { column: col("val", "enum") },
			},
			...(["small", "large"] as const).map((fact) => ({
				...edge,
				fact,
				scalar: { as: "id" as const, column: col(fact, fact === "small" ? "int4" : "int8") },
			})),
			...(["flag", "owner", "label"] as const).map((fact) => ({
				...edge,
				fact,
				scalar: {
					column: col(fact, fact === "flag" ? "boolean" : fact === "owner" ? "uuid" : "text"),
				},
			})),
		];
		const s = {
			...source(schema, relationships),
			facts: [{ fact: "local", value: col("val", "int8"), as: "id" }],
		} as const;
		const config = { ...options(s), pool };
		const eq = (
			name: string,
			value: string | boolean | { fact: `resource.${string}` },
		): PolicyCondition => ({ fact: `resource.${name}`, operator: "equals", value });
		const cases: [PolicyCondition, string[], string[]][] = [
			[{ all: [eq("external", "other"), eq("access", "reader"), eq("flag", false)] }, ["1"], []],
			[eq("flag", false), ["1", "4"], []],
			[eq("small", "-2147483648"), ["4"], ["small"]],
			[eq("large", "-9223372036854775808"), ["4"], ["large"]],
			[eq("owner", uuid), ["1"], ["owner"]],
			[eq("owner", uuid.toUpperCase()), [], ["owner"]],
			[eq("label", "07"), ["2"], ["label"]],
		];
		for (const [where, keys, equalityFacts] of cases) {
			const resolve = async () => auth(where);
			for (const strategy of ["checked", "domain", "occurring"] as const) {
				const run =
					strategy === "checked"
						? await register({ ...config, resolve })
						: await register({ ...config, mode: "database", strategy, resolve, equalityFacts });
				expect((await run.page(q)).keys).toEqual(keys);
				expect((await run.checkKey(context, "1"))?.allowed).toBe(keys.includes("1"));
			}
		}
		const pairs = {
			all: [
				eq("local", { fact: "resource.large" }),
				eq("small", { fact: "resource.label" }),
				eq("large", { fact: "resource.small" }),
			],
		};
		const pairConfig = {
			...config,
			mode: "database",
			resolve: async () => auth(pairs),
			equalityFacts: ["large", "small", "label", "local"],
		} as const;
		const strict = await register({ ...pairConfig, strategy: "domain" });
		await expect(strict.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		for (const strategy of ["occurring", "auto"] as const) {
			const run = await register({ ...pairConfig, strategy });
			expect((await run.page(q)).keys).toEqual(["1"]);
		}
		await admin.query(`alter type ${other}.different add value 'new'`);
		await expect(strict.checkKey(context, "0")).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"domain includes missing and nullable buckets even for impossible correlations",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl}alter table roles add column b boolean, add column required boolean not null;
 insert into documents values('a',1,true)`,
		);
		// Scope has two buckets. Two nullable booleans and two required ones
		// produce 2*4*4*3*3=288, dropping one nullable bucket would admit it.
		for (const nullable of [1, 2]) {
			const relationships = Array.from({ length: 4 }, (_, i) => ({
				...role(schema),
				fact: `b${i}`,
				scalar: { column: col(i < nullable ? "b" : "required", "boolean") },
			}));
			const resolve = async () =>
				auth({
					any: relationships.map(({ fact }) => ({
						...present,
						fact: `resource.${fact}` as const,
						value: false,
					})),
				});
			const config = {
				...options(source(schema, relationships)),
				pool,
				resolve,
				mode: "database",
			} as const;
			const domain = await register({ ...config, strategy: "domain" });
			if (nullable === 2)
				await expect(domain.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
			else expect(await domain.count({ context })).toBe(1n);
			expect(await (await register({ ...config, strategy: "auto" })).count({ context })).toBe(1n);
		}
	},
);

postgres(
	"scalar terms and coverage share a snapshot, cursor binds the output and changes are live",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl}alter table roles add column alternate text;
 insert into documents select 'a',i,true from generate_series(1,4)i;
 insert into roles(tenant,target,person,status,val) values('a',1,'u','active','reader'),('a',2,'u','active','reader'),('a',3,'u','inactive','guest'),('a',4,'u','active','guest')`,
		);
		let mutate = true;
		const driver = instrument(pool, async (sql, _client, send) => {
			const result = await send();
			if (mutate && sql.includes("bool_and") && sql.includes("markers")) {
				mutate = false;
				await admin.query(
					`update roles set status=case when target=2 then 'inactive' else 'active' end,val='moderator' where target>1`,
				);
			}
			return result;
		});
		const config = {
			...options(source(schema)),
			pool: driver.pool,
			mode: "database",
			strategy: "occurring",
			resolve: async () => auth(member),
		} as const;
		const run = await register(config);
		const first = await run.pageWithTotal({ context, size: 1 });
		expect(first.total).toBe(2n);
		expect(first.page.keys).toEqual(["1"]);
		if (!first.page.cursor) throw Error("missing cursor");
		const resumed = { context, size: 1, after: first.page.cursor };
		expect((await run.page(resumed)).keys).toEqual(["3"]);
		expect(await run.count({ context })).toBe(3n);
		expect((await run.checkKey(context, "2"))?.allowed).toBe(false);
		const changed = await register({
			...config,
			source: source(schema, [{ ...role(schema), scalar: { column: col("alternate") } }]),
		});
		await expect(changed.page(resumed)).rejects.toThrow("CURSOR_INVALID");
		await admin.query("delete from markers;truncate documents");
		await expect(run.page(q)).rejects.toThrow("AUTHORITY_INVALID");
	},
);

postgres(
	"point, checked and witness hydration reject inconsistent lookup wires and reuse the qualified predicate",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl}
 alter table roles alter column val set not null;
 alter table roles add constraint bounded check(octet_length(val)<=512);
 insert into documents values('a',1,true);
 insert into roles(tenant,target,person,status,val) values('a',1,'u','active','reader')`);
		let fault = "";
		const driver = instrument(pool, async (sql, _client, send, binds) => {
			const result = await send();
			if (!sql.includes("LEFT JOIN LATERAL")) return result;
			expect(sql).toContain('e0."status"');
			expect(sql).toContain(" <= pg_catalog.transaction_timestamp()");
			expect(sql).toContain(" > pg_catalog.transaction_timestamp()");
			expect(binds).toContain("active");
			if (!fault || !sql.includes('(f0.hit IS TRUE)::pg_catalog.text AS "c2"')) return result;
			const row = result.rows[0];
			if (fault === "miss") row[2] = "false";
			if (fault === "null") row[3] = null;
			if (fault === "mismatch") row[3] = "guest";
			return result;
		});
		const config = {
			...options(source(schema)),
			pool: driver.pool,
			resolve: async () => auth(member),
			dimensions: [],
		} as const;
		const checked = await register(config);
		const db = await register({ ...config, mode: "database", strategy: "occurring" });
		const start = driver.log.length;
		expect((await checked.checkKey(context, "1"))?.allowed).toBe(true);
		expect((await db.aggregate({ context }, { project: { n: "count" }, group: [] })).rows).toEqual([
			{ n: 1n },
		]);
		// One point and the discovery, hydration and aggregate statements.
		expect(driver.log.slice(start).filter((sql) => sql.includes("LEFT JOIN LATERAL"))).toHaveLength(
			4,
		);
		for (fault of ["miss", "null"]) {
			await expect(checked.checkKey(context, "1")).rejects.toThrow("RESOURCE_INVALID");
			await expect(checked.page(q)).rejects.toThrow("RESOURCE_INVALID");
		}
		fault = "mismatch";
		await expect(db.count({ context })).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("alter table roles drop constraint bounded");
		await expect(db.count({ context })).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"database statements skip only certified unused scalar joins and preserve lookup ordinals",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl}
 alter table roles add constraint labels check(val in ('reader','moderator'));
 insert into documents values('a',1,true);
 insert into roles(tenant,target,person,status,val) values('a',1,'u','active','reader')`);
		const unused = {
			...role(schema),
			fact: "unused",
			terms: [{ column: col("status"), values: ["inactive"] }],
		};
		const driver = instrument(pool);
		const config = {
			...options(source(schema, [unused, role(schema)])),
			pool: driver.pool,
			resolve: async () => auth(member),
			dimensions: [],
		} as const;
		const joins = () => driver.log.filter((sql) => sql.includes("LEFT JOIN LATERAL"));
		for (const strategy of ["domain", "occurring"] as const) {
			const run = await register({ ...config, mode: "database", strategy });
			driver.log.length = 0;
			expect((await run.pageWithTotal(q)).total).toBe(1n);
			expect((await run.select({ context }, { project })).rows).toEqual([{ id: "1" }]);
			expect(
				(await run.aggregate({ context }, { project: { n: "count" }, group: [] })).rows,
			).toEqual([{ n: 1n }]);
			// Only the three occurring witness batches hydrate the complete resource.
			const sql = joins();
			expect(sql).toHaveLength(strategy === "domain" ? 4 : 10);
			for (const statement of sql) {
				expect(statement).toContain("AS f1 ON true");
				expect(statement.includes("AS f0 ON true")).toBe(
					statement.includes("(f0.hit IS TRUE)::pg_catalog.text"),
				);
			}
			expect(sql.filter((s) => s.includes("AS f0 ON true"))).toHaveLength(
				strategy === "domain" ? 0 : 3,
			);
		}
		const checked = await register(config);
		driver.log.length = 0;
		expect((await checked.checkKey(context, "1"))?.allowed).toBe(true);
		expect((await checked.page(q)).keys).toEqual(["1"]);
		expect(joins()).toHaveLength(2);
		for (const statement of joins()) expect(statement).toContain("AS f0 ON true");
	},
);
