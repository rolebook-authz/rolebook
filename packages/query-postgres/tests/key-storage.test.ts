import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { keyValue } from "../src/codecs.js";
import { captureContext } from "../src/descriptor.js";
import { registerQuerySource } from "../src/index.js";
import { keyExpression, qualified, quote } from "../src/sql.js";
import type { KeyCodec } from "../src/types.js";
import { col, simple, options } from "./fixtures.js";
import { authority, context } from "./lease-fixtures.js";
import { inspect, postgres, registry } from "./postgres.js";

const ids: Record<KeyCodec, [string, string, string]> = {
	text: ["\ue000", "\u{10000}", "other"],
	uuid: [
		"aaaaaaaa-0000-0000-0000-000000000000",
		"bbbbbbbb-0000-0000-0000-000000000000",
		"cccccccc-0000-0000-0000-000000000000",
	],
	int4: ["-2147483648", "2147483647", "0"],
	int8: ["-9223372036854775808", "9223372036854775807", "0"],
};
const codecs = ["text", "uuid", "int4", "int8"] as const;

test("codecs: an opaque uppercase actor cannot acquire a lowercase owner grant", () => {
	const auth = createAuthorizer({
		resources: { ticket: { actions: ["read"] } },
		roles: {
			reader: {
				scope: "ticket",
				rules: [
					{
						permission: "ticket:read",
						effect: "allow",
						where: { fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
					},
				],
			},
		},
	});
	const ref = { type: "ticket", id: "t" };
	for (const id of [ids.uuid[0], ids.uuid[0].toUpperCase()]) {
		const subject = { type: "user", id };
		const bound = auth.bind({
			subject,
			assignments: [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }],
		});
		expect(
			bound.check({
				permission: "ticket:read",
				resource: trustedResource(ref, [], { ownerId: ids.uuid[0] }),
			}).allowed,
		).toBe(id === ids.uuid[0]);
	}
});

postgres(
	"codecs: tenant and key cross-product, native order, collisions and foreign-only keys",
	async ({ schema, reader, admin, pool }) => {
		for (const tenantCodec of codecs)
			for (const keyCodec of codecs) {
				const table = `keys_${tenantCodec}_${keyCodec}`;
				const source = {
					...simple(schema),
					table,
					key: col("doc", keyCodec),
					tenant: col("tenant", tenantCodec),
				};
				const [tenant, foreign] = ids[tenantCodec];
				const [first, second, other] = ids[keyCodec];
				const r = registry(source);
				await admin.query(
					`create table ${table}(tenant ${tenantCodec},doc ${keyCodec},primary key(doc,tenant))`,
				);
				await admin.query(`insert into ${table} values ($1,$2),($1,$3),($4,$2),($4,$5)`, [
					tenant,
					first,
					second,
					foreign,
					other,
				]);
				const ctx = captureContext(
					{ tenant, actor: { type: "user", id: "a" }, session: "s" },
					tenantCodec,
				);
				const t = keyExpression(quote("tenant"), tenantCodec),
					k = keyExpression(quote("doc"), keyCodec);
				await inspect(reader, r, undefined, undefined, async (proof) => {
					const result = await reader.query(
						`select ${k}::text as id from ${proof.scans[qualified(source)]} where ${t}=${keyExpression("$1", tenantCodec)} order by ${k}`,
						[ctx.tenant],
					);
					expect(result.rows.map((row) => keyValue(keyCodec, row.id, "RESOURCE_INVALID"))).toEqual([
						first,
						second,
					]);
				});
				const run = await registerQuerySource({
					...options(source),
					pool,
					resolve: async () => authority([first, second, other]),
				});
				const q = { context: { ...context, tenant }, size: 1 };
				const page = await run.page(q);
				expect(page.keys).toEqual([first]);
				if (page.state !== "more") throw Error("missing position");
				expect(await run.pageWithTotal({ ...q, after: page.cursor })).toEqual({
					page: { keys: [second], state: "end", cursor: null },
					total: 2n,
				});
				expect(await run.checkKey(q.context, other)).toBeNull();
			}
	},
);

