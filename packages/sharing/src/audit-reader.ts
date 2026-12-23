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
import { types } from "node:util";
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
	/**
	 * Continue strictly past this position, in `order`. It must be one that a page of this same request
	 * could have returned: its instant lies in `range`, at the precision the store keeps, and its
	 * resource is `resourceId` when that is given.
	 */
	readonly after?: AuditReadPosition;
	/** The most rows to return. A caller that caps what it examines counts across its own reads. */
	readonly limit: number;
}

export interface AuditReadRow {
	readonly position: AuditReadPosition;
	readonly event: AuditReadEvent;
	/**
	 * Every tenant the event names besides the requested one, whatever its action: usually the other
	 * side of a cross-tenant move. The caller decides whether the event may be released.
	 */
	readonly otherTenantIds: readonly string[];
}

/**
 * Rows in keyset order. Every row of the page is returned, or the page fails. `exhausted` means the
 * stream holds nothing past this page. Otherwise the page holds exactly `limit` rows and `next` is the
 * position of the last one, so an empty page is always exhausted. A caller that stops earlier
 * continues from the `position` of the last row it consumed, released or withheld.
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
	/**
	 * Rejects with a `SharingAuditReadError`, or with whatever the adapter's scan threw or rejected
	 * with, unchanged. That may be any value, and may hold query text, parameters (an unsealed position
	 * among them) or row data: a caller classifies it, and never forwards, logs or serializes it.
	 */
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
 * - `READER_CONTRACT`: the adapter's scan broke its contract: rows it must not return (tenant,
 *   resource, resource type, range, order, count), or something other than an array of plain rows.
 *   Also anything unexpected while a page is built from its answer.
 *
 * Only this module creates one that a caller sees; one thrown by a scan is replaced. What makes one is
 * that the constructor ran, not its prototype, which any value can claim: `instanceof` and
 * `isSharingAuditReadError()` give the same answer, and neither runs code of the value they are asked
 * about. `instanceof` a subclass answers from the class that `new` was called on.
 */
export class SharingAuditReadError extends Error {
	constructor(readonly code: keyof typeof MESSAGES) {
		super(MESSAGES[code]);
		this.name = "SharingAuditReadError";
		constructed.set(this, new.target);
	}

	/** Not a type predicate: subclasses inherit it, and `instanceof` must narrow to the subclass. */
	static override [Symbol.hasInstance](this: unknown, value: unknown): boolean {
		const made = constructed.get(value as object);
		// Subclasses inherit this method, so `this` may be one. Only classes are walked, never `value`.
		return (
			made !== undefined &&
			(this === SharingAuditReadError ||
				(typeof this === "function" &&
					(this === made || Object.prototype.isPrototypeOf.call(this, made))))
		);
	}
}

/** Every error the constructor made, with the class that `new` was called on. */
const constructed = new WeakMap<object, object>();

/** Whether `value` is a `SharingAuditReadError`. Safe for any value, a hostile proxy included. */
export function isSharingAuditReadError(value: unknown): value is SharingAuditReadError {
	return constructed.has(value as object);
}

/** Every error a scan marked with `unsupportedAuditStore()`. */
const unsupportedStores = new WeakSet<object>();

/**
 * For a first-party scan: marks the error it throws because its database is confirmed to use another
 * encoding than UTF-8, which it cannot read exactly. Returns the same error. `read()` passes it on
 * unchanged, like anything else a scan throws.
 */
export function unsupportedAuditStore<E extends Error>(error: E): E {
	unsupportedStores.add(error);
	return error;
}

/**
 * Whether a scan marked `value` with `unsupportedAuditStore()`. Another error that wraps a marked one
 * is not marked. Safe for any value, a hostile proxy included.
 */
export function isUnsupportedAuditStore(value: unknown): boolean {
	return unsupportedStores.has(value as object);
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
}

/**
 * The columns of one stored row, unchecked; SQL `NULL` is `null`. `occurredAt` is text in the form
 * of `AuditReadPosition.occurredAt`. A scan selects no other column. Every column is an own data
 * property: a missing one or an accessor fails the page.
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
	/** Only for a source that knows it. When present it must be the registered type. */
	readonly resourceType?: unknown;
}

const COLUMNS = [
	"tenantId",
	"resourceId",
	"eventId",
	"occurredAt",
	"actorType",
	"actorId",
	"action",
	"subjectType",
	"subjectId",
	"invitationId",
	"fromTenantId",
	"toTenantId",
] as const satisfies readonly (keyof StoredAuditRow)[];

