import { Buffer } from "node:buffer";
import { ProtectedWriteDeniedError } from "./protected-authority.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";
/** Compare string-valued driver projections to SQL text under the caller's held row/schema locks. */
export async function requireExactPostgresText(
	tx: ParameterizedSqlExecutor,
	table: string,
	columns: readonly string[],
	tenantColumn: string,
	idColumn: string,
	tenant: string,
	id: string,
	row: SqlRow,
): Promise<void> {
	// Each column whose JSON form is a string, as the hex of its exact UTF-8 bytes; otherwise NULL.
	const exactTextColumns = columns
		.map((column) => {
			const quoted = quoteIdentifier(column);
			return `CASE WHEN jsonb_typeof(to_jsonb(${quoted}))='string'
		THEN encode(convert_to(to_jsonb(${quoted})#>>'{}','UTF8'),'hex')
	END AS ${quoted}`;
		})
		.join(",\n\t");
	const physical = (
		await tx.query(
			`SELECT
	${exactTextColumns}
FROM ONLY ${table}
WHERE ${tenantColumn}=$1 AND ${idColumn}=$2`,
			[tenant, id],
		)
	).rows;
	if (physical.length !== 1) throw new ProtectedWriteDeniedError();
	const exact = physical[0];
	for (const column of columns) {
		const value = row[column];
		if (
			typeof value === "string" &&
			exact?.[column] !== null &&
			Buffer.from(value, "utf8").toString("hex") !== exact?.[column]
		)
			throw new ProtectedWriteDeniedError();
	}
}