postgres(
	"version-and-rls: direct tenant codecs, quoted column, both setting forms and FORCE",
	async ({ schema, reader, admin }) => {
		for (const storage of [...codecs, "varchar"] as const) {
			const codec = storage === "varchar" ? "text" : storage;
			const table = `forced_${storage}`;
			const [tenant, other] = ids[codec];
			const source = { ...simple(schema), table, tenant: col('T"enant', codec) };
			const r = registry(source, [], "custom.tenant");
			await admin.query(
				`create table ${table}("T""enant" ${storage},doc text,primary key("T""enant",doc))`,
			);
			await admin.query(`insert into ${table} values ($1,'same'),($2,'same'),($2,'foreign')`, [
				tenant,
				other,
			]);
			const inactive = await inspect(reader, r);
			await admin.query(
				`alter table ${table} enable row level security;alter table ${table} force row level security`,
			);
			await expect(inspect(reader, r, inactive.admission, tenant)).rejects.toThrow(
				"SOURCE_CHANGED",
			);
			await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
			for (const arg of ["", ",true"]) {
				await admin.query(
					`create policy allowed on ${table} for select using ("T""enant"=current_setting('custom.tenant'${arg})::${codec})`,
				);
				const a = await inspect(reader, r);
				expect(a.admission.activeRls).toBe(true);
				await inspect(reader, r, a.admission, tenant, async (proof) => {
					const expr = keyExpression(quote(source.tenant.name), codec);
					const result = await reader.query(
						`select "doc" from ${proof.scans[qualified(source)]} where ${expr}=${keyExpression("$1", codec)} and current_setting('custom.tenant')=$2`,
						[tenant, tenant],
					);
					expect(result.rows).toEqual([{ doc: "same" }]);
				});
				await admin.query(`drop policy allowed on ${table}`);
			}
		}
	},
);

postgres(
	"version-and-rls: unproved permissive or restrictive authority policy invalidates the registry",
	async ({ schema, admin, reader }) => {
		await admin.query(`create table documents(tenant text not null,doc text primary key);
 create table members(tenant text not null,kind text);
 insert into members values ('a','allow'),('a','deny');
 alter table members enable row level security;
 alter table members force row level security;
 create policy tenant on members for select using (tenant=current_setting('app.tenant_id'));
 create policy harmless on members as restrictive for select using (true);
 create policy writer on members for update using(false)`);
		const source = simple(schema);
		const r = registry(source, [
			{ schema, table: "members", name: "members", tenant: source.tenant, columns: [col("kind")] },
		]);
		const a = await inspect(reader, r);
		await inspect(reader, r, a.admission, "a", async () => {
			expect(
				(await reader.query(`select kind from "${schema}"."members" where tenant=$1`, ["a"]))
					.rowCount,
			).toBe(2);
		});
		for (const kind of ["restrictive", "permissive"]) {
			await admin.query(
				`create policy hide on members as ${kind} for select using (kind <> 'deny')`,
			);
			await expect(inspect(reader, r, a.admission, "a")).rejects.toThrow("SOURCE_CHANGED");
			await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
			await admin.query("drop policy hide on members");
		}
	},
);

for (const omitted of ["FOR SELECT", "FOR ALL WITH CHECK (true)"]) {
	postgres(
		`version-and-rls: ${omitted} without USING cannot establish authority visibility`,
		async ({ schema, reader, admin }) => {
			await admin.query(`create table documents(tenant text not null,doc text primary key);
   create table members(tenant text not null,kind text);
   insert into members values ('a','allow'),('a','deny'),('b','other');
   alter table members enable row level security;
   alter table members force row level security;
   create policy omitted on members as permissive ${omitted};
   create policy guard on members as restrictive for select using (true)`);
			const source = simple(schema);
			const r = registry(source, [
				{
					schema,
					table: "members",
					name: "members",
					tenant: source.tenant,
					columns: [col("kind")],
				},
			]);
			const visible = async () =>
				(
					await reader.query(
						`select kind from "${schema}"."members" where tenant=$1 order by kind`,
						["a"],
					)
				).rows;
			// Independent visibility probe on the restricted reader, before admission.
			expect(await visible()).toEqual([]);
			await expect(inspect(reader, r)).rejects.toThrow("SOURCE_INVALID");
			for (const grant of ["true", "tenant=current_setting('app.tenant_id')"]) {
				await admin.query(`create policy explicit_grant on members for select using (${grant})`);
				const { admission } = await inspect(reader, r);
				expect(admission.activeRls).toBe(true);
				await inspect(reader, r, admission, "a", async () => {
					expect(await visible()).toEqual([{ kind: "allow" }, { kind: "deny" }]);
				});
				await admin.query("drop policy explicit_grant on members");
				expect(await visible()).toEqual([]);
				await expect(inspect(reader, r, admission, "a")).rejects.toThrow("SOURCE_CHANGED");
			}
		},
	);
}
