import { ok } from "node:assert/strict";
import type { RolebookPolicy } from "@rolebook/core";
import type { Pool, PoolClient, QueryArrayConfig } from "pg";
import driver from "pg/package.json" with { type: "json" };
import { type CatalogSession, qualifyCatalogSession } from "../src/catalog.js";
import { registerQuerySource } from "../src/index.js";
import type { ListContext, ListPage, QuerySource, ResolveAuthority } from "../src/types.js";
import { col } from "./fixtures.js";

export const DOCUMENTS = 20_000;
export const FOREIGN = 5_000;
export const PAGE = 25;
export const NAME = /^rb_catalog_v1_[a-f0-9]{32}$/;
export const isCatalog = (sql: string) => sql.includes("WITH RECURSIVE occupied");
export const grantedKeys = Array.from({ length: 400 }, (_, i) => String(DOCUMENTS - 50 * i));

export const context = {
	tenant: "a",
	actor: { type: "user", id: "alice" },
	session: "session",
} satisfies ListContext;

// The only qualified arrangement. The installed driver reports its own version.
export const direct: CatalogSession = {
	driver: driver.version,
	model: "dedicated",
	reset: "none",
	statementNames: "controlled",
};

// Eligibility belongs to a pool object. Two views over one pool let both arms
// share a physical session while only one of them names the statement.
export function view(pool: Pool, session?: CatalogSession) {
	const own = { connect: () => pool.connect() } as unknown as Pool;
	if (session) qualifyCatalogSession(own, session);
	return own;
}

export interface Call {
	readonly text: string;
	readonly name: string | undefined;
	readonly values: readonly unknown[];
	rows: number;
	bytes: number;
	ms: number;
	failed: boolean;
}
type Before = (call: Call, client: PoolClient) => unknown;

// Count every attempted driver call once, at the client the lease checked out.
export function observe(pool: Pool, session?: CatalogSession, before?: Before) {
	const calls: Call[] = [];
	const releases: boolean[] = [];
	const observed = {
		async connect() {
			const client = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				getTransactionStatus: client.getTransactionStatus.bind(client),
				async query(query: string | QueryArrayConfig) {
					const config = typeof query === "string" ? { text: query } : query;
					const call: Call = {
						text: config.text,
						name: "name" in config ? config.name : undefined,
						values: ("values" in config && config.values) || [],
						rows: 0,
						bytes: 0,
						ms: 0,
						failed: true,
					};
					calls.push(call);
					await before?.(call, client);
					const start = performance.now();
					try {
						const result: any = await client.query(query as QueryArrayConfig);
						call.failed = false;
						if (!Array.isArray(result)) {
							call.rows = result.rowCount ?? 0;
							for (const row of result.rows)
								for (const value of row) call.bytes += Buffer.byteLength(value ?? "");
						}
						return result;
					} finally {
						call.ms = performance.now() - start;
					}
				},
				release(destroy: boolean) {
					releases.push(destroy);
					client.release(destroy);
				},
			};
		},
	} as unknown as Pool;
	if (session) qualifyCatalogSession(observed, session);
	return { pool: observed, calls, releases };
}

// Small copies serve the tests that do not depend on the list length.
export const seed = (
	documents = DOCUMENTS,
	foreign = FOREIGN,
) => `create table documents(tenant text not null,doc int8 not null,created_at timestamptz not null,
 owner_id varchar(128) not null,primary key(tenant,doc));
 create table members(tenant text not null,person text not null,org text not null,primary key(tenant,person));
 insert into documents select 'a',i,timestamptz '2026-01-01 00:00Z'+i*interval '1 minute',
 case when i%50=0 then 'alice' else 'other'||(i%97) end from generate_series(1,${documents}) i;
 insert into documents select 'b',i,timestamptz '2026-01-01 00:00Z'+i*interval '1 minute','alice' from generate_series(1,${foreign}) i;
 insert into members values('a','alice','a'),('b','bob','b');
 create index documents_newest on documents(tenant,(owner_id::text collate "C"),created_at desc nulls last,doc asc);
 analyze documents;
 analyze members`;

export function source(schema: string): QuerySource {
	const tenant = col("tenant");
	return {
		schema,
		table: "documents",
		name: "documents",
		revision: "v1",
		tenant,
		key: col("doc", "int8"),
		type: "document",
		permission: "document:read",
		ancestors: [{ type: "organization", id: tenant }],
		facts: [{ fact: "ownerId", value: col("owner_id") }],
		observable: [{ name: "created", column: col("created_at", "timestamptz") }],
		orders: [{ name: "newest", parts: [{ column: "created", direction: "desc", nulls: "last" }] }],
	};
}

const policy: RolebookPolicy = {
	resources: {
		document: { actions: ["read"], parent: "organization" },
		organization: { actions: ["read"] },
	},
	roles: {
		member: {
			scope: "organization",
			rules: [
				{
					permission: "document:read",
					effect: "allow",
					where: {
						fact: "resource.ownerId",
						operator: "equals",
						value: { fact: "subject.id" },
					},
				},
			],
		},
	},
};

// One tenant-scoped membership lookup for every authority resolution.
const resolve: ResolveAuthority = async (lease) => {
	const subject = { ...lease.context.actor };
	const rows = await lease.read("members", [{ column: "person", equals: subject.id }]);
	return {
		policy,
		binding: {
			subject,
			assignments: rows.map((row) => ({
				subject,
				role: "member",
				scope: {
					resource: { type: "organization", id: String(row.org) },
					appliesTo: "descendants" as const,
				},
			})),
		},
	};
};

export type Mode = "database" | "checked";
const cursorKey = new Uint8Array(32).fill(0x11);
export function register(schema: string, pool: Pool, mode: Mode, root = source(schema)) {
	const common = {
		pool,
		source: root,
		resolve,
		cursorKey,
		authorityTables: [
			{
				schema,
				table: "members",
				name: "members",
				tenant: root.tenant,
				columns: [col("person"), col("org")],
			},
		],
	};
	return mode === "database"
		? registerQuerySource({
				...common,
				mode,
				strategy: "domain",
				equalityFacts: ["ownerId"],
			})
		: registerQuerySource({ ...common, mode, scanBudget: DOCUMENTS });
}
export type Executor = Awaited<ReturnType<typeof register>>;

export const pageInput = (after: string | null = null) => ({
	context,
	size: PAGE,
	order: "newest",
	...(after ? { after } : {}),
});
export async function drain(executor: Executor, next?: Executor) {
	const pages: ListPage[] = [];
	let after: string | null = null;
	do {
		// With a second arm, every cursor crosses to the other one.
		const arm: Executor = next && pages.length % 2 ? next : executor;
		const page: ListPage = await arm.page(pageInput(after));
		pages.push(page);
		after = page.cursor;
		ok(pages.length <= 20, "the listing did not end");
	} while (after);
	return pages;
}

export async function statements(client: Pick<PoolClient, "query">) {
	const { rows } = await client.query<{
		name: string;
		generic: string;
		custom: string;
		from_sql: boolean;
	}>(
		"select name,generic_plans::text generic,custom_plans::text custom,from_sql from pg_prepared_statements order by name",
	);
	return rows;
}
