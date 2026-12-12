/**
 * The hand-written PostgreSQL list under test in merge case 17 (dev test tree only). It is an
 * application's own query code: tenant-filtered SELECTs for the count and for a keyset traversal
 * in key order, with an owner-equality predicate. It never imports `reference.ts`.
 *
 * `tenantClause: false` builds the same queries without the tenant predicate: the seeded fault.
 * `collateC` removes the explicit `COLLATE "C"` from the seek, the order or both, so the column's
 * own collation decides them: the collation faults.
 */
import type { Client } from "pg";
import type { QueryCandidate, QueryPage } from "../src/index.js";

export interface HandwrittenOptions {
	/** The schema holding the `documents` table; a generated identifier, quoted here. */
	readonly schema: string;
	readonly tenant: string;
	readonly actor: string;
	readonly tenantClause: boolean;
	/** Where the key comparison is forced to byte order; both when absent. */
	readonly collateC?: { readonly seek: boolean; readonly order: boolean };
}

export function handwrittenDocuments(client: Client, options: HandwrittenOptions): QueryCandidate {
	if (!/^[a-z_][a-z0-9_]*$/.test(options.schema)) throw new Error("unexpected schema name");
	const table = `"${options.schema}".documents`;
	const seekKey = options.collateC?.seek === false ? "doc" : `doc COLLATE "C"`;
	const orderKey = options.collateC?.order === false ? "doc" : `doc COLLATE "C"`;

	/** The WHERE conjuncts, appending their parameters to `values`. */
	const visible = (values: unknown[]): string[] => {
		const conjuncts: string[] = [];
		if (options.tenantClause) {
			values.push(options.tenant);
			conjuncts.push(`tenant = $${values.length}`);
		}
		values.push(options.actor);
		conjuncts.push(`owner_id = $${values.length}`);
		return conjuncts;
	};

	const count = async (): Promise<bigint> => {
		const values: unknown[] = [];
		const where = visible(values).join(" AND ");
		const result = await client.query<{ total: string }>(
			`SELECT count(*)::text AS total FROM ${table} WHERE ${where}`,
			values,
		);
		return BigInt(result.rows[0]?.total ?? "0");
	};

	const page = async (size: number, after: string | null): Promise<QueryPage> => {
		const values: unknown[] = [];
		const conjuncts = visible(values);
		if (after !== null) {
			values.push(after);
			conjuncts.push(`${seekKey} > $${values.length}`);
		}
		values.push(size + 1);
		const result = await client.query<{ doc: string }>(
			`SELECT doc FROM ${table} WHERE ${conjuncts.join(" AND ")} ` +
				`ORDER BY ${orderKey} LIMIT $${values.length}`,
			values,
		);
		const keys = result.rows.slice(0, size).map((row) => row.doc);
		const last = keys[keys.length - 1];
		return result.rows.length > size && last !== undefined
			? { keys, state: "more", cursor: last }
			: { keys, state: "end", cursor: null };
	};

	return {
		page,
		count,
		async pageWithTotal(size, after) {
			return { page: await page(size, after), total: await count() };
		},
	};
}
