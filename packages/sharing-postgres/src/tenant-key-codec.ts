/**
 * PostgreSQL hierarchy-profile tenant-key codec (codec packet v3, normative v2). Internal to the
 * first-party PostgreSQL adapter: nothing here is exported from the package entry.
 *
 * One permanent header row per control profile (`<prefix>_tenant_key_codec`) records `unbound`,
 * `bound(text|uuid)` or `repair_required`. Every control key this code WRITES or reads (B, A, H,
 * link, inventory, principal generations and every future control relation) is a `TenantKey`: the
 * canonical form of the tenant under the profile codec (`text`: the exact bytes; `uuid`: lowercase
 * hyphenated). Admission-bearing/enrolled state of a bound profile is canonical; a legacy NONSTICKY
 * B alias row written by an older flat writer is tolerated as inert (first bind does not scan it, it
 * never carries an admission) until the offline repair merges it. Flat routes keep
 * the caller's raw bytes for policy, identity, journal, metadata, callbacks and core; once B/A shows
 * an enrolled tenant, a raw spelling that differs from its `TenantKey` is refused (typed, closed)
 * before R/G/T/E/I. SQLite keeps exact text and has no codec.
 *
 * Codec sources (never operator- or caller-supplied): a facade uses the unanimous captured
 * `PostgresAdapterContext.tenantSqlType` of its contexts; a store/repair uses the bound header, or,
 * while `unbound`, the unanimous decode of its complete registered descriptor registry (read under
 * the registry T0 lock). The bootstrap descriptor and its digest carry no codec.
 */
import { HierarchyUnavailableError } from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import { asString } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";

export type PostgresTenantCodec = "text" | "uuid";

/** A runtime-validated canonical control-family tenant key under one profile codec. */
export type TenantKey = string & { readonly __postgresTenantKey: true };

export type TenantKeyCodecHeader =
	| { readonly state: "unbound"; readonly codec: null }
	| { readonly state: "bound"; readonly codec: PostgresTenantCodec }
	| { readonly state: "repair_required"; readonly codec: null };

const UUID_INPUT = /^(?:[0-9A-Fa-f]{4}-?){7}[0-9A-Fa-f]{4}$/;
const UUID_CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The cause attached to the closed refusal of a raw tenant spelling that differs from its canonical
 * control key (enrolled alias) or is not a valid key under the codec. The public envelope is the
 * existing closed `HIERARCHY_UNAVAILABLE(profile_mismatch)`; the cause only aids diagnosis.
 */
export class TenantKeyNoncanonicalError extends Error {
	readonly code = "tenant_key_noncanonical" as const;
	constructor() {
		super("Tenant key is not canonical for this hierarchy control profile");
		this.name = "TenantKeyNoncanonicalError";
	}
}

/** The closed refusal for a noncanonical/invalid tenant spelling at a hierarchy control boundary. */
export function noncanonicalTenantKey(): HierarchyUnavailableError {
	return new HierarchyUnavailableError("profile_mismatch", {
		cause: new TenantKeyNoncanonicalError(),
	});
}

export function isTenantKeyNoncanonical(error: unknown): boolean {
	return (
		error instanceof HierarchyUnavailableError &&
		error.reason === "profile_mismatch" &&
		error.cause instanceof TenantKeyNoncanonicalError
	);
}

/**
 * `text`: valid exactly when PostgreSQL text can hold it (no NUL) and non-empty, bytes preserved.
 * `uuid`: one of PostgreSQL's uuid input forms, then lowercase hyphenated. Undefined when invalid.
 */
