import { expect } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { registerQuerySource as register, type QueryLease } from "../src/index.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";
import { ddl, source } from "./select-source.js";

const data = `${ddl};alter table documents alter title set not null;
insert into documents values('a',0,'run run run',1),('a',1,'run',1),('a',2,'runs',2),('a',3,'running',42),('a',4,'run run',null),('a',5,'run',1),('b',1,'run',1);
insert into labels values('a',1,'a'),('a',2,'b'),('b',42,'private')`;
function continuation(page: { cursor: string | null }) {
	if (!page.cursor) throw Error("expected continuation");
	return page.cursor;
}
const q = { context };
const page = { context, size: 1 };
const project = { id: "root.id", label: "documents.title" } as const;
const order = [{ field: "documents.title", direction: "asc", nulls: "last" }] as const;
const search = { field: "root.title", text: "run" } as const;
const ranked = {
	project: { ...project, score: "rank" },
	search,
	order: [{ field: "rank", direction: "desc", nulls: "first" }, ...order],
	limit: 1,
} as const;
function checked(input: ReturnType<typeof source>) {
	const { strategy: _, ...common } = input;
	return { ...common, mode: "checked" } as const;
}

postgres(
	"size-one mixed rank and nullable joined title despite NOT NULL root title",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const { policy, binding } = authority(["1", "2", "3", "4"]);
		const bound = createAuthorizer(policy).bind(binding);
		const ids = (await admin.query("select doc from documents where tenant='a'")).rows
			.filter(
				({ doc }) =>
					bound.check({
						permission: "document:read",
						resource: trustedResource({ type: "document", id: String(doc) }, [], {}),
					}).allowed,
			)
			.map((r) => r.doc);
		const oracle = `select r.doc::text id,d.title as label,ts_rank(to_tsvector('english',r.title),plainto_tsquery('english','run'))::float8 score from documents r left join labels d on r.tenant=d.tenant and d.doc=r.l where r.tenant='a' and r.doc=any($1::int[]) and to_tsvector('english',r.title) @@ plainto_tsquery('english','run')`;
		const input = source(schema, pool);
		// Credit the root's NOT NULL title for list seeks. The same physical
		// name on the joined table must still allow missing rows.
		const orders = [
			{ name: "title", parts: [{ column: "title", direction: "asc", nulls: "last" }] },
		] as const;
		for (const strategy of ["domain", "occurring"] as const) {
			const db = await register({ ...input, source: { ...input.source, orders }, strategy });
			for (const nulls of ["first", "last"] as const) {
				const joined = { ...order[0], nulls };
				for (const score of [false, true]) {
					const expected = (
						await admin.query(
							`${oracle} order by ${score ? "score desc," : ""}d.title collate "C" asc nulls ${nulls},r.doc`,
							[ids],
						)
					).rows;
					let after = "";
					for (const [i, row] of expected.entries()) {
						const next = after ? { after } : {};
						const result = score
							? await db.select(q, { ...ranked, ...next, order: [ranked.order[0], joined] })
							: await db.select(q, {
									project: { id: "root.id" },
									order: [joined],
									limit: 1,
									...next,
								});
						expect(result.rows).toEqual([score ? row : { id: row.id }]);
						expect(result.state).toBe(i === expected.length - 1 ? "end" : "more");
						after = result.cursor ?? "";
					}
					expect(after).toBe("");
				}
			}
		}
	},
);

postgres(
	"an ad hoc ascending root order can seek on its proven non-null tuple",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const driver = instrument(pool);
		const db = await register(source(schema, driver.pool));
		const shape = {
			project: { id: "root.id" },
			order: [{ field: "root.title", direction: "asc", nulls: "last" }],
			limit: 1,
		} as const;
		const first = await db.select(q, shape);
		expect(first.rows).toEqual([{ id: "1" }]);
		const next = await db.select(q, { ...shape, after: continuation(first) });
		expect(next.rows).toEqual([{ id: "4" }]);
		const resume = driver.log.at(-2);
		expect(resume).toContain('r."doc"::pg_catalog.int4)) > (');
		expect(resume).not.toContain("UNION ALL");
	},
);

