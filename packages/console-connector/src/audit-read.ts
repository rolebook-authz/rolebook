/**
 * `audit.list`: one page of the Sharing audit history, read from the application's own database,
 * authorized by the application and released only after every check was asked again.
 *
 * Nothing foreign code threw leaves this module. A rejection of the reader or of a host callback is
 * turned into a fixed token where it is caught; it may hold query text, parameters or row data. A
 * stored event ID leaves only inside the sealed cursor.
 */
import { type CommandResult, commandSchemas, READ_TTL_MS } from "@rolebook/console-protocol";
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import type { AuditReadRequest } from "@rolebook/sharing/internal/transaction-runtime";
import { CallTimedOut, serializationFailure } from "./bound.js";
import { CommandFailure, seal, unseal } from "./commands.js";
import type { ConsoleConnectorEvent } from "./events.js";
import type { ConsoleAuditReadRequest, ResolvedOptions } from "./options.js";

/** Pages one command asks a reader for, retries of a lost race aside. */
export const MAX_AUDIT_READER_CALLS = 5;
/** The serialized result of one page. A page ends early rather than pass it. */
export const MAX_AUDIT_PAGE_BYTES = 524_288;
/** `audit.list` commands one connector runs at a time, within its concurrent reads. */
export const MAX_CONCURRENT_AUDIT_READS = 1;
/** `audit.list` commands admitted at once after a pause. */
export const AUDIT_READ_BURST = 10;
/** After a burst, one more `audit.list` is admitted per this many milliseconds. */
export const AUDIT_READ_INTERVAL_MS = 1_000;
/** The longest one `audit.list` works, from its admission. */
export const AUDIT_WORK_BUDGET_MS = READ_TTL_MS;

/** A result without events, its cursor at the protocol's longest. */
const AUDIT_PAGE_OVERHEAD_BYTES = 2_200;
/** Attempts of one reader call that keeps losing a database race. */
const AUDIT_READ_ATTEMPTS = 3;
/** Rows are collected in this part of the work window; the rest is for the release check. */
const AUDIT_COLLECT_DIVISOR = 3;
/** The plaintext of every cursor, so its sealed length tells nothing of the position in it. */
const AUDIT_CURSOR_BYTES = 1_185;
/** 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z: the instants Sharing reads. */
const MIN_AUDIT_INSTANT_MS = -62_135_596_800_000;
const MAX_AUDIT_INSTANT_MS = 253_402_300_799_999;

/**
 * Sharing's internal audit-reader port. An older `@rolebook/sharing` peer lacks some or all of it,
 * and a named import of a missing export would fail to link there.
 */
export type SharingPort = Partial<typeof sharingRuntime>;
const importedPort: SharingPort = sharingRuntime;

/*
 * The parts of that port which the declarations of this package name, written out here. Imported by
 * name they would break the type check of an application on an older `@rolebook/sharing`, also with
 * `auditRead` unset. `auditReaders` and the reader call check them against the installed release.
 */

/** A place in the audit history. It holds the stored event ID, so it leaves only sealed. */
export interface AuditPosition {
	/** UTC with exactly six fractional digits. */
	readonly occurredAt: string;
	readonly resourceId: string;
	readonly eventId: string;
}

export interface AuditRow {
	readonly position: AuditPosition;
	readonly event: CommandResult<"audit.list">["events"][number];
	/** Every tenant the event names besides the requested one. */
	readonly otherTenantIds: readonly string[];
}

export interface AuditPage {
	readonly rows: readonly AuditRow[];
	/** Nothing is stored past these rows. */
	readonly exhausted: boolean;
}

export interface AuditReader {
	readonly resourceType: string;
	read(request: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly range: { readonly from: string; readonly to: string };
		readonly order: "desc" | "asc";
		readonly resourceId?: string;
		readonly after?: AuditPosition;
		readonly limit: number;
	}): Promise<AuditPage>;
}

/**
 * The audit reader of every resource type that `sharing` configures. Throws when one has none: the
 * capability is then not offered at all.
 */
