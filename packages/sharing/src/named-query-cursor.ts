/**
 * ROLEBOOK-35 named-query cursor v1: the sealed payload and its staged validation.
 *
 * Stages, in this order, each answering with the first failure it finds:
 *   1. open (syntax, AEAD under any configured key, this environment/tenant/actor) - INVALID_CURSOR
 *   2. generic payload: exact keys, types and bounds, the position scalar checked against the union
 *      of scalar types, `expiresAt === issuedAt + 900000` - INVALID_CURSOR
 *   3. registry compatibility: query name, versions, profile and the query, filter, context and
 *      session digests - CURSOR_STALE_RESTART, even when the old query sorted by another type
 *   4. the position against the selected query's sort type and bounds - INVALID_CURSOR
 *   5. inside the page transaction: the policy digest and the time window against the captured
 *      database `evaluatedAt` - CURSOR_STALE_RESTART (`policyAndTimeCompatible`)
 */
import { canonicalValueJson } from "@rolebook/core";
import {
	MAX_NAMED_QUERY_PAYLOAD_UNITS,
	type NamedQueryCursorScope,
	type NamedQueryCursorSealer,
} from "./cursors.js";
import {
	type CandidatePosition,
	type CompiledQuery,
	nameGrammar,
	NAMED_QUERY_LIMITS,
	strictId,
	strictString,
	typedScalar,
} from "./named-query-registry.js";
import type { QueryScalar } from "./named-query-types.js";

export const NAMED_QUERY_CURSOR_VERSION = 1;
export const NAMED_QUERY_PROFILE = "sql-binary-v1";
/** Each returned cursor is a fresh 15-minute lease from its page's evaluation time. */
export const NAMED_QUERY_CURSOR_LEASE_MS = 900_000;

const DIGEST = /^[0-9a-f]{64}$/;
const PAYLOAD_KEYS = [
	"version",
	"queryName",
	"queryVersion",
	"schemaVersion",
	"profile",
	"queryDigest",
	"filterDigest",
	"contextDigest",
	"sessionDigest",
	"policyDigest",
	"position",
	"issuedAt",
	"expiresAt",
] as const;

export interface NamedQueryCursorPayload {
	readonly version: 1;
	readonly queryName: string;
	readonly queryVersion: string;
	readonly schemaVersion: string;
	readonly profile: typeof NAMED_QUERY_PROFILE;
	readonly queryDigest: string;
	readonly filterDigest: string;
	readonly contextDigest: string;
	readonly sessionDigest: string;
	readonly policyDigest: string;
	readonly position: CandidatePosition;
	readonly issuedAt: number;
	readonly expiresAt: number;
}

/** What the request selected, compared against an authenticated payload in stage 3. */
export interface CursorExpectation {
	readonly compiled: CompiledQuery;
	readonly filterDigest: string;
	readonly contextDigest: string;
	readonly sessionDigest: string;
}

export type CursorOpening =
	| { readonly ok: true; readonly payload: NamedQueryCursorPayload }
	| { readonly ok: false; readonly code: "INVALID_CURSOR" | "CURSOR_STALE_RESTART" };

const INVALID = Object.freeze({ ok: false, code: "INVALID_CURSOR" } as const);
const STALE = Object.freeze({ ok: false, code: "CURSOR_STALE_RESTART" } as const);

function sameKeys(value: object, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** A union-typed position scalar: a safe integer, a boolean or a strict-profile string. */
function genericScalar(value: unknown): value is QueryScalar {
	return (
		(typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) ||
		typeof value === "boolean" ||
		strictString(value, NAMED_QUERY_LIMITS.valueUnits)
	);
}

function genericPosition(value: unknown): CandidatePosition | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.null !== "boolean" || !strictId(record.id)) return undefined;
	if (record.null) {
		if (!sameKeys(record, ["null", "id"])) return undefined;
		return Object.freeze({ null: true, id: record.id });
	}
	if (!sameKeys(record, ["null", "value", "id"]) || !genericScalar(record.value)) return undefined;
	return Object.freeze({ null: false, value: record.value, id: record.id });
}

