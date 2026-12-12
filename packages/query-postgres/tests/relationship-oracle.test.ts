import { expect } from "bun:test";
import {
	createAuthorizer,
	trustedResource,
	type RolebookPolicy,
	type BindInput,
} from "@rolebook/core";
import {
	registerQuerySource as register,
	type RelationshipFact,
	type ResolveAuthority,
} from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

for (const uuid of [false, true])
	for (const reversed of [false, true]) {
		postgres(
			`independent qualified ${uuid ? "contacts" : "watchers"} oracle, reverse=${reversed}`,
			async ({ schema, pool, admin, reader }) => {
				const id = (n: number) =>
					uuid
						? `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, "0")}`
						: `p${String(n).padStart(2, "0")}`;
				const codec = uuid ? "uuid" : "text",
					type = uuid ? "ticket" : "document",
					parent = uuid ? "queue" : "organization";
				const tenant = col("tenant", codec),
					key = col(uuid ? "ticket" : "doc", codec),
					target = col(uuid ? "owner_id" : "project_id", codec);
				const table = uuid ? "tickets" : "documents",
					edges = uuid ? "contacts" : "watchers";
				const context = { tenant: id(90), actor: { type: "user", id: id(80) }, session: "session" };
				const q = { context },
					page = { context, size: 20 };
				const bound = (name: string) =>
					uuid ? "" : `check(octet_length(${name})>=1 and octet_length(${name})<=128)`;
				await admin.query(`create type phase as enum ('active','inactive');
 create table ${table}(tenant ${codec} not null,${key.name} ${codec} not null ${bound(key.name)},${target.name} ${codec} not null ${bound(target.name)},queue_id ${codec} not null,b1 text,primary key(tenant,${key.name}));
 create table labels(tenant ${codec},id ${codec},label text,primary key(tenant,id));
 create table ${edges}(tenant ${codec} not null,l ${codec} not null,r ${codec} not null,status phase,role_name text,starts timestamptz,expires timestamptz) partition by list(tenant);
 create table local_edges partition of ${edges} for values in ('${id(90)}');
 create table other_edges partition of ${edges} default;
 create table coverage(tenant ${codec} primary key,ready bool not null) partition by list(tenant);
 create table markers partition of coverage default;
 insert into coverage values ('${id(90)}',true);
 ${[edges, "coverage"].map((t) => `alter table ${t} enable row level security;create policy scoped on ${t} using (tenant=current_setting('app.tenant_id')${uuid ? "::uuid" : ""});`).join("")}`);
				for (let i = 1; i <= 12; i++) {
					await admin.query(
						`insert into ${table} values ($1,$2,$3,$4,'x'),($5,$2,$3,$4,'foreign')`,
						[id(90), id(i), id(i + 20), id(90), id(91)],
					);
					await admin.query("insert into labels values($1,$2,'running'),($3,$2,'foreign')", [
						id(90),
						id(i + 20),
						id(91),
					]);
				}
				// All times are offsets from the actual reader transaction start. Update
				// before its first SELECT, preserving microseconds even on older servers.
				const mutations = {
					start: (sql: string) =>
						sql.replace(
							" <= pg_catalog.transaction_timestamp()",
							" < pg_catalog.transaction_timestamp()",
						),
					expiry: (sql: string) =>
						sql.replace(
							" > pg_catalog.transaction_timestamp()",
							" >= pg_catalog.transaction_timestamp()",
						),
					precedence: (sql: string) =>
						sql.replace(
							/AND \(\(e0\."starts"(.*?)timestamp\(\)\)/,
							'AND (e0."starts"$1timestamp()',
						),
				};
				let mutant: keyof typeof mutations | undefined;
				const driver = instrument(pool, async (sql, client, send, values) => {
					if (mutant && sql.includes(" AS e0 WHERE ")) {
						const altered = mutations[mutant](sql);
						if (altered === sql) throw Error("mutation missed");
						return client.query({ text: altered, values, rowMode: "array" });
					}
					if (!sql.startsWith("BEGIN")) return send();
					const pid = (await client.query("select pg_backend_pid() pid")).rows[0].pid;
					const result = await send();
					const start = (
						await reader.query("select xact_start::text t from pg_stat_activity where pid=$1", [
							pid,
						])
					).rows[0].t;
					await admin.query(`delete from ${edges}`);
					const rows = [
						[1, -1, 1],
						[1, -1, 1],
						[2, 0, 1],
						[3, 1, 1],
						[4, -1, -1],
						[5, -1, 0],
						[6, null, null],
						[7, null, 1],
						[8, -1, null],
						[9, -1, 1],
						[10, -1, 1],
						[11, -1, 1],
						[12, -1, 1],
					] as const;
					await admin.query(
						`insert into ${edges} select t,l,r,status::phase,role_name,$1::timestamptz+s*interval '1 microsecond',$1::timestamptz+x*interval '1 microsecond' from jsonb_to_recordset($2::jsonb) as a(t ${codec},l ${codec},r ${codec},status text,role_name text,s int,x int)`,
						[
							start,
							JSON.stringify(
								rows.map(([i, s, x]) => ({
									t: id(i === 12 ? 91 : 90),
									l: id(i === 11 ? 31 : 80),
									r: id(i === 11 ? 80 : i + 20),
									status: i === 9 ? "inactive" : i === 10 ? null : "active",
									role_name: i === 1 ? "admin" : "reader",
									s,
									x,
								})),
							),
						],
					);
					await admin.query(
						`insert into ${edges} values ($1,$2,$3,'active','Reader','-infinity','infinity')`,
						[id(90), id(80), id(29)],
					);
					return result;
				});
				const actor = { from: "actor", type: "user" } as const,
					root = { from: "column", column: target } as const;
				const edge: RelationshipFact = {
					schema,
					table: edges,
					tenant,
					fact: "linked",
					left: col("l", codec),
					leftValue: reversed ? root : actor,
					right: col("r", codec),
					rightValue: reversed ? actor : root,
					terms: [
						{ column: col("status", "enum"), values: ["active"] },
						{ column: col("role_name"), values: ["admin", "reader"] },
					],
					starts: { column: col("starts", "timestamptz"), nullIsOpen: true },
					expires: { column: col("expires", "timestamptz"), nullIsOpen: true },
					coverage: { schema, table: "coverage", tenant, ready: "ready" },
				};
				const permission = `${type}:read`;
				const policy: RolebookPolicy = {
					resources: {
						[type]: { parent: uuid ? parent : "project", actions: ["read"] },
						...(!uuid ? { project: { parent, actions: ["read"] } } : {}),
						[parent]: { actions: ["read"] },
					},
					roles: {
						reader: {
							scope: parent,
							rules: [
								{
									effect: "allow",
									permission,
									where: { fact: "resource.linked", operator: "exists", value: true },
								},
								{
									effect: "deny",
									permission,
									where: { fact: "resource.linked", operator: "equals", value: false },
								},
							],
						},
					},
				};
				const binding: BindInput = {
					subject: context.actor,
					assignments: [
						{
							subject: context.actor,
							role: "reader",
							scope: { resource: { type: parent, id: id(90) }, appliesTo: "descendants" },
						},
					],
				};
				let instant = 0n;
				const resolve: ResolveAuthority = async (lease) => {
					instant = lease.instantMicros;
					return { policy, binding: { ...binding, subject: lease.context.actor } };
				};
				const source = {
					...simple(schema),
					table,
					key,
					type,
					permission,
					tenant,
					ancestors: uuid
						? [{ type: parent, id: col("queue_id", codec) }]
						: [
								{ type: "project", id: target },
								{ type: parent, id: tenant },
							],
					relationships: [edge],
					observable: [
						{ name: "id", column: key },
						{ name: "target", column: target },
					],
				} as const;
				const input = {
					...options(source),
					source,
					pool: driver.pool,
					resolve,
					dimensions: [
						{
							name: "labels",
							schema,
							table: "labels",
							tenant,
							key: col("id", codec),
							from: "target",
							observable: [
								{
									name: "label",
									column: col("label"),
									searchConfig: { schema: "pg_catalog", name: "english" },
								},
							],
						},
					],
				} as const;
				const check = createAuthorizer(policy).bind(binding);
				const roots = (
					await admin.query(
						`select ${key.name} k,${target.name} target,queue_id from ${table} where tenant=$1 order by ${key.name}`,
						[id(90)],
					)
				).rows;
				// Separate tuple load and independent JS comparisons, no executor SQL,
				// no driver Date conversions or point mapper in the reference path.
				async function oracle(open: boolean) {
					const tuples = (
						await admin.query(
							`select tenant,l,r,status,role_name,encode(timestamptz_send(starts),'hex') s,encode(timestamptz_send(expires),'hex') x from ${edges}`,
						)
					).rows;
					const time = (v: string) => Buffer.from(v, "hex").readBigInt64BE() + 946684800000000n;
					return roots.map((row) => {
						const hits = tuples.filter(
							(e) =>
								e.tenant === context.tenant &&
								e.l === (reversed ? row.target : context.actor.id) &&
								e.r === (reversed ? context.actor.id : row.target) &&
								e.status === "active" &&
								["reader", "admin"].includes(e.role_name) &&
								(e.s === null ? open : time(e.s) <= instant) &&
								(e.x === null ? open : instant < time(e.x)),
						);
						const chain = [
							...(uuid ? [] : [{ type: "project", id: row.target }]),
							{ type: parent, id: row.queue_id },
						];
						const decision = check.check({
							permission,
							resource: trustedResource({ type, id: row.k }, chain, { linked: hits.length > 0 }),
						});
						return { key: row.k, decision, hits: hits.length };
					});
				}
				const project = { id: "root.id", label: "labels.label" } as const;
				for (const open of [true, false]) {
					const mapping = open
						? edge
						: {
								...edge,
								starts: { column: col("starts", "timestamptz") },
								expires: { column: col("expires", "timestamptz") },
							};
					const config = { ...input, source: { ...source, relationships: [mapping] } };
					const checked = await register({ ...config, mode: "checked" });
					for (const mode of ["checked", "domain", "occurring"] as const) {
						const db =
							mode === "checked"
								? undefined
								: await register({ ...config, mode: "database", strategy: mode });
						const exec = db ?? checked;
						const result = await exec.pageWithTotal(page);
						const reference = await oracle(open);
						const expected = reference.filter((r) => r.decision.allowed).map((r) => r.key);
						expect(expected).toEqual((reversed ? [11] : open ? [1, 2, 6, 7, 8] : [1, 2]).map(id));
						expect(result.page.keys).toEqual(expected);
						expect(result.total).toBe(BigInt(expected.length));
						expect(await exec.count(q)).toBe(result.total);
						expect((await exec.page(page)).keys).toEqual(expected);
						for (const r of reference)
							expect((await exec.checkKey(context, r.key))?.code).toBe(r.decision.code);
						const rows = expected.map((id) => ({ id, label: "running" }));
						if (db) {
							expect(
								(
									await db.select(q, {
										project,
										search: { field: "labels.label", text: "run" },
										order: [{ field: "rank", direction: "desc", nulls: "last" }],
									})
								).rows,
							).toEqual(rows);
							expect(
								(
									await db.aggregate(q, {
										group: ["labels.label"],
										project: { label: "labels.label", n: "count" },
									})
								).rows,
							).toEqual([{ label: "running", n: result.total }]);
							await expect(
								db.select(q, { project: { leak: "root.linked" } } as never),
							).rejects.toThrow("REQUEST_INVALID");
							await expect(
								db.select(q, {
									project,
									where: [{ column: "edges.status", equals: "active" }],
								} as never),
							).rejects.toThrow("REQUEST_INVALID");
						} else expect((await checked.projectPage(page, project)).rows).toEqual(rows);
						if (!reversed) {
							expect(reference.reduce((n, r) => n + r.hits, 0)).toBe(expected.length + 1);
							const first = await exec.page({ ...page, size: 1 });
							if (!first.cursor) throw Error("missing token");
							expect(
								(await exec.pageWithTotal({ ...page, after: first.cursor })).page.keys,
							).toEqual(expected.slice(1));
						}
					}
				}
				const checked = await register({ ...input, mode: "checked" });
				for (const actor of [
					{ ...context.actor, type: "team" },
					...(uuid ? [{ ...context.actor, id: context.actor.id.toUpperCase() }] : []),
				]) {
					const before = driver.log.length;
					await expect(checked.count({ context: { ...context, actor } })).rejects.toThrow(
						"AUTHORITY_INVALID",
					);
					expect(driver.log.slice(before).some((s) => s.includes('."coverage" WHERE '))).toBe(
						false,
					);
				}
				if (!reversed) {
					const domain = await register({ ...input, mode: "database", strategy: "domain" });
					const occurring = await register({ ...input, mode: "database", strategy: "occurring" });
					for (const exec of [checked, domain, occurring]) {
						for (const fault of ["start", "expiry", "precedence"] as const) {
							mutant = fault;
							const wrong = await exec.page(page);
							expect(wrong.keys).not.toEqual([1, 2, 6, 7, 8].map(id));
							if (fault === "start") expect(wrong.keys).not.toContain(id(2));
							if (fault === "expiry") expect(wrong.keys).toContain(id(5));
						}
						mutant = undefined;
					}
					const first = await checked.page({ ...page, size: 1 });
					if (!first.cursor) throw Error("missing token");
					for (const change of [
						{ revision: "next" },
						{ relationships: [{ ...edge, terms: [] }] },
					]) {
						const changed = await register({
							...input,
							mode: "checked",
							source: { ...source, ...change },
						});
						await expect(changed.page({ ...page, after: first.cursor })).rejects.toThrow(
							"CURSOR_INVALID",
						);
					}
				}
			},
			"reader",
		);
	}