export interface AuditRowSource {
	/** An ID within Sharing's bound. Read once, at registration, like the other two. */
	readonly resourceType: string;
	/**
	 * What the store keeps of an instant; microseconds when absent. A store of milliseconds says so:
	 * its rows then end in `000`, and a position that does not is refused before the scan sees it.
	 */
	readonly precision?: "microsecond" | "millisecond";
	/**
	 * The rows whose stored tenant ID is exactly `tenantId` (not merely equal under the column's type
	 * or collation), in range and strictly past `after`, in keyset order. With `resourceId`, only the
	 * rows whose stored resource ID is exactly that, in the same sense. Every such row counts, whatever
	 * its action, delivery position or incarnation, and whether or not it decodes.
	 *
	 * Return the first `limit + 1` of them: the extra one only tells that the stream goes on. Apply
	 * that limit to the fully ordered stream, never before the tie sort or the filter.
	 *
	 * What this call throws or rejects with reaches the reader's caller unchanged.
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

/** A count of rows that leaves room for the one extra. */
const validLimit = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) > 0 && Number(value) < Number.MAX_SAFE_INTEGER;

/** What a registration says about its source, read once. */
interface Served {
	readonly resourceType: string;
	readonly precision: "microsecond" | "millisecond";
}

/** Whether the store can hold this instant, given in the form of `AuditReadPosition.occurredAt`. */
const storesInstant = (occurredAt: string, { precision }: Served) =>
	precision === "microsecond" || occurredAt.endsWith("000Z");

const REQUEST_KEYS = [
	"tenantId",
	"resourceType",
	"range",
	"order",
	"resourceId",
	"after",
	"limit",
] as const satisfies readonly (keyof AuditReadRequest)[];

/**
 * A plain record with no other key: an ignored filter would answer with rows nobody asked for. A
 * proxy could hide the filter itself.
 */
function closedRecord(value: unknown, keys: readonly string[]) {
	if (types.isProxy(value)) return undefined;
	const record = ownDataRecord(value);
	return record && Object.keys(record).every((key) => keys.includes(key)) ? record : undefined;
}

function captureRequest(input: unknown, served: Served): AuditRowScan {
	const source = closedRecord(input, REQUEST_KEYS);
	const range = closedRecord(source?.range, ["from", "to"]);
	const from = exactMicroseconds(range?.from);
	const to = exactMicroseconds(range?.to);
	const position = closedRecord(source?.after, ["occurredAt", "resourceId", "eventId"]);
	const after =
		position && positionFrom(position.occurredAt, position.resourceId, position.eventId);
	const { tenantId, order, resourceId, limit } = source ?? {};
	if (
		!source ||
		source.resourceType !== served.resourceType ||
		!storableId(tenantId) ||
		from === undefined ||
		to === undefined ||
		(order !== "asc" && order !== "desc") ||
		(resourceId !== undefined && !storableId(resourceId)) ||
		(source.after !== undefined && !after) ||
		(after && !(after.occurredAt >= from && after.occurredAt < to)) ||
		(after && !storesInstant(after.occurredAt, served)) ||
		(after && resourceId !== undefined && after.resourceId !== resourceId) ||
		!validLimit(limit)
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
	});
}

const brokenContract = () => new SharingAuditReadError("READER_CONTRACT");

/** The value of an own data property. An accessor is never called. */
function ownValue(holder: object, key: string | number): unknown {
	const slot = Object.getOwnPropertyDescriptor(holder, key);
	if (!slot || !("value" in slot)) throw brokenContract();
	return slot.value;
}

/** The number of rows, for an array of at most `limit` rows and the one extra. */
function rowCount(scanned: unknown, limit: number): number {
	// A proxy could show some rows and hide others. A real array's length needs no check of its own.
	if (types.isProxy(scanned) || !Array.isArray(scanned) || scanned.length > limit + 1)
		throw brokenContract();
	return scanned.length;
}

/** Copy one row, reading each column once. Everything after this uses only the copy. */
function captureRow(scanned: object, index: number, resourceType: string): StoredAuditRow {
	const row = ownValue(scanned, index);
	if (row === null || typeof row !== "object") throw brokenContract();
	try {
		const type = Object.getOwnPropertyDescriptor(row, "resourceType");
		if (type && !("value" in type && type.value === resourceType)) throw brokenContract();
		return Object.freeze(
			Object.fromEntries(COLUMNS.map((column) => [column, ownValue(row, column)])),
		) as unknown as StoredAuditRow;
	} catch {
		// Also whatever a proxy's trap threw.
		throw brokenContract();
	}
}

/**
 * Whether a row's key contradicts the request, as far as the key can be read: a key that no position
 * can hold still tells its instant, and its IDs while they are well-formed text.
 */