export function auditReaders(
	sharing: object,
	port: SharingPort = importedPort,
): ReadonlyMap<string, AuditReader> {
	const { sharingAuditReader, isSharingAuditReadError } = port;
	if (typeof sharingAuditReader !== "function" || typeof isSharingAuditReadError !== "function")
		throw new TypeError("auditRead needs a @rolebook/sharing release with the audit reader");
	let resources: Readonly<Record<string, { readonly adapter: unknown }>> | undefined;
	try {
		resources =
			port.getStaticTransactionRuntime?.(sharing)?.access.resources ??
			port.getVersionedTransactionRuntime?.(sharing).definitionResources;
	} catch {
		// Not an instance Sharing made, such as a wrapper around one.
	}
	if (!resources)
		throw new TypeError(
			"auditRead needs the Sharing instance createSharing or createVersionedSharing returned",
		);
	const readers = new Map<string, AuditReader>();
	for (const [type, { adapter }] of Object.entries(resources)) {
		const reader = sharingAuditReader(adapter);
		if (reader?.resourceType !== type)
			throw new TypeError(`No Sharing audit reader for resource type ${type}`);
		readers.set(type, reader);
	}
	if (readers.size === 0) throw new TypeError("auditRead has no resource type to read");
	return Object.freeze(readers);
}

/**
 * The admission rate, counted in whole milliseconds of credit. `take` answers 0 when it admits, and
 * otherwise how many milliseconds to wait. `at` must be finite; a clock set back earns nothing, and
 * nothing twice.
 */
export function createAuditRate(): { take(at: number): number } {
	const capacity = AUDIT_READ_BURST * AUDIT_READ_INTERVAL_MS;
	let credits = capacity;
	let last: number | undefined;
	return {
		take(at) {
			last ??= at;
			if (at > last) {
				credits = Math.min(capacity, credits + (at - last));
				last = at;
			}
			if (credits < AUDIT_READ_INTERVAL_MS) return AUDIT_READ_INTERVAL_MS - credits;
			credits -= AUDIT_READ_INTERVAL_MS;
			return 0;
		},
	};
}

/** `performance.now()`, or `NaN` when it cannot be read. */
export function readElapsed(): number {
	try {
		return performance.now();
	} catch {
		return Number.NaN;
	}
}

const POSITION_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const LENGTH = /^\d{3}$/;
const INSTANT_LENGTH = 27;

/**
 * A position as a string of exactly `AUDIT_CURSOR_BYTES` UTF-8 bytes: the instant, then the resource
 * ID and the event ID, each after its length in UTF-16 units, then padding. The longest position
 * fills it.
 */
export function encodeAuditCursor(position: AuditPosition): string {
	const sized = (id: string) => `${String(id.length).padStart(3, "0")}${id}`;
	const body = `${position.occurredAt}${sized(position.resourceId)}${sized(position.eventId)}`;
	return body + "\u0000".repeat(AUDIT_CURSOR_BYTES - Buffer.byteLength(body));
}

/** The position that `encodeAuditCursor` made `plaintext` from; `undefined` when there is none. */
export function decodeAuditCursor(plaintext: string): AuditPosition | undefined {
	if (Buffer.byteLength(plaintext) !== AUDIT_CURSOR_BYTES) return undefined;
	const occurredAt = plaintext.slice(0, INSTANT_LENGTH);
	if (!POSITION_INSTANT.test(occurredAt)) return undefined;
	let at = INSTANT_LENGTH;
	const next = (longest: number) => {
		const digits = plaintext.slice(at, at + 3);
		const length = LENGTH.test(digits) ? Number(digits) : 0;
		const id = plaintext.slice(at + 3, at + 3 + length);
		at += 3 + length;
		return length >= 1 && length <= longest && id.length === length && id.isWellFormed()
			? id
			: undefined;
	};
	const resourceId = next(128);
	const eventId = next(256);
	if (resourceId === undefined || eventId === undefined) return undefined;
	const position = Object.freeze({ occurredAt, resourceId, eventId });
	// Also checks the padding, so one position has one plaintext.
	return encodeAuditCursor(position) === plaintext ? position : undefined;
}

const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Whole milliseconds of an RFC 3339 instant, rounded down; `undefined` when it is not one. It reads
 * an instant as Sharing's reader does. Engines differ on long fractions, so none is given to
 * `Date.parse`.
 */
