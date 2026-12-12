import { expect, test } from "bun:test";
import { Pool, type PoolClient } from "pg";
import { admit, type Admission } from "../src/admission.js";
import { fetchCatalog, preamble, type Registry } from "../src/catalog.js";
import { captureOptions } from "../src/descriptor.js";
import { quote } from "../src/sql.js";
import type { AuthorityTable, QuerySource } from "../src/types.js";
import { options } from "./fixtures.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const readerUrl = process.env.ROLEBOOK_QUERY_READER_URL?.trim();
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (!url && required) throw Error("PostgreSQL contracts required but no test database configured");
if (required && !readerUrl)
	throw Error("PostgreSQL contracts require a separate restricted ROLEBOOK_QUERY_READER_URL");
if (!url) console.warn("Skipping real query-postgres contracts without ROLEBOOK_POSTGRES_TEST_URL");

export function registry(
	source: QuerySource,
	authorityTables: AuthorityTable[] = [],
	tenantSetting = "app.tenant_id",
) {
	return captureOptions({ ...options(source), authorityTables, tenantSetting });
}

export async function inspect(
	client: PoolClient,
	r: Registry,
	previous?: Admission,
	tenant?: string,
	read?: (proof: Admission) => Promise<void>,
) {
	try {
		const results = await client.query(preamble(r));
		expect(Array.isArray(results) && results.map((x) => x.command)).toEqual([
			"BEGIN",
			"SET",
			"SET",
			"SET",
			"SET",
			"SET",
			"LOCK",
		]);
		const rows = await fetchCatalog(client, r, previous, tenant);
		const result = admit(r, rows, previous);
		if (read) await read(result.admission);
		return { ...result, rows };
	} finally {
		await client.query("ROLLBACK");
	}
}

export interface Fixture {
	pool: Pool;
	schema: string;
	other: string;
	admin: PoolClient;
	reader: PoolClient;
	major: number;
}

export function postgres(
	name: string,
	run: (fixture: Fixture) => Promise<void>,
	needs?: "reader" | "template",
) {
	// Required runs include the bootstrap-only template fixture. Keep missing
	// prerequisites visible as skipped tests in optional local runs.
	const skip = !url || (needs === "reader" && !readerUrl) || (needs === "template" && !required);
	test.skipIf(skip)(name, async () => {
		const owner = new Pool({ connectionString: url });
		const restricted = new Pool({ connectionString: readerUrl || url });
		const schema = `q_${crypto.randomUUID().replaceAll("-", "")}`;
		const other = `${schema}_two`;
		const admin = await owner.connect();
		try {
			const reader = await restricted.connect();
			try {
				const {
					rows: [role],
				} = await reader.query(
					"select current_user as name, rolsuper, rolbypassrls, current_setting('server_version_num') as version from pg_roles where rolname=current_user",
				);
				expect([role.rolsuper, role.rolbypassrls]).toEqual([false, false]);
				for (const s of [schema, other]) {
					await admin.query(`create schema ${s}; grant usage on schema ${s} to ${quote(role.name)};
 alter default privileges in schema ${s} grant select on tables to ${quote(role.name)}`);
				}
				await admin.query(`set search_path=${schema},pg_catalog,public`);
				await reader.query(`set search_path=${other},pg_catalog`);
				await run({
					pool: restricted,
					schema,
					other,
					admin,
					reader,
					major: Math.floor(Number(role.version) / 10000),
				});
			} finally {
				reader.release(true);
			}
		} finally {
			admin.release(true);
			try {
				await owner.query(`drop schema if exists ${schema},${other} cascade`);
			} finally {
				await Promise.all([owner.end(), restricted.end()]);
			}
		}
	});
}