function misplaced(
	row: StoredAuditRow,
	last: AuditReadPosition | undefined,
	request: AuditRowScan,
	served: Served,
): boolean {
	const { tenantId, occurredAt, resourceId, eventId } = row;
	if (request.from >= request.to) return true;
	if (tenantId !== request.tenantId) return true;
	if (request.resourceId !== undefined && resourceId !== request.resourceId) return true;
	if (typeof occurredAt !== "string" || exactMicroseconds(occurredAt) !== occurredAt) return false;
	if (occurredAt < request.from || occurredAt >= request.to) return true;
	if (!storesInstant(occurredAt, served)) return true;
	if (!last) return false;
	const direction = request.order === "asc" ? 1 : -1;
	if (occurredAt !== last.occurredAt) return occurredAt < last.occurredAt === (direction === 1);
	if (typeof resourceId !== "string" || !resourceId.isWellFormed()) return false;
	const byResource = compareUtf8(resourceId, last.resourceId) * direction;
	if (byResource !== 0) return byResource < 0;
	if (typeof eventId !== "string" || !eventId.isWellFormed()) return false;
	return compareUtf8(eventId, last.eventId) * direction <= 0;
}

const invalidRow = () => new SharingAuditReadError("INVALID_AUDIT_ROW");
const isPresent = (value: unknown) => value !== null;

function requiredId(value: unknown): string {
	if (!storableId(value)) throw invalidRow();
	return value;
}

const optionalId = (value: unknown) => (isPresent(value) ? requiredId(value) : undefined);

/**
 * Project one row field by field, or fail the page. Which optional fields go with which action is
 * deliberately not enforced: as in Sharing's own history decoder (`captureAuditEvent`), an older row
 * of another shape stays readable, and every tenant it names is in `otherTenantIds`.
 */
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
	served: Served,
	request: AuditRowScan,
	scanned: unknown,
): Promise<AuditReadPage> {
	const { resourceType } = served;
	const count = rowCount(scanned, request.limit);
	const selected: ReturnType<typeof project>[] = [];
	let last = request.after;
	for (let index = 0; index < count; index += 1) {
		const row = captureRow(scanned as object, index, resourceType);
		if (misplaced(row, last, request, served)) throw brokenContract();
		// The extra row only shows that the stream goes on. It belongs to the next page, so whether it
		// decodes is that page's concern.
		if (index === request.limit) break;
		const position = positionFrom(row.occurredAt, row.resourceId, row.eventId);
		if (!position) throw invalidRow();
		selected.push(project(row, position, request.tenantId, resourceType));
		last = position;
	}
	const rows = Object.freeze(
		await Promise.all(
			selected.map(async ({ event, position, otherTenantIds }): Promise<AuditReadRow> => {
				const id = await accessChangeDeliveryId({
					resourceType,
					tenantId: request.tenantId,
					resourceId: position.resourceId,
					auditEventId: position.eventId,
				}).catch(() => {
					throw brokenContract();
				});
				return Object.freeze({
					position,
					event: Object.freeze({ id, ...event }),
					otherTenantIds,
				});
			}),
		),
	);
	const next = count > request.limit ? rows.at(-1)?.position : undefined;
	return Object.freeze(
		next ? { rows, next, exhausted: false } : { rows, next: null, exhausted: true },
	);
}

const readers = new WeakMap<object, SharingAuditReader>();

/** First-party adapters only, at construction. What the source says is read once, here. */
export function registerSharingAuditReader(adapter: object, source: AuditRowSource): void {
	if (adapter === null || typeof adapter !== "object")
		throw new TypeError("Invalid Sharing audit reader adapter");
	if (readers.has(adapter)) throw new TypeError("Sharing audit reader already registered");
	const { resourceType, precision = "microsecond", scan } = source;
	if (
		!storableId(resourceType) ||
		(precision !== "microsecond" && precision !== "millisecond") ||
		typeof scan !== "function"
	)
		throw new TypeError("Invalid Sharing audit row source");
	const served: Served = Object.freeze({ resourceType, precision });
	readers.set(
		adapter,
		Object.freeze({
			resourceType,
			async read(input: AuditReadRequest) {
				const request = captureRequest(input, served);
				let scanned: unknown;
				try {
					const answer: unknown = Reflect.apply(scan, source, [request]);
					// Awaiting a proxy would already run its code.
					if (types.isProxy(answer)) throw brokenContract();
					scanned = await answer;
				} catch (error) {
					// The codes are this module's findings; a scan cannot speak with them.
					if (isSharingAuditReadError(error)) throw brokenContract();
					throw error;
				}
				try {
					return await buildPage(served, request, scanned);
				} catch (error) {
					throw isSharingAuditReadError(error) ? error : brokenContract();
				}
			},
		}),
	);
}

/** The reader registered for exactly this adapter object, if any. */
export function sharingAuditReader(adapter: unknown): SharingAuditReader | undefined {
	return adapter !== null && typeof adapter === "object" ? readers.get(adapter) : undefined;
}