export function normalizeControlTenantKey(
	raw: unknown,
	codec: PostgresTenantCodec,
): TenantKey | undefined {
	if (typeof raw !== "string" || raw.length === 0) return undefined;
	if (codec === "text") return raw.includes("\u0000") ? undefined : (raw as TenantKey);
	const body = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
	if (!UUID_INPUT.test(body)) return undefined;
	const hex = body.replaceAll("-", "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as TenantKey;
}

/** Whether `value` is already the canonical key under `codec` (no normalization performed). */
export function isCanonicalTenantKey(
	value: unknown,
	codec: PostgresTenantCodec,
): value is TenantKey {
	if (typeof value !== "string") return false;
	return codec === "uuid"
		? UUID_CANONICAL.test(value)
		: normalizeControlTenantKey(value, "text") === value;
}

/**
 * Trusted helpers never normalize opportunistically: the key must ALREADY be canonical, otherwise
 * the closed refusal (no SQL is issued for it).
 */
export function requireTenantKey(value: unknown, codec: PostgresTenantCodec): TenantKey {
	if (!isCanonicalTenantKey(value, codec)) throw noncanonicalTenantKey();
	return value;
}

/** Exact `descriptor_binding` decode: eight `|` parts, index 4 ∈ {text, uuid}; else mismatch. */
export function decodeBindingCodec(binding: unknown): PostgresTenantCodec {
	const parts = typeof binding === "string" ? binding.split("|") : [];
	const codec = parts[4];
	if (parts.length !== 8 || (codec !== "text" && codec !== "uuid"))
		throw new HierarchyUnavailableError("profile_mismatch");
	return codec;
}

/** Unanimous decode of a COMPLETE registry; `"mixed"` when the descriptors disagree. */
export function decodeRegistryCodec(
	bindings: readonly unknown[],
): PostgresTenantCodec | "mixed" | "empty" {
	let found: PostgresTenantCodec | undefined;
	for (const binding of bindings) {
		const codec = decodeBindingCodec(binding);
		if (found !== undefined && found !== codec) return "mixed";
		found = codec;
	}
	return found ?? "empty";
}

/** The facade's prospective codec: unanimous over its captured contexts; mixed is a TypeError. */
export function unanimousContextCodec(codecs: Iterable<PostgresTenantCodec>): PostgresTenantCodec {
	let found: PostgresTenantCodec | undefined;
	for (const codec of codecs) {
		if (found !== undefined && found !== codec)
			throw new TypeError("Hierarchy contexts disagree on the tenant key codec");
		found = codec;
	}
	if (found === undefined) throw new TypeError("No hierarchy contexts");
	return found;
}

function sqlState(error: unknown, codes: readonly string[]): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
		const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
		if (typeof code === "string" && codes.includes(code)) return true;
		current = cause;
	}
	return false;
}

/**
 * Decodes the header rows. Missing table/row, more than one row, wrong profile id, unsupported
 * version or an inconsistent state/codec pair is `profile_mismatch`: never a flat fallback.
 */
export function decodeCodecHeader(
	rows: readonly SqlRow[],
	tables: HierarchyControlTableNames,
): TenantKeyCodecHeader {
	const row = rows[0];
	if (rows.length !== 1 || !row) throw new HierarchyUnavailableError("profile_mismatch");
	const state = asString(row.state);
	const codec = row.codec === null ? null : asString(row.codec);
	if (asString(row.profile_id) !== tables.profileId || Number(row.version) !== 1)
		throw new HierarchyUnavailableError("profile_mismatch");
	if (state === "bound" && (codec === "text" || codec === "uuid"))
		return Object.freeze({ state, codec });
	if ((state === "unbound" || state === "repair_required") && codec === null)
		return Object.freeze({ state, codec: null });
	throw new HierarchyUnavailableError("profile_mismatch");
}

export const CODEC_HEADER_COLUMNS = "profile_id, state, codec, version";

