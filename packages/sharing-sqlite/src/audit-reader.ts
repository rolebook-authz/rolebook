/**
 * The SQLite row scan behind Sharing's internal audit-reader port. It reads one page of a resource
 * type's audit table across resources and incarnations, for a first-party caller that authorizes
 * the read itself. Sharing checks the request before the scan and every row after it.
 */
import { types } from "node:util";
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import type { AuditRowScan, StoredAuditRow } from "@rolebook/sharing/internal/transaction-runtime";
import type { SqlRow, SqlValue } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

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

/** What every page selects, whatever its order, filter or position. */
const COLUMNS = [
	`occurred_at AS "occurredAt"`,
	...TEXT_COLUMNS.map(
		([name, column]) => `CASE WHEN ${column} IS NOT NULL THEN hex(${column}) END AS "${name}"`,
	),
].join(", ");

/** The keyset. The columns are BINARY already; naming it keeps the order independent of the schema. */
const KEY = ["occurred_at", "resource_id COLLATE BINARY", "event_id COLLATE BINARY"];

/**
 * An ID bound with one ASCII character in front, which SQL takes off again by bytes. Bun drops a
 * leading byte order mark from a bound string, and would then look up another ID.
 */
const BOUND_ID = "CAST(substr(CAST(? AS BLOB), 2) AS TEXT)";
const boundId = (id: string) => `x${id}`;

/** What `PRAGMA encoding` answers for a database that is not UTF-8. */
const OTHER_ENCODINGS: readonly unknown[] = ["UTF-16le", "UTF-16be"];

/**
 * The encoding that an answer of exactly one row names, from one read of the result, its rows and
 * that value. Any other answer names none, nor does a result without an array of rows, or a value
 * that cannot be read.
 */
