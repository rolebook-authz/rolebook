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

/**
 * Whether the database stores UTF-8, the only encoding this reader supports. The conversion of some
 * others is not one-to-one: in EUC_JP and EUC_JIS_2004 two different stored IDs can convert to one,
 * and two tenants, or two positions, would then read as the same.
 */
const UTF8_DATABASE = "current_setting('server_encoding') = 'UTF8'";

/**
 * Every encoding but UTF8 that a database can have, spelled as `server_encoding` reports it: the
 * server encodings of "Supported Character Sets" in PostgreSQL's documentation, which are those up to
 * `PG_ENCODING_BE_LAST` in its header `pg_wchar.h`. Aliases (`UNICODE` is `UTF8`) and encodings that
 * only a client can have (`BIG5`) are not among them. One that a later PostgreSQL adds is refused
 * like these, but without the mark, so a caller takes it for an unrecognized failure.
 */
const OTHER_ENCODINGS: ReadonlySet<unknown> = new Set([
	"SQL_ASCII",
	"MULE_INTERNAL",
	"KOI8R",
	"KOI8U",
	"EUC_CN",
	"EUC_JP",
	"EUC_JIS_2004",
	"EUC_KR",
	"EUC_TW",
	"ISO_8859_5",
	"ISO_8859_6",
	"ISO_8859_7",
	"ISO_8859_8",
	"LATIN1",
	"LATIN2",
	"LATIN3",
	"LATIN4",
	"LATIN5",
	"LATIN6",
	"LATIN7",
	"LATIN8",
	"LATIN9",
	"LATIN10",
	"WIN866",
	"WIN874",
	"WIN1250",
	"WIN1251",
	"WIN1252",
	"WIN1253",
	"WIN1254",
	"WIN1255",
	"WIN1256",
	"WIN1257",
	"WIN1258",
]);

/**
 * The decoded audit rows of a UTF-8 database, or what its answer says instead. Only the exact answer
 * of a database in another encoding, which is its name and no audit row, says that it has one. Any
 * other answer that does not say UTF-8 in every row says nothing certain, nor does a result without
 * an array of rows, or a value that cannot be read.
 *
 * The result, its rows and these two columns are read once each, and the rows by index into an array
 * of its own: what an executor's array gives a second time, or through its iterator or its methods,
 * could be rows that were never checked. The other columns are read only once every row says UTF-8.
 */
function databaseAnswer(result: {
	readonly rows: readonly SqlRow[];
}): readonly StoredAuditRow[] | "another encoding" | "nothing certain" {
	try {
		const { rows } = result;
		if (!Array.isArray(rows)) return "nothing certain";
		const { length } = rows;
		// An array proxy may report anything here, and the comparison below would turn it into a number.
		if (!Number.isInteger(length) || length < 0 || length > 0xffff_ffff) return "nothing certain";
		const captured: {
			readonly row: SqlRow;
			readonly encoding: unknown;
			readonly stored: unknown;
		}[] = [];
		for (let index = 0; index < length; index += 1) {
			const row = rows[index] as SqlRow;
			const { encoding, stored } = row;
			captured.push({ row, encoding, stored });
		}
		const [first] = captured;
		const alone = captured.length === 1 && first?.stored === null;
		if (first && captured.every(({ encoding }) => encoding === "UTF8"))
			return alone ? [] : captured.map(({ row }) => storedRow(row));
		return alone && OTHER_ENCODINGS.has(first.encoding) ? "another encoding" : "nothing certain";
	} catch {
		return "nothing certain";
	}
}

/**
 * The refusal of any answer but a readable one of a database in UTF-8, marked as an unsupported store
 * when the database is `confirmed` to have another encoding. An older `@rolebook/sharing` peer has no
 * mark.
 */
function refusal(confirmed: boolean): Error {
	const error = new Error("The Sharing audit reader requires a UTF-8 PostgreSQL database");
	const { unsupportedAuditStore } = sharingRuntime as Partial<typeof sharingRuntime>;
	return confirmed && unsupportedAuditStore ? unsupportedAuditStore(error) : error;
}

/**
 * Wait for what an executor answers, as `await` does. `await` also reads the `then` of the answer and
 * of what it is fulfilled with. When reading `then` throws, as on a proxy, the answer is `undefined`
 * here. What a callable `then` rejects with, or throws when it is called, is the driver's own and
 * passes unchanged. Only the first settlement counts; a later one is not looked at.
 */
async function settled<T>(answer: T | PromiseLike<T>): Promise<{ readonly value: T } | undefined> {
	let then: unknown;
	try {
		then = (answer as Partial<PromiseLike<T>> | null | undefined)?.then;
	} catch {
		return undefined;
	}
	if (typeof then !== "function") return { value: answer as T };
	const method = then;
	return new Promise((resolve, reject) => {
		let done = false;
		const onFulfilled = (value: T) => {
			if (done) return;
			done = true;
			resolve(settled(value));
		};
		const onRejected = (reason: unknown) => {
			if (done) return;
			done = true;
			reject(reason);
		};
		try {
			Reflect.apply(method, answer, [onFulfilled, onRejected]);
		} catch (error) {
			onRejected(error);
		}
	});
}

/** The stored bytes of a value. In a UTF-8 database this converts nothing. */
const storedBytes = (column: string) => `convert_to(${column}::text, 'UTF8')`;