postgres(
	"equal-size tokens bind families, aliases, search, config and filters but survive deletion",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const input = { ...source(schema, pool), selectCursorBytes: 1024 } as const;
		const db = await register(input);
		const app = await register(checked(input));
		const invalidTime = [{ column: "time", equals: "294277-01-01 00:00:00+00" }] as const;
		await expect(
			app.projectPage({ ...page, where: invalidTime, after: "invalid" }, project),
		).rejects.toThrow("REQUEST_INVALID");
		await expect(
			db.select({ ...q, where: invalidTime }, { project, after: "invalid" }),
		).rejects.toThrow("REQUEST_INVALID");
		const list = continuation(await db.page(page));
		const ordinary = continuation(await app.page(page));
		const projected = continuation(await app.projectPage(page, project));
		const selected = continuation(await db.select(q, { project, limit: 1 }));
		expect(new Set([list, ordinary, projected, selected].map((c) => c.length)).size).toBe(1);
		for (const after of [projected, selected]) {
			for (const executor of [db, app])
				await expect(executor.page({ ...page, after })).rejects.toThrow("CURSOR_INVALID");
		}
		for (const after of [list, ordinary, selected])
			await expect(app.projectPage({ ...page, after }, project)).rejects.toThrow("CURSOR_INVALID");
		for (const after of [list, ordinary, projected])
			await expect(db.select(q, { project, after })).rejects.toThrow("CURSOR_INVALID");
		await expect(
			app.projectPage({ ...page, after: projected }, { key: "root.id" }),
		).rejects.toThrow("CURSOR_INVALID");
		const after = continuation(await db.select(q, ranked));
		await expect(db.select(q, { ...ranked, after, project: { key: "root.id" } })).rejects.toThrow(
			"CURSOR_INVALID",
		);
		for (const change of [
			{ search: { ...search, text: "runs" } },
			{ where: [{ column: "root.active", equals: null }] },
		] as const)
			await expect(db.select(q, { ...ranked, ...change, after })).rejects.toThrow("CURSOR_INVALID");
		const [id, title, ...others] = input.source.observable;
		const changed = await register({
			...input,
			source: {
				...input.source,
				observable: [
					id,
					{ ...title, searchConfig: { schema: "pg_catalog", name: "simple" } },
					...others,
				],
			},
		});
		await expect(changed.select(q, { ...ranked, after })).rejects.toThrow("CURSOR_INVALID");
		await admin.query("delete from documents where doc=4");
		const tail = await db.select(q, {
			...ranked,
			project: { score: "rank", label: "documents.title", id: "root.id" },
			limit: 10,
			after,
		});
		expect(tail.rows.map((r) => r.id)).toEqual(["1", "2", "3"]);
		expect(tail.cursor).toBeNull();
	},
);

postgres(
	"checked traversal consumes denials, validates all U and projects only grants in buffered order",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const batches: unknown[][] = [];
		const driver = instrument(pool, async (sql, _client, send, binds) => {
			const result = await send();
			if (sql.includes("LEFT JOIN ONLY")) {
				expect(sql).toContain("ANY(ARRAY[");
				batches.push(binds);
				result.rows.reverse();
			}
			return result;
		});
		const input = checked(source(schema, driver.pool));
		const args = {
			...input,
			source: {
				...input.source,
				facts: [{ fact: "title", value: input.source.observable[1].column }],
			},
			resolve: async (): Promise<ReturnType<typeof authority>> => ({
				...authority(["1", "2", "4"]),
				policy: {
					resources: { document: { actions: ["read"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [
								{
									permission: "document:read",
									effect: "allow",
									where: { fact: "resource.title", operator: "startsWith", value: "run" },
								},
							],
						},
					},
				},
			}),
		} as const;
		const app = await register({ ...args, scanBudget: 1 });
		const first = await app.projectPage(page, project);
		expect(first).toMatchObject({ rows: [], state: "incomplete" });
		expect(batches).toEqual([]);
		const second = await (
			await register({ ...args, scanBudget: 3 })
		).projectPage({ context, size: 3, after: continuation(first) }, project);
		expect(second).toMatchObject({
			rows: [
				{ id: "1", label: "a" },
				{ id: "2", label: "b" },
			],
			state: "incomplete",
		});
		expect(batches).toEqual([["a", "1", "2"]]);
		expect(await app.projectPage({ ...page, after: continuation(second) }, project)).toMatchObject({
			state: "more",
			rows: [{ id: "4", label: null }],
		});
		await admin.query("update documents set title=repeat('x',513) where doc=0");
		await expect(
			app.projectPage({ ...page, after: continuation(second) }, project),
		).rejects.toThrow("RESOURCE_INVALID");
	},
);

