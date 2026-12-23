/**
 * The audit-reader port (internal; reached only through
 * `@rolebook/sharing/internal/transaction-runtime`). It reads one page of the stored Sharing audit
 * history of one tenant and one resource type, across resources and incarnations, for a first-party
 * caller that authorizes the read itself: nothing here checks an actor.
 *
 * A first-party adapter registers only a row scan. Sharing wraps it, so every adapter shares one
 * request check, one allow-list projection and one failure for a row that does not decode. A caller
 * never sees a stored row. Nothing here is a public API: a structurally similar object is never a
 * registered reader.
 */
import { accessChangeDeliveryId } from "./access-change-delivery.js";
import { AUDIT_ACTIONS } from "./audit.js";
import { ownDataRecord, validAuditEventId, validOpaqueId } from "./commands.js";
import { compareUtf8 } from "./named-query-registry.js";
import type { SharingAuditEvent } from "./types.js";

/**
 * One audit event as the reader releases it: a closed allow-list, equal to the event of the
 * connector protocol's `audit.list` result. The stored event ID, idempotency key, incarnation,
 * lineage, `source` and plan digest have no field here.
 */
export interface AuditReadEvent {
	/** The `accessChangeDeliveryId()` of the row, never its stored event ID. */
	readonly id: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly actor: { readonly type: string; readonly id: string };
	readonly action: SharingAuditEvent["action"];
	readonly subject?: { readonly type: string; readonly id: string };
	readonly invitationId?: string;
	readonly fromTenantId?: string;
	readonly toTenantId?: string;
	/** The exact stored instant, as in `AuditReadPosition.occurredAt`. */
	readonly occurredAt: string;
}

/**
 * A place in the keyset `(occurred_at, resource_id, event_id)`. It holds the stored event ID, so a
 * caller hands it out only sealed.
 */
export interface AuditReadPosition {
	/**
	 * The stored instant in UTC with exactly six fractional digits (`2026-01-02T03:04:05.123456Z`).
	 * It is text and never passes through a `Date`, so PostgreSQL's microseconds survive. Two such
	 * strings order as their instants do.
	 */
	readonly occurredAt: string;
	readonly resourceId: string;
	readonly eventId: string;
}

export interface AuditReadRequest {
	readonly tenantId: string;
	/** Must be the reader's own `resourceType`. */
	readonly resourceType: string;
	/**
	 * RFC 3339 instants with `Z` or an offset and any number of fractional digits. A row is in range
	 * when `from <= occurredAt < to`, compared exactly.
	 */
	readonly range: { readonly from: string; readonly to: string };
	/** By time, then resource ID, then event ID; IDs by UTF-8 bytes. `desc` reverses all three. */
	readonly order: "desc" | "asc";
	readonly resourceId?: string;
	/** Continue strictly past this position, in `order`. */
	readonly after?: AuditReadPosition;
	/** The most rows to return. */
	readonly limit: number;
	/** The most rows of the ordered stream to examine, returned or not. */
	readonly scanLimit: number;
}

export interface AuditReadRow {
	readonly position: AuditReadPosition;
	readonly event: AuditReadEvent;
	/**
	 * Every tenant the event names besides the requested one: the other side of a cross-tenant move,
	 * empty otherwise. The caller decides whether the event may be released.
	 */
	readonly otherTenantIds: readonly string[];
}

/**
 * Rows in keyset order. `exhausted` means the stream holds nothing past this page. Otherwise `next`
 * continues it: the last row examined, which a `resourceId` filter can leave past the last row
 * returned, even on an empty page. A caller that stops earlier continues from the `position` of the
 * last row it consumed, released or withheld.
 */
export type AuditReadPage =
	| { readonly rows: readonly AuditReadRow[]; readonly next: null; readonly exhausted: true }
	| {
			readonly rows: readonly AuditReadRow[];
			readonly next: AuditReadPosition;
			readonly exhausted: false;
	  };

export interface SharingAuditReader {
	/** The one resource type whose audit table this reader reads. */
	readonly resourceType: string;
	/** Rejects with `SharingAuditReadError`, or with the database's own error. */
	read(request: AuditReadRequest): Promise<AuditReadPage>;
}

const MESSAGES = Object.freeze({
	INVALID_REQUEST: "The audit read request is not valid",
	INVALID_AUDIT_ROW: "A stored audit row does not decode",
	READER_CONTRACT: "The audit row source broke its contract",
});

/**
 * Why a page was refused as a whole. The message is fixed per code and holds no row content.
 * - `INVALID_REQUEST`: the caller's request; storage was not read.
 * - `INVALID_AUDIT_ROW`: a stored row on the page does not decode, or holds an ID over Sharing's bound.
 * - `READER_CONTRACT`: the adapter's scan returned rows it must not (tenant, range, order, count).
 */
export class SharingAuditReadError extends Error {
	constructor(readonly code: keyof typeof MESSAGES) {
		super(MESSAGES[code]);
		this.name = "SharingAuditReadError";
	}
}

