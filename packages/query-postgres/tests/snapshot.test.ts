import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { registerQuerySource } from "../src/index.js";
import { registerSnapshot, unixMicros } from "../src/lease.js";
import type { QueryLease } from "../src/types.js";
import { col } from "./fixtures.js";
import { authority, config, context, instrument, readMembers, tables } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

test("database clock converts signed PostgreSQL microseconds without floating point", () => {
	expect(unixMicros("ffffffffffffffff")).toBe(946684799999999n);
	expect(unixMicros("0000000000000000")).toBe(946684800000000n);
	expect(unixMicros("0020000000000001")).toBe(946684800000000n + 2n ** 53n + 1n);
});

for (const rls of [false, true])
	postgres(
		`same-snapshot: revocation, insert, delete and reparent, RLS=${rls}`,
		async ({ admin, schema, pool }) => {
			await admin.query(`${tables};
	alter table documents add column parent text;
	insert into members values ('a','u','old'),('a','u','keep'),('b','u','foreign');
	insert into documents values ('a','old','p'),('a','keep','p'),('b','keep','foreign');
	${
		rls
			? ["documents", "members"]
					.map(
						(t) => `alter table ${t} enable row level security;
	alter table ${t} force row level security;
	create policy tenant_only on ${t} using (tenant=current_setting('app.tenant_id'));`,
					)
					.join("")
			: ""
	}`);
			const barrier = Promise.withResolvers<undefined>(),
				resume = Promise.withResolvers<undefined>();
			const driver = instrument(pool);
			let calls = 0;
			const run = await registerSnapshot(
				config(schema, driver.pool, async (lease) => {
					calls++;
					const rows = await readMembers(lease);
					if (calls === 1) {
						barrier.resolve(undefined);
						await resume.promise;
						expect(await readMembers(lease)).toEqual(rows);
					}
					return authority(rows.map((r) => String(r.doc)));
				}),
			);
			expect(driver.log).toHaveLength(3);
			// Fixture-only point checks make the authorized total observable
			// without depending on the later page or traversal implementation.
			const observe = () =>
				run(context, async ({ client, bound }) => {
					const { rows } = await client.query<{ doc: string; parent: string }>(
						`select doc, parent from ${schema}.documents where tenant=$1 order by doc collate "C"`,
						[context.tenant],
					);
					const granted = rows.filter(
						({ doc }) =>
							bound.check({
								permission: "document:read",
								resource: trustedResource({ type: "document", id: doc }, []),
							}).allowed,
					);
					return {
						items: rows.map(({ doc, parent }) => `${doc}/${parent}`),
						first: granted[0]?.doc,
						total: BigInt(granted.length),
					};
				});
			const first = observe();
			try {
				await Promise.race([barrier.promise, first]);
				await admin.query(`begin; set local app.tenant_id='a';
			delete from members where tenant='a';
			delete from documents where tenant='a' and doc='old';
			update documents set parent='q' where tenant='a' and doc='keep';
			insert into documents values ('a','new','p'),('a','next','p'); commit`);
			} finally {
				resume.resolve(undefined);
			}
			expect(await first).toEqual({ items: ["keep/p", "old/p"], first: "keep", total: 2n });
			const start = driver.log.length;
			expect(await observe()).toEqual({
				items: ["keep/q", "new/p", "next/p"],
				first: undefined,
				total: 0n,
			});
			expect(driver.log.length - start).toBe(5);
			expect(calls).toBe(2);
			expect(driver.connects).toBe(3);
			expect(driver.releases.map((r) => [r.destroy, r.pending])).toEqual([
				[false, 0],
				[false, 0],
				[false, 0],
			]);
		},
	);

postgres(
	"instant-boundary: store t-1, t and t+1 before the first snapshot and verify one read-only backend",
	async ({ admin, reader, pool, schema }) => {
		await admin.query(
			`${tables}; alter table members add column expires timestamptz; insert into documents select 'a',i::text from generate_series(-1,260) i`,
		);
		const pids = new Set<number>();
		const clocks = new Set<bigint>();
		let registered = false;
		const driver = instrument(pool, async (sql, client, send) => {
			if (!registered || sql === "ROLLBACK") return send();
			if (sql.startsWith("BEGIN")) {
				// Get PID outside the transaction. Once BEGIN has run, the same-role
				// observer can read xact_start without taking the reader's snapshot.
				const {
					rows: [{ pid }],
				} = await client.query("select pg_backend_pid() as pid");
				pids.add(pid);
				const result = await send();
				const {
					rows: [{ start }],
				} = await reader.query(
					"select xact_start::text as start from pg_stat_activity where pid=$1",
					[pid],
				);
				if (!start) throw Error("missing reader transaction");
				await admin.query(
					`insert into members select 'a','u',i::text,$1::timestamptz+i*interval '1 microsecond' from generate_series(-1,1) i`,
					[start],
				);
				return result;
			}
			if (sql.includes("WITH RECURSIVE")) return send();
			const {
				rows: [state],
			} =
				await client.query(`select pg_backend_pid() as pid,current_setting('transaction_isolation') as isolation,
			current_setting('transaction_read_only') as ro,
			(transaction_timestamp()::date - date '1970-01-01')::text as days,
			to_char(transaction_timestamp(),'SSSS.US') as instant`);
			expect([state.ro, state.isolation]).toEqual(["on", "repeatable read"]);
			pids.add(state.pid);
			clocks.add(BigInt(state.days) * 86400000000n + BigInt(state.instant.replace(".", "")));
			return send();
		});
		const resolve = async (lease: QueryLease) => {
			const rows = await lease.read("members", [{ column: "expires", op: "gt", at: "instant" }]);
			expect(rows.map((r) => r.doc)).toEqual(["1"]);
			expect(
				(await lease.read("members", [{ column: "expires", op: "lte", at: "instant" }]))
					.map((r) => r.doc)
					.sort(),
			).toEqual(["-1", "0"]);
			clocks.add(lease.instantMicros);
			return authority(rows.map((r) => String(r.doc)));
		};
		const opts = config(schema, driver.pool, resolve);
		opts.authorityTables[0]?.columns.push(col("expires", "timestamptz"));
		const run = await registerQuerySource(opts);
		registered = true;
		expect(await run.pageWithTotal({ context, size: 1 })).toEqual({
			page: { keys: ["1"], state: "end", cursor: null },
			total: 1n,
		});
		expect(driver.log.filter((sql) => sql.includes(" AS r WHERE "))).toHaveLength(3);
		expect(pids.size).toBe(1);
		expect(clocks.size).toBe(1);
	},
);

