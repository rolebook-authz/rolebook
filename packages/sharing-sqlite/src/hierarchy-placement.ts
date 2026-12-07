import type { ParameterizedSqliteExecutor } from "./sql.js";
export interface PlacementDescriptor {
	readonly resourceTable: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly resourceType: string;
}
export async function unplacedResource(
	contexts: Iterable<PlacementDescriptor>,
	link: string,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<string | undefined> {
	for (const context of contexts) {
		const type = context.resourceType;
		const missingLink = await tx.query(
			`SELECT 1 AS present FROM ${context.resourceTable} AS r WHERE r.${context.tenantColumn} = ?
  AND NOT EXISTS (SELECT 1 FROM ${link} AS l WHERE l.tenant_id = ? AND l.resource_type = ? AND l.resource_id = CAST(r.${context.idColumn} AS TEXT))
LIMIT 1`,
			[tenantId, tenantId, type],
		);
		if (missingLink.rows.length > 0) return type;
		const missingRow = await tx.query(
			`SELECT 1 AS present FROM ${link} AS l WHERE l.tenant_id = ? AND l.resource_type = ?
  AND NOT EXISTS (SELECT 1 FROM ${context.resourceTable} AS r WHERE r.${context.tenantColumn} = ? AND CAST(r.${context.idColumn} AS TEXT) = l.resource_id)
LIMIT 1`,
			[tenantId, type, tenantId],
		);
		if (missingRow.rows.length > 0) return type;
	}
	return undefined;
}