/** A checked request, as an adapter's scan receives it. */
export interface AuditRowScan {
	readonly tenantId: string;
	/**
	 * Inclusive lower and exclusive upper bound, in the form of `AuditReadPosition.occurredAt`.
	 * Digits finer than a microsecond are already rounded up, which selects the same stored rows.
	 */
	readonly from: string;
	readonly to: string;
	readonly order: "desc" | "asc";
	readonly resourceId?: string;
	readonly after?: AuditReadPosition;
	readonly limit: number;
	readonly scanLimit: number;
}

/**
 * The columns of one stored row, unchecked; SQL `NULL` is `null`. `occurredAt` is text in the form
 * of `AuditReadPosition.occurredAt`. A scan selects no other column.
 */
export interface StoredAuditRow {
	readonly tenantId: unknown;
	readonly resourceId: unknown;
	readonly eventId: unknown;
	readonly occurredAt: unknown;
	readonly actorType: unknown;
	readonly actorId: unknown;
	readonly action: unknown;
	readonly subjectType: unknown;
	readonly subjectId: unknown;
	readonly invitationId: unknown;
	readonly fromTenantId: unknown;
	readonly toTenantId: unknown;
}

export interface AuditRowSource {
	readonly resourceType: string;
	/**
	 * The rows whose stored tenant ID is exactly `tenantId` (not merely equal under the column's type
	 * or collation), in range and strictly past `after`, in keyset order. Every such row counts,
	 * whatever its action, delivery position or incarnation.
	 *
	 * Cut the stream only after all three keys are sorted. Return at most `scanLimit + 1` rows: the
	 * extra one only tells that the stream goes on. With `resourceId`, either select only that
	 * resource's rows, or return the unfiltered stream, whose other rows are skipped here by key.
	 * `min(limit, scanLimit) + 1` rows are enough when every row returned matches.
	 */
	scan(request: AuditRowScan): Promise<readonly StoredAuditRow[]>;
}

const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * An RFC 3339 instant as UTC text with six fractional digits, finer digits rounded up; `undefined`
 * when it is not one or falls outside the years 0001 to 9999.
 */
function exactMicroseconds(value: unknown): string | undefined {
	const match = typeof value === "string" ? INSTANT.exec(value) : null;
	if (!match) return undefined;
	const [, local, fraction = "", sign, hours = "0", minutes = "0"] = match;
	const wall = Date.parse(`${local}.000Z`);
	// The round trip refuses what a parser may roll over, such as 30 February or 24:00.
	if (!Number.isFinite(wall) || new Date(wall).toISOString() !== `${local}.000Z`) return undefined;
	if (Number(hours) > 23 || Number(minutes) > 59) return undefined;
	const offset = (Number(hours) * 60 + Number(minutes)) * 60_000 * (sign === "-" ? -1 : 1);
	const micros =
		Number(fraction.slice(0, 6).padEnd(6, "0")) + (/[1-9]/.test(fraction.slice(6)) ? 1 : 0);
	const instant = new Date(wall - offset + Math.floor(micros / 1000)).toISOString();
	if (instant.length !== 24 || instant.startsWith("0000-")) return undefined;
	return `${instant.slice(0, 23)}${String(micros % 1000).padStart(3, "0")}Z`;
}

/** An ID within Sharing's bound (1 to 128 UTF-16 units) that UTF-8 can hold unchanged. */
function storableId(value: unknown): value is string {
	return validOpaqueId(value) && value.isWellFormed();
}

function positionFrom(
	occurredAt: unknown,
	resourceId: unknown,
	eventId: unknown,
): AuditReadPosition | undefined {
	if (
		typeof occurredAt !== "string" ||
		exactMicroseconds(occurredAt) !== occurredAt ||
		!storableId(resourceId) ||
		!validAuditEventId(eventId) ||
		!eventId.isWellFormed()
	)
		return undefined;
	return Object.freeze({ occurredAt, resourceId, eventId });
}

const positive = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) > 0;

function captureRequest(input: unknown, servedType: string): AuditRowScan {
	const source = ownDataRecord(input);
	const range = ownDataRecord(source?.range);
	const from = exactMicroseconds(range?.from);
	const to = exactMicroseconds(range?.to);
	const position = ownDataRecord(source?.after);
	const after =
		position && positionFrom(position.occurredAt, position.resourceId, position.eventId);
	const { tenantId, order, resourceId, limit, scanLimit } = source ?? {};
	if (
		!source ||
		source.resourceType !== servedType ||
		!storableId(tenantId) ||
		from === undefined ||
		to === undefined ||
		(order !== "asc" && order !== "desc") ||
		(resourceId !== undefined && !storableId(resourceId)) ||
		(source.after !== undefined && !after) ||
		!positive(limit) ||
		!positive(scanLimit)
	)
		throw new SharingAuditReadError("INVALID_REQUEST");
	return Object.freeze({
		tenantId,
		from,
		to,
		order,
		...(resourceId === undefined ? {} : { resourceId }),
		...(after === undefined ? {} : { after }),
		limit,
		scanLimit,
	});
}

function comparePositions(left: AuditReadPosition, right: AuditReadPosition): number {
	if (left.occurredAt !== right.occurredAt) return left.occurredAt < right.occurredAt ? -1 : 1;
	return compareUtf8(left.resourceId, right.resourceId) || compareUtf8(left.eventId, right.eventId);
}