/** Reads the header (optionally `FOR UPDATE`); a missing relation is `profile_mismatch`. */
export async function readCodecHeader(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	lock: "none" | "update" = "none",
): Promise<TenantKeyCodecHeader> {
	let rows: readonly SqlRow[];
	try {
		rows = (
			await tx.query<SqlRow>(
				`SELECT ${CODEC_HEADER_COLUMNS} FROM ${quoteIdentifier(tables.tenantKeyCodec)} LIMIT 2${lock === "update" ? " FOR UPDATE" : ""}`,
			)
		).rows;
	} catch (error) {
		if (sqlState(error, ["42P01", "42703"]))
			throw new HierarchyUnavailableError("profile_mismatch", { cause: error });
		throw error;
	}
	return decodeCodecHeader(rows, tables);
}

/** The complete registry's unanimous codec (caller holds the registry T0 lock). */
export async function readRegistryCodec(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
): Promise<PostgresTenantCodec | "mixed" | "empty"> {
	const rows = await tx.query<SqlRow>(
		`SELECT descriptor_binding, profile_id FROM ${quoteIdentifier(tables.descriptorProfile)} ORDER BY sharing_table_prefix`,
	);
	for (const row of rows.rows)
		if (asString(row.profile_id) !== tables.profileId)
			throw new HierarchyUnavailableError("profile_mismatch");
	return decodeRegistryCodec(rows.rows.map((row) => row.descriptor_binding));
}

/**
 * A store's codec (no contexts): bound header ⇒ its codec; `unbound` ⇒ the unanimous registry
 * decode (mixed/empty ⇒ `profile_mismatch`); `repair_required` ⇒ `profile_mismatch`.
 */
export async function resolveStoreCodec(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
): Promise<PostgresTenantCodec> {
	const header = await readCodecHeader(tx, tables);
	if (header.state === "bound") return header.codec;
	if (header.state === "repair_required") throw new HierarchyUnavailableError("profile_mismatch");
	const codec = await readRegistryCodec(tx, tables);
	if (codec === "mixed" || codec === "empty")
		throw new HierarchyUnavailableError("profile_mismatch");
	return codec;
}

/**
 * The header CAS of a first enrollment, at its rank after H X and before R (v2 "Codec source and
 * first bind"). The caller holds registry T0 SHARE since before its first snapshot, B X and A X of
 * the enrolling key, and has written H. Steps:
 * 1. the complete registry decodes unanimously to `codec` (mixed ⇒ `profile_mismatch`, nothing
 *    written: the caller's transaction rolls A/H/B back);
 * 2. bounded first-bind proof: no admission row other than the enrolling tenant's (H, link and
 *    inventory are A-referential; nonsticky B aliases are inert and not scanned);
 * 3. `UPDATE ... SET state = 'bound' WHERE state = 'unbound'`; on zero rows re-read and require
 *    `bound` with an equal codec. A concurrent first enroller serializes on the header row (40001 ⇒
 *    the existing bounded retry).
 */
export async function bindCodecHeader(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	codec: PostgresTenantCodec,
	tenantKey: TenantKey,
): Promise<void> {
	const registry = await readRegistryCodec(tx, tables);
	if (registry !== codec) throw new HierarchyUnavailableError("profile_mismatch");
	const header = await readCodecHeader(tx, tables);
	if (header.state === "bound") {
		if (header.codec !== codec) throw new HierarchyUnavailableError("profile_mismatch");
		return;
	}
	if (header.state === "repair_required") throw new HierarchyUnavailableError("profile_mismatch");
	const other = await tx.query<SqlRow>(
		`SELECT 1 AS present FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id <> $1 LIMIT 1`,
		[tenantKey],
	);
	if (other.rows.length !== 0) throw new HierarchyUnavailableError("profile_mismatch");
	const updated = await tx.query<SqlRow>(
		`UPDATE ${quoteIdentifier(tables.tenantKeyCodec)} SET state = 'bound', codec = $1 WHERE state = 'unbound' RETURNING 1 AS bound`,
		[codec],
	);
	if (updated.rows.length === 1) return;
	const reread = await readCodecHeader(tx, tables);
	if (reread.state !== "bound" || reread.codec !== codec)
		throw new HierarchyUnavailableError("profile_mismatch");
}