export function instantMs(value: string): number | undefined {
	const match = INSTANT.exec(value);
	if (!match) return undefined;
	const [, local, fraction = "", sign, hours = "0", minutes = "0"] = match;
	const wall = Date.parse(`${local}.000Z`);
	// The round trip refuses what a parser may roll over, such as 30 February or 24:00.
	if (!Number.isFinite(wall) || new Date(wall).toISOString() !== `${local}.000Z`) return undefined;
	if (Number(hours) > 23 || Number(minutes) > 59) return undefined;
	const offset = (Number(hours) * 60 + Number(minutes)) * 60_000 * (sign === "-" ? -1 : 1);
	return wall - offset + Number(fraction.slice(0, 3).padEnd(3, "0"));
}

/**
 * The refusal of a range that starts more than `maxLookbackMs` before `now`, which is finite. The
 * range is never clamped: a cursor is bound to it.
 */
export function lookbackFailure(
	now: number,
	maxLookbackMs: number,
	fromMs: number | undefined,
): CommandFailure | undefined {
	const floor = now - maxLookbackMs;
	// Nothing readable is older than such a floor, and it may lie outside what a `Date` can format.
	if (floor <= MIN_AUDIT_INSTANT_MS) return undefined;
	if (fromMs === undefined) return new CommandFailure("INVALID_PARAMS");
	if (fromMs >= floor) return undefined;
	return new CommandFailure("INVALID_PARAMS", false, {
		code: "LOOKBACK",
		...(floor > MAX_AUDIT_INSTANT_MS ? {} : { earliestFrom: new Date(floor).toISOString() }),
	});
}

/** The rows a page keeps, up to `maxBytes` of serialized result. The first one always fits. */
export function createAuditPage(maxBytes: number): {
	readonly rows: readonly AuditRow[];
	/** `false` when the row would take the page past `maxBytes`; it is then not kept. */
	add(row: AuditRow): boolean;
} {
	const rows: AuditRow[] = [];
	let bytes = AUDIT_PAGE_OVERHEAD_BYTES;
	return {
		rows,
		add(row) {
			const size = Buffer.byteLength(JSON.stringify(row.event)) + 1;
			if (rows.length > 0 && bytes + size > maxBytes) return false;
			rows.push(row);
			bytes += size;
			return true;
		},
	};
}

/** What a rejection is, and all that is kept of it. */
export type AuditFailureKind =
	| "invalid_request"
	| "invalid_row"
	| "contract"
	| "unsupported"
	| "timeout"
	| "race"
	| "other";

/**
 * Sort a rejection. Inspecting a foreign value can run its code and throw, so everything but
 * Sharing's own brand checks is guarded. A `code` counts as Sharing's only on a value Sharing made.
 */
export function classifyAuditFailure(
	error: unknown,
	port: SharingPort = importedPort,
): AuditFailureKind {
	try {
		if (port.isSharingAuditReadError?.(error)) {
			const code: unknown = error.code;
			if (code === "INVALID_REQUEST") return "invalid_request";
			return code === "INVALID_AUDIT_ROW" ? "invalid_row" : "contract";
		}
	} catch {
		return "contract";
	}
	if (port.isUnsupportedAuditStore?.(error) === true) return "unsupported";
	try {
		if (error instanceof CallTimedOut) return "timeout";
		return serializationFailure(error) ? "race" : "other";
	} catch {
		return "other";
	}
}

type Diagnostic = Extract<ConsoleConnectorEvent, { type: "audit_read" }>["reason"];

/** The last check of a page, made right before its frame is handed to the socket. */
export interface AuditClose {
	/** The connector's clock at this check; `NaN` when it could not be read. */
	readonly at: number;
	/** Why the page must not be sent after all. */
	readonly failure?: CommandFailure;
	readonly diagnostic?: Diagnostic;
}

export type AuditOutcome = (
	| { readonly ok: true; readonly result: CommandResult<"audit.list"> }
	| { readonly ok: false; readonly failure: CommandFailure; readonly diagnostic?: Diagnostic }
) & {
	/** Never throws. */
	readonly close: () => AuditClose;
};

