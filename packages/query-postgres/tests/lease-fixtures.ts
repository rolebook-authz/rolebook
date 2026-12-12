import type { BindInput, RolebookPolicy } from "@rolebook/core";
import type { Pool, PoolClient, QueryArrayConfig } from "pg";
import type { ListContext, QueryLease, ResolveAuthority } from "../src/types.js";
import { col, options, simple } from "./fixtures.js";

export const context = {
	tenant: "a",
	actor: { type: "user", id: "u" },
	session: "session",
} satisfies ListContext;
export const policy: RolebookPolicy = {
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: { scope: "document", rules: [{ permission: "document:read", effect: "allow" }] },
	},
};
export function authority(ids: string[] = []) {
	const subject = { ...context.actor };
	const binding: BindInput = {
		subject,
		assignments: ids.map((id) => ({
			subject,
			role: "reader",
			scope: { resource: { type: "document", id }, appliesTo: "self" },
		})),
	};
	return { policy, binding };
}
export function config(
	schema: string,
	pool: Pool,
	resolve: ResolveAuthority = async () => authority(),
) {
	const source = simple(schema);
	return {
		...options(source),
		pool,
		resolve,
		authorityTables: [
			{
				schema,
				name: "members",
				table: "members",
				tenant: source.tenant,
				columns: [col("person"), col("doc")],
			},
		],
	};
}

export const tables = `create table documents(tenant text not null,doc text not null,primary key(tenant,doc));
 create table members(tenant text not null,person text,doc text)`;

export const readMembers = (lease: QueryLease) =>
	lease.read("members", [{ column: "person", equals: lease.context.actor.id }]);

type Hook = (
	sql: string,
	client: PoolClient,
	send: () => Promise<any>,
	binds: unknown[],
) => Promise<unknown>;

// Wrap only the checked-out client. Instrumentation queries go directly to
// that same backend and never change the pool's client for the next checkout.
export function instrument(pool: Pool, hook?: Hook) {
	const log: string[] = [];
	const releases: { destroy: boolean; pending: number; listeners: number }[] = [];
	let connects = 0;
	const driver = {
		async connect() {
			connects++;
			const client = await pool.connect();
			let pending = 0;
			let listeners = 0;
			return {
				on(event: "error", fn: (e: Error) => void) {
					listeners++;
					client.on(event, fn);
				},
				removeListener(event: "error", fn: (e: Error) => void) {
					listeners--;
					client.removeListener(event, fn);
				},
				getTransactionStatus: client.getTransactionStatus.bind(client),
				async query(query: string | QueryArrayConfig, values?: unknown[]) {
					const sql = typeof query === "string" ? query : query.text;
					log.push(sql);
					pending++;
					const send = () =>
						typeof query === "string" ? client.query(query, values) : client.query(query);
					try {
						return await (hook
							? hook(sql, client, send, typeof query === "string" ? [] : (query.values ?? []))
							: send());
					} finally {
						pending--;
					}
				},
				release(destroy: boolean) {
					const record = {
						destroy,
						pending,
						get listeners() {
							return listeners;
						},
					};
					releases.push(record);
					client.release(destroy);
				},
			};
		},
	} as unknown as Pool;
	return {
		pool: driver,
		log,
		releases,
		get connects() {
			return connects;
		},
	};
}
