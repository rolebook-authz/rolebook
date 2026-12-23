/**
 * The PostgreSQL row scan behind Sharing's internal audit-reader port. It reads one page of a
 * resource type's audit table across resources and incarnations, for a first-party caller that
 * authorizes the read itself. Sharing checks the request before the scan and every row after it.
 */
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import type { AuditRowScan, StoredAuditRow } from "@rolebook/sharing/internal/transaction-runtime";
import type { PostgresResourceSqlType } from "./schema.js";
import type { SqlRow, SqlValue } from "./sql.js";
import { canonicalPostgresId, type PostgresAdapterContext, validPostgresId } from "./statements.js";

/**
 * Whether a column of this type can store exactly this spelling. A `uuid` column accepts other
 * spellings of the ID it stores (uppercase, braces, no hyphens), but those are not the stored ID.
 */
const storedSpelling = (id: string, type: PostgresResourceSqlType) =>
	validPostgresId(id, type) && canonicalPostgresId(id, type) === id;

/** The stored text columns, by the name the port gives them. */
const TEXT_COLUMNS = [
	["tenantId", "tenant_id"],
	["resourceId", "resource_id"],
	["eventId", "event_id"],
	["actorType", "actor_type"],
	["actorId", "actor_id"],
	["action", "action"],
	["subjectType", "subject_type"],
	["subjectId", "subject_id"],
	["invitationId", "invitation_id"],
	["fromTenantId", "from_tenant_id"],
	["toTenantId", "to_tenant_id"],
] as const satisfies readonly (readonly [keyof StoredAuditRow, string])[];

/** The UTF-8 bytes of a stored value, whatever encoding the database has. */
const utf8Bytes = (column: string) => `convert_to(audit.${column}::text, 'UTF8')`;

/** What every page selects, whatever its order, filter or position. */
const COLUMNS = [
	`to_char(audit.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"`,
	...TEXT_COLUMNS.map(([name, column]) => `encode(${utf8Bytes(column)}, 'hex') AS "${name}"`),
].join(",\n  ");

/**
 * The keyset. The port orders IDs by their UTF-8 bytes. Text compares in the column's collation, and
 * even `COLLATE "C"` compares the bytes of the database's own encoding, which need not be UTF-8.
 */
const KEY = ["audit.occurred_at", utf8Bytes("resource_id"), utf8Bytes("event_id")];

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A text column, read as hex. A driver may drop a leading byte order mark from text, which leaves
 * another value: PGlite does. Bytes that are not UTF-8 are `undefined`, which no column holds, so
 * Sharing refuses the row.
 */
function storedText(hex: unknown): string | null | undefined {
	if (hex === null) return null;
	try {
		return utf8.decode(Buffer.from(String(hex), "hex"));
	} catch {
		return undefined;
	}
}

const storedRow = (row: SqlRow): StoredAuditRow => ({
	...(Object.fromEntries(
		TEXT_COLUMNS.map(([name]) => [name, storedText(row[name])]),
	) as unknown as StoredAuditRow),
	occurredAt: row.occurredAt,
});

/**
 * One statement for every page: the same columns, predicate and order. A resource filter and a
 * position only add their own terms, and `order` only picks the direction.
 */
async function scanAuditRows(
	context: PostgresAdapterContext,
	request: AuditRowScan,
): Promise<readonly StoredAuditRow[]> {
	const { tenantSqlType, resourceSqlType } = context;
	const { tenantId, resourceId, from, to, order, after, limit } = request;
	// Such an ID names no stored row, and PostgreSQL would refuse or normalize it.
	if (!storedSpelling(tenantId, tenantSqlType)) return [];
	if (resourceId !== undefined && !storedSpelling(resourceId, resourceSqlType)) return [];

	const parameters: SqlValue[] = [];
	const bind = (value: SqlValue, type: string) => `$${parameters.push(value)}::${type}`;
	const instant = (value: string) => `${bind(value, "text")}::timestamptz`;
	/** The UTF-8 bytes of a position's ID, sent as hex: an ID there may hold a NUL, which text cannot. */
	const bytes = (id: string) => `decode(${bind(Buffer.from(id).toString("hex"), "text")}, 'hex')`;
	/**
	 * The first comparison can use the index. The second is by bytes, whatever collation `text` has.
	 * `COALESCE` hides it from the planner's row estimate: counted twice, the same condition makes a
	 * large history look tiny, and PostgreSQL then sorts all of it instead of reading the index in order.
	 */
	const exactly = (column: string, id: string, type: PostgresResourceSqlType) => {
		const value = bind(id, type);
		return type === "uuid"
			? [`${column} = ${value}`]
			: [`${column} = ${value}`, `COALESCE(${column} COLLATE "C" = ${value}, false)`];
	};

	// Instants are bound and returned as text: a JavaScript Date would drop the microseconds, and
	// postgres.js puts every parameter that PostgreSQL itself types `timestamptz` through one. The
	// range lies within the years 0001 to 9999, so it also leaves out the stored instants that
	// `to_char` cannot write as four-digit years (BC, year 10000 on, and both infinities).
	const where = [
		...exactly("audit.tenant_id", tenantId, tenantSqlType),
		...(resourceId === undefined ? [] : exactly("audit.resource_id", resourceId, resourceSqlType)),
		`audit.occurred_at >= ${instant(from)}`,
		`audit.occurred_at < ${instant(to)}`,
	];
	if (after) {
		const past = order === "asc" ? ">" : "<";
		const at = instant(after.occurredAt);
		// The first comparison bounds the index scan. The second is the exact position.
		where.push(
			`audit.occurred_at ${past}= ${at}`,
			`(${KEY.join(", ")}) ${past} (${at}, ${bytes(after.resourceId)}, ${bytes(after.eventId)})`,
		);
	}
	const result = await context.sql.query<SqlRow>(
		`SELECT ${COLUMNS}
FROM ${context.auditTable} AS audit
WHERE ${where.join("\n  AND ")}
ORDER BY ${KEY.map((part) => `${part} ${order === "asc" ? "ASC" : "DESC"}`).join(", ")}
LIMIT ${bind(limit + 1, "bigint")}`,
		parameters,
	);
	return result.rows.map(storedRow);
}

/**
 * Register the adapter's reader with Sharing. A membership-bound runtime uses this same adapter
 * object, so one registration serves both. An older `@rolebook/sharing` peer has no such port, and
 * the adapter then has no reader; a named import would fail to link there.
 */
export function registerPostgresAuditReader(
	adapter: object,
	context: PostgresAdapterContext,
): void {
	const { registerSharingAuditReader } = sharingRuntime as Partial<typeof sharingRuntime>;
	registerSharingAuditReader?.(adapter, {
		resourceType: context.descriptor.resourceType,
		precision: "microsecond",
		scan: (request) => scanAuditRows(context, request),
	});
}