for (const rls of [false, true])
	postgres(
		`public same-snapshot and overhead-and-proof, RLS=${rls}`,
		async ({ schema, pool, admin }) => {
			await admin.query(`${tables};
 alter table documents add column parent text not null, add constraint bounded check(octet_length(doc)>=1 and octet_length(doc)<=128);
 insert into documents values ('a','a','p'),('a','b','p'),('b','a','q'),('b','foreign','p');
 insert into members values ('a','u','p'),('b','u','q');
 create table teams(like members); create table assignments(like members);
 ${
		rls
			? ["documents", "members"]
					.map(
						(
							t,
						) => `alter table ${t} enable row level security; alter table ${t} force row level security;
 create policy tenant_only on ${t} using (tenant=current_setting('app.tenant_id'));`,
					)
					.join("")
			: ""
 }`);
			const driver = instrument(pool);
			const paused = Promise.withResolvers<undefined>(),
				resume = Promise.withResolvers<undefined>();
			let calls = 0;
			const opts = config(schema, driver.pool, async (lease) => {
				const rows = await readMembers(lease);
				if (++calls === 1) {
					paused.resolve(undefined);
					await resume.promise;
					expect(await readMembers(lease)).toEqual(rows);
				}
				return {
					policy: {
						resources: {
							project: { actions: ["read"] },
							document: { parent: "project", actions: ["read"] },
						},
						roles: {
							reader: {
								scope: "project",
								rules: [{ permission: "document:read", effect: "allow" }],
							},
						},
					},
					binding: {
						subject: context.actor,
						assignments: rows.map((r) => ({
							subject: context.actor,
							role: "reader",
							scope: {
								resource: { type: "project", id: String(r.doc) },
								appliesTo: "descendants" as const,
							},
						})),
					},
				};
			});
			for (const table of ["teams", "assignments"])
				opts.authorityTables.push({
					schema,
					name: table,
					table,
					tenant: col("tenant"),
					columns: [col("person")],
				});
			const source = { ...opts.source, ancestors: [{ type: "project", id: col("parent") }] };
			await admin.query(
				"alter table documents add check(octet_length(parent)>=1 and octet_length(parent)<=128)",
			);
			const run = await registerQuerySource({ ...opts, source });
			expect(driver.log).toHaveLength(3);
			const q = { context, size: 1 };
			const first = run.pageWithTotal(q);
			try {
				await Promise.race([paused.promise, first]);
				await admin.query(`begin;set local app.tenant_id='a';delete from members where tenant='a';
 delete from documents where tenant='a' and doc='a';
 update documents set parent='q' where tenant='a' and doc='b';
 insert into documents values ('a','c','p'),('a','d','p'),('a','e','p');commit`);
			} finally {
				resume.resolve(undefined);
			}
			const result = await first;
			expect(result.total).toBe(2n);
			expect(result.page.keys).toEqual(["a"]);
			if (result.page.state !== "more") throw Error("missing continuation");
			const after = result.page.cursor;
			driver.log.length = 0;
			expect(await run.page({ ...q, after })).toEqual({ keys: [], state: "end", cursor: null });
			expect(driver.log).toHaveLength(5);
			expect(driver.log.filter((sql) => sql.includes("WITH RECURSIVE"))).toHaveLength(1);
			expect(await run.pageWithTotal({ ...q, after })).toEqual({
				total: 0n,
				page: { keys: [], state: "end", cursor: null },
			});
			await admin.query(
				"begin;set local app.tenant_id='a';insert into members values ('a','u','p');commit",
			);
			expect(await run.pageWithTotal({ ...q, after, size: 4 })).toEqual({
				total: 3n,
				page: { keys: ["c", "d", "e"], state: "end", cursor: null },
			});
			expect(calls).toBe(4);
			expect(driver.connects).toBe(5);
			expect(driver.releases.every((r) => !r.pending && !r.listeners && !r.destroy)).toBe(true);
			await admin.query("alter table documents drop constraint bounded");
			await expect(run.page(q)).rejects.toThrow("SOURCE_CHANGED");
			expect(calls).toBe(4);
		},
	);