postgres(
	"projected key faults, oversized seals and commit faults never return a partial result",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		let fault = "";
		const driver = instrument(pool, async (sql, _client, send) => {
			if (sql === "COMMIT" && fault === "commit") throw Error("commit");
			const result = await send();
			if (sql.includes("ANY(ARRAY[")) {
				if (fault === "missing") result.rows.pop();
				if (fault === "extra") result.rows.push(result.rows[0]);
				if (fault === "duplicate") result.rows[1] = result.rows[0];
				if (fault === "foreign") result.rows[0][2] = "99";
				result.rowCount = result.rows.length;
			}
			return result;
		});
		const input = source(schema, driver.pool);
		const options = {
			...input,
			source: {
				...input.source,
				orders: [{ name: "title", parts: [{ column: "title", direction: "asc", nulls: "last" }] }],
			},
		} as const;
		const db = await register(options);
		const app = await register({ ...checked(input), source: options.source });
		for (fault of ["missing", "extra", "duplicate", "foreign"])
			await expect(app.projectPage({ context, size: 2 }, project)).rejects.toThrow(
				"RESOURCE_INVALID",
			);
		fault = "commit";
		for (const call of [
			() => app.projectPage(page, project),
			() => db.select(q, { project, limit: 1 }),
			() => db.aggregate(q, { project: { n: "count" }, group: [] }),
		]) {
			await expect(call()).rejects.toThrow("TRANSACTION_FAILED");
			expect(driver.releases.at(-1)?.destroy).toBe(true);
		}
		fault = "";
		await admin.query("update documents set title=repeat('x',3000)");
		const shape = {
			project,
			order: [{ field: "root.title", direction: "asc", nulls: "last" }],
		} as const;
		await expect(db.select(q, { ...shape, limit: 1 })).rejects.toThrow("PLAN_UNSUPPORTED");
		await expect(app.projectPage({ ...page, order: "title" }, project)).rejects.toThrow(
			"PLAN_UNSUPPORTED",
		);
		expect((await db.select(q, shape)).state).toBe("end");
	},
);

postgres(
	"authority, clock and relabel share one snapshot, then continuation sees revocation",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		let instant = 0n;
		const driver = instrument(pool, async (sql, client, send) => {
			if (sql.includes("LIMIT 4097")) {
				const result = await client.query(
					"select encode(timestamptz_send(transaction_timestamp()),'hex') t",
				);
				instant = Buffer.from(result.rows[0].t, "hex").readBigInt64BE() + 946684800000000n;
			}
			return send();
		});
		for (const mode of ["checked", "database"]) {
			await admin.query(
				"update labels set title='old' where tenant='a';insert into labels values('a',99,'member')",
			);
			const input = source(schema, driver.pool);
			const clocks: bigint[] = [];
			const resolve = async (lease: QueryLease) => {
				const members = await lease.read("documents", [{ column: "doc", equals: "99" }]);
				clocks.push(lease.instantMicros);
				if (members.length)
					await admin.query(
						"delete from labels where doc=99; update labels set title='new' where tenant='a'",
					);
				return authority(members.length ? ["1", "2"] : []);
			};
			const db = await register({ ...input, resolve });
			const app = await register({ ...checked(input), resolve });
			const get = (next: { after?: string }) =>
				mode === "checked"
					? app.projectPage({ ...page, ...next }, project)
					: db.select(q, { project, limit: 1, ...next });
			const first = await get({});
			expect(clocks).toEqual([instant]);
			expect(first.rows).toEqual([{ id: "1", label: "old" }]);
			expect(first.state).toBe("more");
			expect((await get({ after: continuation(first) })).rows).toEqual([]);
			expect(clocks[1]).toBe(instant);
			expect(clocks[1]).toBeGreaterThan(clocks[0] ?? instant);
		}
	},
);

postgres("a premature root limit loses authorized rows", async ({ schema, pool, admin }) => {
	await admin.query(data);
	const driver = instrument(pool, async (sql, client, send, binds) => {
		if (!sql.includes("LEFT JOIN ONLY")) return send();
		const mutant = sql.replace(
			/FROM (ONLY .*?\."documents") AS r WHERE/,
			"FROM (SELECT * FROM $1 ORDER BY doc LIMIT 2) AS r WHERE",
		);
		return client.query({ text: mutant, values: binds, rowMode: "array" });
	});
	const shape = { project, limit: 1 };
	expect((await (await register(source(schema, pool))).select(q, shape)).state).toBe("more");
	expect((await (await register(source(schema, driver.pool))).select(q, shape)).state).toBe("end");
});