/** What every page selects, whatever its order, filter or position. */
const COLUMNS = [
	`to_char(audit.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"`,
	...TEXT_COLUMNS.map(
		([name, column]) => `encode(${storedBytes(`audit.${column}`)}, 'hex') AS "${name}"`,
	),
].join(",\n    ");

/**
 * The keyset, in the port's order of UTF-8 bytes: `COLLATE "C"` compares the stored bytes, whatever
 * collation the column has.
 */
const KEY = [
	"audit.occurred_at",
	`audit.resource_id::text COLLATE "C"`,
	`audit.event_id COLLATE "C"`,
];

/** The same order over what a page selects: hex digits sort as the bytes they spell. */
const PAGE_KEY = ["occurredAt", "resourceId", "eventId"].map(
	(name) => `page."${name}" COLLATE "C"`,
);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HEX = /^(?:[0-9a-f]{2})*$/i;

/**
 * A text column, read as hex. A driver may drop a leading byte order mark from text, which leaves
 * another value: PGlite does. Bytes that are not UTF-8 are `undefined`, which no column holds, so
 * Sharing refuses the row. So is anything but whole bytes in hex, where `Buffer` would keep what
 * comes before the fault.
 */
function storedText(hex: unknown): string | null | undefined {
	if (hex === null) return null;
	if (typeof hex !== "string" || !HEX.test(hex)) return undefined;
	try {
		return utf8.decode(Buffer.from(hex, "hex"));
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
 *
 * The statement always answers with the database's encoding, and with nulls beside it when no audit
 * row matches. In another encoding than UTF-8 it reads no audit row and converts no ID, and the scan
 * fails. Every ID travels as hex or as a `uuid`, so the client encoding changes none of them.
 */
async function scanAuditRows(
	context: PostgresAdapterContext,
	request: AuditRowScan,
): Promise<readonly StoredAuditRow[]> {
	const { tenantSqlType, resourceSqlType } = context;
	const { tenantId, resourceId, from, to, order, after, limit } = request;
	const parameters: SqlValue[] = [];
	const bind = (value: SqlValue, type: string) => `$${parameters.push(value)}::${type}`;
	const instant = (value: string) => `${bind(value, "text")}::timestamptz`;
	/** The UTF-8 bytes of an ID. The ID of a position may hold a NUL, which text cannot. */
	const bytes = (id: string) => `decode(${bind(Buffer.from(id).toString("hex"), "text")}, 'hex')`;
	/**
	 * The first comparison can use the index. It needs the column's own collation for that, and a
	 * literal of type `name` would bring `COLLATE "C"`, hence `::text::name`. The second is by bytes,
	 * whatever collation the column has. `COALESCE` hides it from the planner's row estimate: counted
	 * twice, the same condition makes a large history look tiny, and PostgreSQL then sorts all of it
	 * instead of reading the index in order.
	 */
	const exactly = (column: string, id: string, type: PostgresResourceSqlType) => {
		// Such an ID names no stored row, and PostgreSQL would refuse or normalize it.
		if (!storedSpelling(id, type)) return ["false"];
		if (type === "uuid") return [`${column} = ${bind(id, "uuid")}`];
		const value = bytes(id);
		return [
			`${column} = CASE WHEN ${UTF8_DATABASE} THEN convert_from(${value}, 'UTF8'::text::name) END`,
			`COALESCE(${storedBytes(column)} = ${value}, false)`,
		];
	};

	// Instants are bound and returned as text: a JavaScript Date would drop the microseconds, and
	// postgres.js puts every parameter that PostgreSQL itself types `timestamptz` through one. The
	// range lies within the years 0001 to 9999, so it also leaves out the stored instants that
	// `to_char` cannot write as four-digit years (BC, year 10000 on, and both infinities).
	const where = [
		UTF8_DATABASE,
		...exactly("audit.tenant_id", tenantId, tenantSqlType),
		...(resourceId === undefined ? [] : exactly("audit.resource_id", resourceId, resourceSqlType)),
		`audit.occurred_at >= ${instant(from)}`,
		`audit.occurred_at < ${instant(to)}`,
	];
	if (after) {
		const past = order === "asc" ? ">" : "<";
		const at = instant(after.occurredAt);
		const key = ["audit.occurred_at", ...["audit.resource_id", "audit.event_id"].map(storedBytes)];
		// The first comparison bounds the index scan. The second is the exact position, in the order of
		// `KEY`: both compare the stored bytes, here as `bytea` because the position's may hold a NUL.
		where.push(
			`audit.occurred_at ${past}= ${at}`,
			`(${key.join(", ")}) ${past} (${at}, ${bytes(after.resourceId)}, ${bytes(after.eventId)})`,
		);
	}
	const ordered = (key: readonly string[]) =>
		key.map((part) => `${part} ${order === "asc" ? "ASC" : "DESC"}`).join(", ");
	const result = await settled(
		context.sql.query<SqlRow>(
			`SELECT current_setting('server_encoding') AS "encoding", page.*
FROM (SELECT 1) AS answer
LEFT JOIN (
  SELECT true AS "stored",
    ${COLUMNS}
  FROM ${context.auditTable} AS audit
  WHERE ${where.join("\n    AND ")}
  ORDER BY ${ordered(KEY)}
  LIMIT ${bind(limit + 1, "bigint")}
) AS page ON true
ORDER BY ${ordered(PAGE_KEY)}`,
			parameters,
		),
	);
	const rows = result ? databaseAnswer(result.value) : "nothing certain";
	if (typeof rows === "string") throw refusal(rows === "another encoding");
	return rows;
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
