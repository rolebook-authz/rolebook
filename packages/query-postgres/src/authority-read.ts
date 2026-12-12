import type { PoolClient } from "pg";
import type { Admission } from "./admission.js";
import { keyValue } from "./codecs.js";
import { captureTerms, predicatesFor } from "./filter.js";
import { readRows } from "./read.js";
import { qualified } from "./sql.js";
import {
	type AuthorityTable,
	type AuthorityTerm,
	type KeyCodec,
	ListError,
	type Scalar,
} from "./types.js";
import { decodeScalar, projection } from "./wire.js";

function invalid(): never {
	throw new ListError("AUTHORITY_INVALID");
}

// Capture each operand before scheduling SQL. The returned fragments contain
// only registered names, fixed operators and placeholders.
function statement(
	table: AuthorityTable,
	scan: string,
	enumTypes: Readonly<Record<string, string>>,
	tenant: string,
	where: readonly AuthorityTerm[],
	major: number,
) {
	const terms = captureTerms(where, new Map(table.columns.map((c) => [c.name, c])), major, true);
	const values: Scalar[] = [keyValue(table.tenant.codec as KeyCodec, tenant, "AUTHORITY_INVALID")];
	const predicates = predicatesFor(table.tenant, terms, enumTypes, values);
	return {
		text: `SELECT ${table.columns.map((c, i) => projection(c, i, enumTypes[c.name])).join(", ")} FROM ${scan} WHERE ${predicates.join(" AND ")} LIMIT 4097`,
		values,
	};
}

export async function readAuthority(
	client: PoolClient,
	admission: Admission,
	major: number,
	tenant: string,
	table: AuthorityTable | undefined,
	where: readonly AuthorityTerm[],
) {
	if (!table) invalid();
	const scan = admission.scans[qualified(table)];
	const enumTypes = admission.enumTypes[qualified(table)];
	if (!scan || !enumTypes) invalid();
	let query;
	try {
		query = statement(table, scan, enumTypes, tenant, where, major);
	} catch {
		invalid();
	}
	const rows = await readRows(client, query, table.columns.length, "AUTHORITY_INVALID");
	if (rows.length > 4096) invalid();
	return Object.freeze(
		Array.from(rows, (row) => {
			const record: Record<string, unknown> = Object.create(null);
			for (const [i, c] of table.columns.entries())
				record[c.name] = decodeScalar(c.codec, row[i], major);
			return Object.freeze(record);
		}),
	);
}