/** A fixed answer on its way out of the handler. Only `refusals` tells that one is genuine. */
class Refusal extends Error {
	constructor(
		readonly failure: CommandFailure,
		readonly diagnostic?: Diagnostic,
	) {
		super(failure.code);
	}
}
/** Every refusal this module made. Asking a `WeakSet` runs no code of the value asked about. */
const refusals = new WeakSet<object>();
/** Every signal this module made that a page ends with the rows it has. */
const pageEnds = new WeakSet<object>();

function refusal(failure: CommandFailure, diagnostic?: Diagnostic): Refusal {
	const made = new Refusal(failure, diagnostic);
	refusals.add(made);
	return made;
}

function pageEnd(): Error {
	const made = new Error("The page ends here");
	pageEnds.add(made);
	return made;
}

const busy = () => refusal(new CommandFailure("BUSY", true));
const invalid = (code?: "CURSOR" | "RESOURCE_TYPE") =>
	refusal(new CommandFailure("INVALID_PARAMS", false, code === undefined ? undefined : { code }));

/** The answer to a failed read. Only a failure that a retry can get past is retryable. */
function readerRefusal(kind: AuditFailureKind): Refusal {
	switch (kind) {
		case "invalid_request":
			return invalid();
		case "invalid_row":
			return refusal(
				new CommandFailure("INTERNAL", false, { code: "INVALID_AUDIT_ROW" }),
				"invalid_audit_row",
			);
		case "contract":
			return refusal(new CommandFailure("INTERNAL"), "reader_contract");
		case "unsupported":
			return refusal(
				new CommandFailure("UNSUPPORTED_COMMAND", false, { code: "DATABASE_ENCODING" }),
				"unsupported_database",
			);
		case "timeout":
		case "race":
			return busy();
		default:
			return refusal(new CommandFailure("INTERNAL", true), "read_failed");
	}
}

/** The answer to a host callback that failed. It never withholds a row, nor refuses for good. */
const hostRefusal = (kind: AuditFailureKind) =>
	kind === "timeout" || kind === "race" ? busy() : refusal(new CommandFailure("INTERNAL", true));

/** The wait's own expiry. Foreign code cannot produce it, so no rejection passes for one. */
const EXPIRED = Symbol("audit wait");
type Settled<T> = { readonly value: T } | { readonly kind: AuditFailureKind };

/**
 * Wait for `work` at most `ms`, and never reject. The timer is armed before `work` is invoked, so
 * work that blocks before it returns a promise gets no fresh wait afterwards. A call given up on
 * keeps running; what it settles with later is dropped here, unread.
 */