const invalidRow = () => new SharingAuditReadError("INVALID_AUDIT_ROW");
const isPresent = (value: unknown) => value !== null && value !== undefined;

function requiredId(value: unknown): string {
	if (!storableId(value)) throw invalidRow();
	return value;
}

const optionalId = (value: unknown) => (isPresent(value) ? requiredId(value) : undefined);

/** Project one row field by field, or fail the page. */
function project(
	row: StoredAuditRow,
	position: AuditReadPosition,
	tenantId: string,
	resourceType: string,
): Omit<AuditReadRow, "event"> & { readonly event: Omit<AuditReadEvent, "id"> } {
	const action = row.action;
	const actor = Object.freeze({ type: requiredId(row.actorType), id: requiredId(row.actorId) });
	const subject =
		isPresent(row.subjectType) || isPresent(row.subjectId)
			? Object.freeze({ type: requiredId(row.subjectType), id: requiredId(row.subjectId) })
			: undefined;
	const invitationId = optionalId(row.invitationId);
	const fromTenantId = optionalId(row.fromTenantId);
	const toTenantId = optionalId(row.toTenantId);
	if (
		typeof action !== "string" ||
		!AUDIT_ACTIONS.has(action) ||
		(action === "member.left" && (subject?.type !== actor.type || subject.id !== actor.id)) ||
		// Without both sides the caller could not tell whose data a move is.
		(action === "resource.moved" && (fromTenantId === undefined || toTenantId === undefined))
	)
		throw invalidRow();
	const named = [fromTenantId, toTenantId].filter((id) => id !== undefined && id !== tenantId);
	return {
		position,
		otherTenantIds: Object.freeze([...new Set(named as string[])]),
		event: {
			tenantId,
			resourceType,
			resourceId: position.resourceId,
			actor,
			action: action as SharingAuditEvent["action"],
			...(subject === undefined ? {} : { subject }),
			...(invitationId === undefined ? {} : { invitationId }),
			...(fromTenantId === undefined ? {} : { fromTenantId }),
			...(toTenantId === undefined ? {} : { toTenantId }),
			occurredAt: position.occurredAt,
		},
	};
}

async function buildPage(
	resourceType: string,
	request: AuditRowScan,
	scanned: readonly StoredAuditRow[],
): Promise<AuditReadPage> {
	const broken = () => new SharingAuditReadError("READER_CONTRACT");
	if (scanned.length > request.scanLimit + 1) throw broken();
	const direction = request.order === "asc" ? 1 : -1;
	const selected: ReturnType<typeof project>[] = [];
	let last = request.after;
	let exhausted = true;
	for (const [index, row] of scanned.entries()) {
		// Only that this row exists matters: it belongs to the next page, so it is not decoded here.
		if (index === request.scanLimit || selected.length === request.limit) {
			exhausted = false;
			break;
		}
		if (row.tenantId !== request.tenantId) throw broken();
		const skipped = request.resourceId !== undefined && row.resourceId !== request.resourceId;
		const position = positionFrom(row.occurredAt, row.resourceId, row.eventId);
		if (!position) {
			// Another resource's unusable key is no part of this page; the scan goes on past it.
			if (skipped) continue;
			throw invalidRow();
		}
		if (
			position.occurredAt < request.from ||
			position.occurredAt >= request.to ||
			(last && comparePositions(position, last) * direction <= 0)
		)
			throw broken();
		last = position;
		if (!skipped) selected.push(project(row, position, request.tenantId, resourceType));
	}
	const rows = Object.freeze(
		await Promise.all(
			selected.map(async ({ event, position, otherTenantIds }): Promise<AuditReadRow> => {
				const id = await accessChangeDeliveryId({
					resourceType,
					tenantId: request.tenantId,
					resourceId: position.resourceId,
					auditEventId: position.eventId,
				});
				return Object.freeze({
					position,
					event: Object.freeze({ id, ...event }),
					otherTenantIds,
				});
			}),
		),
	);
	if (exhausted) return Object.freeze({ rows, next: null, exhausted });
	// Nothing but unusable keys: the page cannot move on, and must not ask for itself again.
	if (!last || last === request.after) throw invalidRow();
	return Object.freeze({ rows, next: last, exhausted });
}

const readers = new WeakMap<object, SharingAuditReader>();

/** First-party adapters only, at construction. */
export function registerSharingAuditReader(adapter: object, source: AuditRowSource): void {
	if (readers.has(adapter)) throw new TypeError("Sharing audit reader already registered");
	const { resourceType } = source;
	readers.set(
		adapter,
		Object.freeze({
			resourceType,
			async read(input: AuditReadRequest) {
				const request = captureRequest(input, resourceType);
				return buildPage(resourceType, request, await source.scan(request));
			},
		}),
	);
}

/** The reader registered for exactly this adapter object, if any. */
export function sharingAuditReader(adapter: unknown): SharingAuditReader | undefined {
	return adapter !== null && typeof adapter === "object" ? readers.get(adapter) : undefined;
}
