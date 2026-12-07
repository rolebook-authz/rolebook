import type { ParameterizedSqlExecutor } from "./sql.js";
export interface PlacementDescriptor {
	readonly resourceTable: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly resourceType: string;
}
export async function unplacedResource(
	contexts: Iterable<PlacementDescriptor>,
	link: string,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<string | undefined> {
	for (const context of contexts) {
		const type = context.resourceType;
		const missingLink = await tx.query(
			`SELECT 1 AS present FROM ${context.resourceTable} AS r WHERE r.${context.tenantColumn}::text = $1
  AND NOT EXISTS (SELECT 1 FROM ${link} AS l WHERE l.tenant_id = $2::text AND l.resource_type = $3 AND l.resource_id = r.${context.idColumn}::text)
LIMIT 1`,
			[tenantId, tenantId, type],
		);
		if (missingLink.rows.length > 0) return type;
		const missingRow = await tx.query(
			`SELECT 1 AS present FROM ${link} AS l WHERE l.tenant_id = $1::text AND l.resource_type = $2
  AND NOT EXISTS (SELECT 1 FROM ${context.resourceTable} AS r WHERE r.${context.tenantColumn}::text = $3 AND r.${context.idColumn}::text = l.resource_id)
LIMIT 1`,
			[tenantId, type, tenantId],
		);
		if (missingRow.rows.length > 0) return type;
	}
	return undefined;
}