function waited<T>(
	work: () => T | PromiseLike<T>,
	ms: number,
): Promise<Settled<T> | typeof EXPIRED> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<typeof EXPIRED>((resolve) => {
		timer = setTimeout(resolve, ms, EXPIRED);
	});
	const settled = new Promise<T>((resolve) => resolve(work())).then(
		(value): Settled<T> => ({ value }),
		(error: unknown): Settled<T> => ({ kind: classifyAuditFailure(error) }),
	);
	return Promise.race([settled, expiry]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The jitter of a retry pause. A source that fails gives the longest pause. */
function jitter(options: ResolvedOptions): number {
	try {
		const value: unknown = options.random();
		return typeof value === "number" && value >= 0 && value <= 1 ? value : 1;
	} catch {
		return 1;
	}
}

/**
 * Work the first row of a page cannot do without, the release check included, may use the whole
 * window (`"must"`). Work for a later row may only use the collecting share (`"more"`): when that is
 * over, the page ends with the rows it has.
 */
type Need = "must" | "more";

/**
 * The time one command may take, from its admission: until its signed expiry and at most
 * `AUDIT_WORK_BUDGET_MS`, by the connector's clock and by elapsed time, whichever says more. A clock
 * set back or standing still therefore buys no time.
 */
function createWindow(
	options: ResolvedOptions,
	deadline: number,
	entry: number,
	origin: number,
	lookback: (now: number) => CommandFailure | undefined,
) {
	const window = Math.min(deadline - entry, AUDIT_WORK_BUDGET_MS);
	const share = Math.floor(window / AUDIT_COLLECT_DIVISOR);
	/** The latest instant the clock showed; only moves forward. */
	let high = entry;
	let seen = 0;
	const slowest = { host: 0, read: 0 };

	const sample = () => {
		try {
			const at: unknown = options.clock().getTime();
			return typeof at === "number" && Number.isFinite(at) ? at : Number.NaN;
		} catch {
			return Number.NaN;
		}
	};
	/** `NaN` when unreadable, an `origin` that could not be read included. */
	const elapsed = () => {
		const since = readElapsed() - origin;
		return since >= 0 ? since : Number.NaN;
	};
	const skew = () => refusal(new CommandFailure("CLOCK_SKEW"));

	/** Read both measures once and refuse if either cannot be read. */
	const read = () => {
		const at = sample();
		if (Number.isNaN(at)) throw skew();
		high = Math.max(high, at);
		return high;
	};
	const used = () => {
		const now = read();
		const since = elapsed();
		if (Number.isNaN(since)) throw skew();
		return Math.max(now - entry, since);
	};
	/** Before foreign code is called and after it settled, ahead of whatever it answered. */
	const check = () => {
		const spent = used();
		if (spent > window) throw busy();
		const tooOld = lookback(high);
		if (tooOld) throw refusal(tooOld);
		seen = spent;
		return spent;
	};
	const bound = (need: Need) => (need === "more" ? share : window);

	return {
		/** The request tenant's gate: bounded by the window, but it answers before any clock test. */
		async gate(work: () => unknown): Promise<{ readonly value: unknown; readonly before: number }> {
			const before = elapsed();
			const left = Number.isNaN(window)
				? AUDIT_WORK_BUDGET_MS
				: Math.max(1, window - (Number.isNaN(before) ? 0 : before));
			const outcome = await waited(work, Math.min(options.commandTimeoutMs, left));
			if (outcome === EXPIRED) throw busy();
			if ("kind" in outcome) throw hostRefusal(outcome.kind);
			return { value: outcome.value, before };
		},
		/** The first look at the clock, after the gate answered. */
		start(gateStarted: number) {
			// Every later comparison would silently pass on an admission sample that is not finite.
			if (!Number.isFinite(entry)) throw skew();
			const now = read();
			if (now > deadline) throw refusal(new CommandFailure("COMMAND_EXPIRED"));
			const since = elapsed();
			if (Number.isNaN(since)) throw skew();
			if (Math.max(now - entry, since) > window) throw busy();
			if (!Number.isNaN(gateStarted)) slowest.host = Math.max(0, since - gateStarted);
		},
		check,
		/** Whether the collecting share was over at the latest check. */
		sharePassed: () => seen > share,
		/** One bounded call of foreign code. What it answered is used only if time was left for it. */
		async call<T>(
			source: keyof typeof slowest,
			need: Need,
			work: () => T | PromiseLike<T>,
		): Promise<Settled<T>> {
			const before = check();
			// Work that the slowest call so far would not finish is not started, only to be given up on.
			if (need === "more" && (before > share || before + slowest[source] > share)) throw pageEnd();
			const left = Math.max(1, bound(need) - before);
			const endsWithShare = need === "more" && left < options.commandTimeoutMs;
			const outcome = await waited(work, Math.min(options.commandTimeoutMs, left));
			const after = check();
			slowest[source] = Math.max(slowest[source], after - before);
			if (outcome === EXPIRED) throw endsWithShare ? pageEnd() : busy();
			if ("value" in outcome && need === "more" && after > share) throw pageEnd();
			return outcome;
		},
		/** Pause, unless the pause would outlast the time this work has. */
		async pause(need: Need, choose: () => number) {
			const ms = choose();
			// Checked again: choosing ran the host's `random`, which takes time of its own.
			if (check() + ms > bound(need)) throw need === "more" ? pageEnd() : busy();
			await sleep(ms);
		},
		/** The guarded clock, for an answer that is not a page. */
		sample,
		/** The last check of a page. */
		close(): AuditClose {
			const at = sample();
			if (Number.isNaN(at)) return { at, failure: new CommandFailure("CLOCK_SKEW") };
			high = Math.max(high, at);
			const since = elapsed();
			if (Number.isNaN(since)) return { at, failure: new CommandFailure("CLOCK_SKEW") };
			if (Math.max(high - entry, since) > window)
				return { at, failure: new CommandFailure("BUSY", true) };
			const failure = lookback(high);
			return failure ? { at, failure } : { at };
		},
	};
}

/**
 * Answer one admitted `audit.list`. Never rejects. `admittedAt` is the clock sample and
 * `admittedOrigin` the `performance.now()` that the connector took when it admitted the command; the
 * work window starts there.
 */
export async function auditList(
	options: ResolvedOptions,
	input: unknown,
	deadline: number,
	admittedAt: number = Number.NaN,
	admittedOrigin: number = Number.NaN,
): Promise<AuditOutcome> {
	let lookback: (now: number) => CommandFailure | undefined = () => undefined;
	const time = createWindow(options, deadline, admittedAt, admittedOrigin, (now) => lookback(now));
	const refused = (failure: CommandFailure, diagnostic?: Diagnostic): AuditOutcome => ({
		ok: false,
		failure,
		...(diagnostic === undefined ? {} : { diagnostic }),
		close: () => ({ at: time.sample() }),
	});
	try {
		const settings = options.auditReadSettings as NonNullable<ResolvedOptions["auditReadSettings"]>;
		const { authorize, isTenantEnabled, maxLookbackMs, principal, readers } = settings;
		// Everything below is built from this copy; no callback can change what is read or sealed.
		const params = commandSchemas["audit.list"].params.parse(input);
		const { tenantId, resourceType, order, resourceId, authorizationId, cursor, limit } = params;
		const { from, to } = params.range;

		/** The request `authorize` is asked about: the command's own, or the same for another tenant. */
		const request = (tenant: string): ConsoleAuditReadRequest =>
			Object.freeze({
				operation: "audit.list",
				principal,
				tenantId: tenant,
				resourceType,
				range: Object.freeze({ from, to }),
				order,
				...(resourceId === undefined ? {} : { resourceId }),
				...(authorizationId === undefined ? {} : { authorizationId }),
			});
		/** Whether the host answered exactly `true`. */
		const host = async (work: () => unknown, need: Need) => {
			const outcome = await time.call("host", need, work);
			if ("kind" in outcome) throw hostRefusal(outcome.kind);
			return outcome.value === true;
		};
		const enabled = (tenant: string, need: Need) => host(() => isTenantEnabled(tenant), need);
		const authorized = (tenant: string, need: Need) => host(() => authorize(request(tenant)), need);
		const notEnabled = () => refusal(new CommandFailure("TENANT_NOT_ENABLED"));
		const notAuthorized = () =>
			refusal(new CommandFailure("UNSUPPORTED_COMMAND", false, { reason: "NOT_AUTHORIZED" }));

		const gate = await time.gate(() => isTenantEnabled(tenantId));
		if (gate.value !== true) throw notEnabled();
		time.start(gate.before);
		// Before anything about the request is judged, so a refusal tells nothing about it.
		if (!(await authorized(tenantId, "must"))) throw notAuthorized();

		const reader = readers.get(resourceType);
		if (!reader) throw invalid("RESOURCE_TYPE");
		if (maxLookbackMs !== undefined) {
			const fromMs = instantMs(from);
			lookback = (now) => lookbackFailure(now, maxLookbackMs, fromMs);
		}
		time.check();

		const scope = JSON.stringify([
			"audit.list/1",
			tenantId,
			resourceType,
			from,
			to,
			order,
			resourceId ?? null,
		]);
		let position: AuditPosition | undefined;
		if (cursor !== undefined) {
			try {
				position = decodeAuditCursor(unseal(options, cursor, scope));
			} catch {
				// Not a cursor this connector sealed for this request.
			}
			if (!position) throw invalid("CURSOR");
		}

		/** One reader call. Only a lost race is tried again: any other attempt may still be running. */
		const readPage = async (need: Need, room: number): Promise<AuditPage> => {
			// Assigned by name: a spread hides a field that Sharing renamed from the type check.
			const wanted: { -readonly [K in keyof AuditReadRequest]: AuditReadRequest[K] } = {
				tenantId,
				resourceType,
				range: Object.freeze({ from, to }),
				order,
				limit: room,
			};
			if (resourceId !== undefined) wanted.resourceId = resourceId;
			if (position !== undefined) wanted.after = position;
			Object.freeze(wanted);
			for (let attempt = 1; ; attempt++) {
				const outcome = await time.call("read", need, () => reader.read(wanted));
				if ("value" in outcome) return outcome.value;
				if (outcome.kind !== "race" || attempt === AUDIT_READ_ATTEMPTS)
					throw readerRefusal(outcome.kind);
				const step = 25 * 4 ** (attempt - 1);
				await time.pause(need, () => Math.round(step * (0.5 + 0.5 * jitter(options))));
			}
		};
		/**
		 * Whether every other tenant a row names may be read too, asking once per tenant and `verdicts`.
		 * A check that throws fails the command: withholding would lose the row for the whole walk.
		 */
		const disclosable = async (row: AuditRow, need: Need, verdicts: Map<string, boolean>) => {
			for (const tenant of row.otherTenantIds) {
				let verdict = verdicts.get(tenant);
				if (verdict === undefined) {
					verdict = (await enabled(tenant, need)) && (await authorized(tenant, need));
					verdicts.set(tenant, verdict);
				}
				if (!verdict) return false;
			}
			return true;
		};

		const page = createAuditPage(MAX_AUDIT_PAGE_BYTES);
		/** The other tenants of the rows kept: whom the release check asks about again. */
		const named = new Set<string>();
		/** Rows the cursor has moved past, released or withheld. */
		let consumed = 0;
		let exhausted = false;
		const collect = async () => {
			const verdicts = new Map<string, boolean>();
			for (let calls = 0; calls < MAX_AUDIT_READER_CALLS; calls++) {
				const room = limit - page.rows.length;
				if (room === 0) return;
				const read = await readPage(calls === 0 ? "must" : "more", room);
				for (const row of read.rows) {
					if (await disclosable(row, consumed === 0 ? "must" : "more", verdicts)) {
						// A remembered approval costs nothing here, but adds its tenant to the release check.
						if (
							consumed > 0 &&
							time.sharePassed() &&
							row.otherTenantIds.some((tenant) => !named.has(tenant))
						)
							return;
						if (!page.add(row)) return;
						for (const tenant of row.otherTenantIds) named.add(tenant);
					}
					consumed += 1;
					position = row.position;
				}
				if (read.exhausted) {
					exhausted = true;
					return;
				}
			}
		};
		try {
			await collect();
		} catch (error) {
			if (!pageEnds.has(error as object)) throw error;
		}
		// Every page that is not the last moves the cursor; one that did not would be asked for forever.
		if (!exhausted && consumed === 0) throw readerRefusal("contract");

		// The release check: everything is asked again, and no answer from above is used.
		if (!(await enabled(tenantId, "must"))) throw notEnabled();
		if (!(await authorized(tenantId, "must"))) throw notAuthorized();
		const verdicts = new Map<string, boolean>();
		const events: AuditRow["event"][] = [];
		for (const row of page.rows)
			if (await disclosable(row, "must", verdicts)) events.push(row.event);

		const result = exhausted
			? { events, nextCursor: null, exhausted }
			: {
					events,
					nextCursor: seal(options, encodeAuditCursor(position as AuditPosition), scope),
					exhausted,
				};
		return {
			ok: true,
			result: result as CommandResult<"audit.list">,
			close() {
				try {
					return time.close();
				} catch {
					return {
						at: Number.NaN,
						failure: new CommandFailure("INTERNAL", true),
						diagnostic: "read_failed",
					};
				}
			},
		};
	} catch (error) {
		// Anything but this module's own refusal is a defect here, and is not looked at.
		if (refusals.has(error as object)) {
			const { failure, diagnostic } = error as Refusal;
			return refused(failure, diagnostic);
		}
		const { failure, diagnostic } = readerRefusal("other");
		return refused(failure, diagnostic);
	}
}
