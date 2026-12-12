import type { PoolClient } from "pg";
import { ListError, type Scalar } from "./types.js";

export async function readRows(
	client: PoolClient,
	query: { text: string; values: Scalar[] },
	width: number,
	invalidCode: "SOURCE_INVALID" | "REQUEST_INVALID" | "AUTHORITY_INVALID" | "TRANSACTION_FAILED",
) {
	if (query.values.length > 65535) throw new ListError("PLAN_UNSUPPORTED");
	let result;
	try {
		result = await client.query<unknown[]>({
			...query,
			rowMode: "array",
			types: { getTypeParser: () => (text: string) => text },
		});
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(["22003", "22007", "22008"].includes(String(error.code)) ||
				(invalidCode === "SOURCE_INVALID" && error.code === "22P02"))
		)
			throw new ListError(invalidCode);
		throw new ListError("TRANSACTION_FAILED");
	}
	const { rows, fields: metadata } = result;
	if (
		result.command !== "SELECT" ||
		!Array.isArray(rows) ||
		result.rowCount !== rows.length ||
		!Array.isArray(metadata) ||
		metadata.length !== width ||
		Array.from(metadata).some((f, i) => {
			return f?.format !== "text" || f.dataTypeID !== 25 || f.name !== `c${i}`;
		})
	)
		throw new ListError("TRANSACTION_FAILED");

	for (const row of rows)
		if (!Array.isArray(row) || row.length !== width) throw new ListError("TRANSACTION_FAILED");
	return rows;
}