function namedEncoding(result: { readonly rows: readonly SqlRow[] }): unknown {
	try {
		const { rows } = result;
		return Array.isArray(rows) && rows.length === 1 ? rows[0]?.encoding : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The refusal of a database that does not say it is UTF-8, or whose answer cannot be read, marked as
 * an unsupported store when it says that it is UTF-16. An older `@rolebook/sharing` peer has no mark.
 */
function refusal(encoding: unknown): Error {
	const error = new Error("The Sharing audit reader requires a UTF-8 SQLite database");
	const { unsupportedAuditStore } = sharingRuntime as Partial<typeof sharingRuntime>;
	return OTHER_ENCODINGS.includes(encoding) && unsupportedAuditStore
		? unsupportedAuditStore(error)
		: error;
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

/** The first stored millisecond at or after an instant given with six fractional digits. */
const ceilMilliseconds = (instant: string) =>
	Date.parse(`${instant.slice(0, 23)}Z`) + (instant.slice(23, 26) === "000" ? 0 : 1);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HEX = /^(?:[0-9a-f]{2})*$/i;

/**
 * A text column, read as hex. A driver may cut text at a NUL, drop a byte order mark or replace
 * invalid bytes, and each of those is another value. Bytes that are not UTF-8 are `undefined`, which
 * no column holds, so Sharing refuses the row. So is anything but whole bytes in hex, where `Buffer`
 * would keep what comes before the fault.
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

function storedRow(row: SqlRow): StoredAuditRow {
	return {
		...(Object.fromEntries(
			TEXT_COLUMNS.map(([name]) => [name, storedText(row[name])]),
		) as unknown as StoredAuditRow),
		// Epoch milliseconds inside the requested range, which lies in the years 0001 to 9999.
		occurredAt: new Date(Number(row.occurredAt)).toISOString().replace("Z", "000Z"),
	};
}

/**
 * The decoded audit rows of a result, or `undefined` when it has no array of rows or a value cannot be
 * read. The result, its rows and every column are read once each, the rows by index.
 */
function auditRows(result: {
	readonly rows: readonly SqlRow[];
}): readonly StoredAuditRow[] | undefined {
	try {
		const { rows } = result;
		if (!Array.isArray(rows)) return undefined;
		const { length } = rows;
		// An array proxy may report anything here, and the comparison below would turn it into a number.
		if (!Number.isInteger(length) || length < 0 || length > 0xffff_ffff) return undefined;
		const stored: StoredAuditRow[] = [];
		for (let index = 0; index < length; index += 1) stored.push(storedRow(rows[index] as SqlRow));
		return stored;
	} catch {
		return undefined;
	}
}

/**
 * One SELECT of audit rows for every page: the same columns, predicate and order. A resource filter
 * adds its own term, a position adds one and tightens the end of the range it moves, and `order`
 * only picks the direction. The database's encoding is read first, in the same transaction.
 */
async function scanAuditRows(
	context: SqliteAdapterContext,
	request: AuditRowScan,
): Promise<readonly StoredAuditRow[]> {
	const { tenantId, resourceId, from, to, order, after, limit } = request;
	const ascending = order === "asc";
	// SQLite bounds an index scan with one lower and one upper term, so a continuation tightens the
	// bound it moves instead of adding another. `after` holds whole milliseconds within the range.
	const position = after && ceilMilliseconds(after.occurredAt);
	const lower = ascending && position !== undefined ? position : ceilMilliseconds(from);
	const upper = !ascending && position !== undefined ? position + 1 : ceilMilliseconds(to);
	const parameters: SqlValue[] = [boundId(tenantId)];
	const where = [`tenant_id COLLATE BINARY = ${BOUND_ID}`];
	if (resourceId !== undefined) {
		where.push(`resource_id COLLATE BINARY = ${BOUND_ID}`);
		parameters.push(boundId(resourceId));
	}
	where.push("occurred_at >= ?", "occurred_at < ?");
	parameters.push(lower, upper);
	if (after && position !== undefined) {
		where.push(`(${KEY.join(", ")}) ${ascending ? ">" : "<"} (?, ${BOUND_ID}, ${BOUND_ID})`);
		parameters.push(position, boundId(after.resourceId), boundId(after.eventId));
	}
	parameters.push(limit + 1);
	const statement = `SELECT ${COLUMNS}
FROM ${context.auditTable}
WHERE ${where.join(" AND ")}
ORDER BY ${KEY.map((part) => `${part} ${ascending ? "ASC" : "DESC"}`).join(", ")}
LIMIT ?`;
	// One attempt, without the busy retry of the adapter's other reads: a retry has to inspect the
	// rejection first, and the port promises the caller the driver's own, whatever it is.
	const reading = context.sql.transaction({ behavior: "deferred" }, async (transaction) => {
		const answer = await settled(transaction.query<SqlRow>("SELECT encoding FROM pragma_encoding"));
		const encoding = answer && namedEncoding(answer.value);
		// BINARY compares the stored bytes, which only in UTF-8 are in the order the port promises.
		if (encoding !== "UTF-8") throw refusal(encoding);
		const page = await settled(transaction.query<SqlRow>(statement, parameters));
		const rows = page && auditRows(page.value);
		if (!rows) throw refusal(undefined);
		return rows;
	});
	const outcome = await settled(reading);
	if (!outcome) throw refusal(undefined);
	const rows = outcome.value;
	// Returning from an async function reads `then` again, outside `settled`. An executor's own object,
	// proxy or array with a `then` could throw or settle anew there, so only a plain array is returned.
	// Sharing checks its rows. None of these checks runs the executor's code; a revoked proxy would make
	// `Array.isArray` throw, so proxies are refused first.
	if (
		types.isProxy(rows) ||
		!Array.isArray(rows) ||
		Object.getPrototypeOf(rows) !== Array.prototype ||
		Object.hasOwn(rows, "then")
	)
		throw refusal(undefined);
	return rows;
}

/**
 * Register the adapter's reader with Sharing. A membership-bound runtime uses this same adapter
 * object, so one registration serves both. An older `@rolebook/sharing` peer has no such port, and
 * the adapter then has no reader; a named import would fail to link there.
 */
export function registerSqliteAuditReader(adapter: object, context: SqliteAdapterContext): void {
	const { registerSharingAuditReader } = sharingRuntime as Partial<typeof sharingRuntime>;
	registerSharingAuditReader?.(adapter, {
		resourceType: context.descriptor.resourceType,
		precision: "millisecond",
		scan: (request) => scanAuditRows(context, request),
	});
}