const safeTime = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Stage 2: decode an authenticated payload string, or `undefined` (INVALID_CURSOR). */
export function parseCursorPayload(text: string): NamedQueryCursorPayload | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	if (!sameKeys(record, PAYLOAD_KEYS)) return undefined;
	const position = genericPosition(record.position);
	const { issuedAt, expiresAt } = record;
	if (
		record.version !== NAMED_QUERY_CURSOR_VERSION ||
		!nameGrammar(record.queryName) ||
		!nameGrammar(record.queryVersion) ||
		!nameGrammar(record.schemaVersion) ||
		typeof record.profile !== "string" ||
		!strictString(record.profile, 64) ||
		!position ||
		!safeTime(issuedAt) ||
		!safeTime(expiresAt) ||
		expiresAt !== issuedAt + NAMED_QUERY_CURSOR_LEASE_MS
	)
		return undefined;
	for (const key of [
		"queryDigest",
		"filterDigest",
		"contextDigest",
		"sessionDigest",
		"policyDigest",
	] as const)
		if (typeof record[key] !== "string" || !DIGEST.test(record[key] as string)) return undefined;
	const payload = Object.freeze({
		...(record as unknown as NamedQueryCursorPayload),
		position,
	});
	// The payload was sealed as canonical JSON; any other spelling was not issued by this format.
	try {
		if (canonicalValueJson(payload) !== text) return undefined;
	} catch {
		return undefined;
	}
	return payload;
}

/**
 * Stages 1 to 4, all before any database work. The profile is compared in stage 3: an unknown
 * profile string is a well-formed payload of another profile, so the cursor is stale, not invalid.
 */
export function openNamedQueryCursor(
	sealer: NamedQueryCursorSealer,
	cursor: string,
	scope: NamedQueryCursorScope,
	expected: CursorExpectation,
): CursorOpening {
	let text: string;
	try {
		text = sealer.unseal(cursor, scope);
	} catch {
		return INVALID;
	}
	const payload = parseCursorPayload(text);
	if (!payload) return INVALID;
	const { definition, queryDigest } = expected.compiled;
	if (
		payload.queryName !== definition.name ||
		payload.queryVersion !== definition.version ||
		payload.schemaVersion !== definition.schemaVersion ||
		payload.profile !== NAMED_QUERY_PROFILE ||
		payload.queryDigest !== queryDigest ||
		payload.filterDigest !== expected.filterDigest ||
		payload.contextDigest !== expected.contextDigest ||
		payload.sessionDigest !== expected.sessionDigest
	)
		return STALE;
	const { position } = payload;
	if (!position.null && typedScalar(definition.sort.type, position.value) === undefined)
		return INVALID;
	return Object.freeze({ ok: true, payload });
}

/** Stage 5, inside the transaction, after policy selection and before principal resolution. */
export function policyAndTimeCompatible(
	payload: NamedQueryCursorPayload,
	policyDigest: string,
	evaluatedAt: number,
): boolean {
	return (
		payload.policyDigest === policyDigest &&
		evaluatedAt < payload.expiresAt &&
		payload.issuedAt <= evaluatedAt
	);
}

/**
 * Build and seal the next cursor. A payload longer than the plaintext bound is never truncated:
 * this throws, and the page fails `QUERY_UNAVAILABLE`.
 */
export function sealNamedQueryCursor(
	sealer: NamedQueryCursorSealer,
	scope: NamedQueryCursorScope,
	fields: Omit<NamedQueryCursorPayload, "version" | "profile" | "issuedAt" | "expiresAt"> & {
		readonly evaluatedAt: number;
	},
): string {
	const { evaluatedAt, ...rest } = fields;
	const expiresAt = evaluatedAt + NAMED_QUERY_CURSOR_LEASE_MS;
	if (!safeTime(evaluatedAt) || !Number.isSafeInteger(expiresAt))
		throw new RangeError("Cursor time is outside the safe integer range");
	const position: CandidatePosition = rest.position.null
		? { null: true, id: rest.position.id }
		: { null: false, value: rest.position.value as QueryScalar, id: rest.position.id };
	const payload: NamedQueryCursorPayload = {
		version: NAMED_QUERY_CURSOR_VERSION,
		queryName: rest.queryName,
		queryVersion: rest.queryVersion,
		schemaVersion: rest.schemaVersion,
		profile: NAMED_QUERY_PROFILE,
		queryDigest: rest.queryDigest,
		filterDigest: rest.filterDigest,
		contextDigest: rest.contextDigest,
		sessionDigest: rest.sessionDigest,
		policyDigest: rest.policyDigest,
		position,
		issuedAt: evaluatedAt,
		expiresAt,
	};
	const text = canonicalValueJson(payload);
	if (text.length > MAX_NAMED_QUERY_PAYLOAD_UNITS)
		throw new RangeError("Cursor payload exceeds its plaintext bound");
	return sealer.seal(text, scope);
}
