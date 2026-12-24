import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { validOpaqueId } from "./commands.js";
import { InvalidCursorError } from "./errors.js";
import {
	boundInvocationActive,
	cursorBindingTail,
	MembershipBridgeError,
	type MembershipCursorBinding,
	type MembershipCursorKind,
} from "./membership-bridge.js";
import { captureSecretKey, generateSecretKey } from "./tokens.js";
import { MAX_AUDIT_CURSOR_LENGTH, MAX_OPAQUE_ID_LENGTH } from "./types.js";

/**
 * `listAccessible()` never hands an adapter's raw position to its caller. An adapter's position is
 * typically the ID of the last candidate it scanned, which may be a resource the actor was denied,
 * so core seals it with AES-256-GCM before returning it and opens the caller's cursor before any
 * identity or storage callback runs. Adapters keep issuing and receiving raw positions.
 *
 * Sealed format, base64url without padding (version 1, always 298 bytes, 398 characters):
 *
 *   version (1) || nonce (24) || ciphertext (257) || GCM tag (16)
 *
 * The first 12 nonce bytes select a per-cursor AES-256 key, HMAC-SHA256(cursorKey, those bytes);
 * the last 12 are the GCM IV. That extended nonce keeps a long-lived configured key well inside
 * GCM's random-IV limits. `cursorKey` is HKDF-SHA256 of the configured secret under a fixed label,
 * so one secret can safely back both these cursors and invitation tokens. The plaintext is the
 * position's UTF-16 code-unit count (one byte) followed by its UTF-16LE code units, zero-padded to
 * `MAX_OPAQUE_ID_LENGTH` units, so every cursor has the same length whatever the position. The
 * associated data binds the format version, tenant, requesting subject, resource type, action,
 * and the permission that action maps to, so a cursor cannot be read or replayed for another.
 *
 * `auditHistory()` seals its adapter positions the same way, under its own label
 * (`rolebook/sharing/audit-cursor/v1`) for both the HKDF key and the associated data, so an audit
 * cursor never opens as a listing cursor or the reverse. Its positions are longer (at most
 * `MAX_AUDIT_CURSOR_LENGTH` UTF-16 units, any non-empty string), so its plaintext carries a two-byte
 * big-endian length followed by the units zero-padded to that bound: 2 + 512 x 2 = 1,026 bytes. The
 * sealed cursor is always 1,067 bytes, 1,423 base64url characters. Its associated data binds the format version, tenant, requesting subject, resource
 * type, resource ID, and the literal `"audit"`. Both sealers derive from the same configured
 * `listingCursorKey` secrets.
 *
 * `listAccess()` seals its adapter positions with the listing cursor's plaintext layout (so the
 * same 298 bytes, 398 characters) under its own label, `rolebook/sharing/access-cursor/v1`, for
 * both the HKDF key and the associated data. Its associated data binds the format version, tenant,
 * requesting subject, resource type, and the literal `"listAccess"`. A `listAccess()` cursor
 * therefore never opens as a `listAccessible()` or audit cursor, nor the reverse, even under the
 * same configured secret.
 *
 * `listGrants()` seals the last returned grant ID in the listing layout (298 bytes, 398
 * base64url characters). The HKDF label is `rolebook/sharing/grants-cursor/v1`. Its associated
 * data binds that label, the version, tenant, actor type and ID, includeInactive and audience.
 *
 * `governance.listRequests()` seals the last request ID a page examined, prefixed with a 16-digit
 * zero-padded expiry, under `rolebook/sharing/governance-requests-cursor/v1`. Its plaintext pads
 * to 145 UTF-16 units (332 sealed bytes, 443 base64url characters) and its associated data binds
 * the tenant, the bound actor and the normalized status and resource filters, so a cursor never
 * opens for another tenant, actor or filter set, and an expired one is refused.
 *
 * Membership-bound runtimes (the private membership bridge) bind the listing, access,
 * subject-access and audit cursors additionally to verified bound evidence. Their associated data
 * appends, as separate array elements after the existing scope, the literal
 * `rolebook/sharing/membership-cursor/v1`, the deployment ID, the restore epoch, the canonical
 * decimal tenant counter and the actor's canonical decimal generation; subject-access then appends
 * the target's generation and audit the live resource incarnation. Organization associated data is
 * exactly as before, with nothing appended. Inside a bound invocation a cursor without that evidence
 * neither seals nor opens (there is no retry with the organization bytes), and every other cursor
 * kind (grants, owner inventory, readmission, governance requests, named queries, delegated
 * attempts) is unavailable. Formats, keys, lengths and padding are unchanged.
 */

/** The longest client cursor `listAccessible()` will try to open; longer input is rejected unread. */
const MAX_LISTING_CURSOR_LENGTH = 512;
/** The longest client cursor `auditHistory()` will try to open; a sealed one is 1,423 characters. */
const MAX_SEALED_AUDIT_CURSOR_LENGTH = 2_048;
/** How many keys `listingCursorKey` may list for rotation: one to seal, the rest only to open. */
const MAX_LISTING_CURSOR_KEYS = 8;

const FORMAT_VERSION = 1;
const KEY_BYTES = 32;
const SUBKEY_SELECTOR_BYTES = 12;
const NONCE_BYTES = SUBKEY_SELECTOR_BYTES + 12;
const TAG_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const KEY_SALT = "rolebook/sharing";
/** HKDF info for the listing cursor key, and the label leading every listing cursor's associated data. */
const KEY_INFO = "rolebook/sharing/listing-cursor/v1";
/** The same for audit cursors; a different label, so neither kind of cursor opens as the other. */
const AUDIT_KEY_INFO = "rolebook/sharing/audit-cursor/v1";
/** The same for `listAccess()` cursors; a third label, so none of the three opens as another. */
const ACCESS_KEY_INFO = "rolebook/sharing/access-cursor/v1";
const INVALID_SEALED_ACCESS_CURSOR =
	"cursor must be a listAccess cursor issued for this tenant, actor, and resource type";
const INVALID_SEALED_CURSOR =
	"cursor must be a listing cursor issued for this tenant, actor, resource type, and action";
const INVALID_SEALED_AUDIT_CURSOR =
	"cursor must be an audit cursor issued for this tenant, actor, and resource";

/** Everything a sealed cursor is bound to besides its key. */
export interface ListingCursorScope {
	readonly tenantId: string;
	readonly subject: { readonly type: string; readonly id: string };
	readonly type: string;
	readonly action: string;
	readonly permission: string;
}

export interface ListingCursorSealer {
	/** The shared structural check, without opening; throws `InvalidCursorError`. */
	precheck(cursor: unknown): void;
	/** Seal an adapter position for the caller. The position must be a valid opaque ID. */
	seal(position: string, scope: ListingCursorScope, binding?: MembershipCursorBinding): string;
	/** Open a caller's cursor, or throw `InvalidCursorError` without revealing why. */
	unseal(cursor: unknown, scope: ListingCursorScope, binding?: MembershipCursorBinding): string;
}

/** Everything a sealed audit cursor is bound to besides its key: one actor reading one resource. */
export interface AuditCursorScope {
	readonly tenantId: string;
	readonly subject: { readonly type: string; readonly id: string };
	readonly resource: { readonly type: string; readonly id: string };
}

export interface AuditCursorSealer {
	/** The shared structural check, without opening; throws `InvalidCursorError`. */
	precheck(cursor: unknown): void;
	/**
	 * Seal an adapter audit position for the caller. The position must be a non-empty string of at
	 * most `MAX_AUDIT_CURSOR_LENGTH` UTF-16 units.
	 */
	seal(position: string, scope: AuditCursorScope, binding?: MembershipCursorBinding): string;
	/** Open a caller's cursor, or throw `InvalidCursorError` without revealing why. */
	unseal(cursor: unknown, scope: AuditCursorScope, binding?: MembershipCursorBinding): string;
}

/** Everything a sealed `listAccess()` cursor is bound to besides its key. */
export interface AccessCursorScope {
	readonly tenantId: string;
	readonly subject: { readonly type: string; readonly id: string };
	readonly type: string;
}

export interface AccessCursorSealer {
	/** The shared structural check, without opening; throws `InvalidCursorError`. */
	precheck(cursor: unknown): void;
	/** Seal an adapter position for the caller. The position must be a valid opaque ID. */
	seal(position: string, scope: AccessCursorScope, binding?: MembershipCursorBinding): string;
	/** Open a caller's cursor, or throw `InvalidCursorError` without revealing why. */
	unseal(cursor: unknown, scope: AccessCursorScope, binding?: MembershipCursorBinding): string;
}

/**
 * Everything a sealed `governance.listRequests()` cursor is bound to besides its key: the tenant,
 * the bound actor and the exact filters of the listing that issued it.
 */
export interface GovernanceRequestCursorScope {
	readonly tenantId: string;
	readonly actor: { readonly type: string; readonly id: string };
	/** The status filter, as the caller passed it (order and duplicates are normalized). */
	readonly status?: readonly string[];
	readonly resource?: { readonly type: string; readonly id: string };
}

/**
 * Seals the last order key a `governance.listRequests()` page examined. The order key is a hidden
 * request ID, possibly of a request the caller may not see, so it never leaves in plaintext.
 */
export interface GovernanceRequestCursorSealer {
	/** Seal `lastOrderKey` for the caller, valid until `now + GOVERNANCE_REQUEST_CURSOR_TTL_MS`. */
	seal(lastOrderKey: string, scope: GovernanceRequestCursorScope, now: number): string;
	/**
	 * Open a caller's cursor, or throw `InvalidCursorError` without revealing why: tampered, issued
	 * for another tenant, actor or filter set, sealed under an unknown key, or expired at `now`.
	 */
	unseal(cursor: unknown, scope: GovernanceRequestCursorScope, now: number): string;
}

/** The sealers of one `createSharing` instance, derived from the same configured secrets. */
export interface CursorSealers {
	readonly readmission: CursorSealer<string>;
	readonly listing: ListingCursorSealer;
	readonly audit: AuditCursorSealer;
	readonly access: AccessCursorSealer;
	readonly governanceRequests: GovernanceRequestCursorSealer;
	readonly subjectAccess: SubjectAccessCursorSealer;
}

/**
 * Everything a sealed `listSubjectAccess()` cursor is bound to besides its key: the tenant, the
 * inspecting actor, the subject whose access is listed, and the resource type.
 */
export interface SubjectAccessCursorScope {
	readonly tenantId: string;
	readonly actor: { readonly type: string; readonly id: string };
	readonly subject: { readonly type: string; readonly id: string };
	readonly type: string;
}

export interface SubjectAccessCursorSealer {
	/** The shared structural check, without opening; throws `InvalidCursorError`. */
	precheck(cursor: unknown): void;
	seal(
		position: string,
		scope: SubjectAccessCursorScope,
		binding?: MembershipCursorBinding,
	): string;
	/** Open a caller's cursor, or throw `InvalidCursorError` without revealing why. */
	unseal(
		cursor: unknown,
		scope: SubjectAccessCursorScope,
		binding?: MembershipCursorBinding,
	): string;
}

/**
 * Generate a key for the `createSharing` option `listingCursorKey`: 32 random bytes in the checked
 * text form of every generated sharing key, ready to store as a secret environment variable. Give every instance that serves
 * the same listings the same key; replacing it invalidates every outstanding listing cursor
 * unless the old key stays in the list for opening only.
 */
export function generateListingCursorKey(): string {
	return generateSecretKey();
}

/**
 * Capture the configured secrets once, as private copies: one key, or an ordered list whose first
 * key seals and every key opens. Without a configured key, each sharing instance seals with its
 * own random secret: cursors still never reveal a position, but only that instance can open them.
 */
function captureCursorSecrets(value: unknown): readonly Uint8Array[] {
	if (value === undefined) return Object.freeze([randomBytes(KEY_BYTES)]);
	if (!Array.isArray(value))
		return Object.freeze([captureSecretKey(value, "Listing cursor", "generateListingCursorKey")]);
	const length = value.length;
	if (length < 1 || length > MAX_LISTING_CURSOR_KEYS)
		throw new Error(
			`listingCursorKey must be one key or a list of 1 to ${MAX_LISTING_CURSOR_KEYS} keys`,
		);
	const secrets: Uint8Array[] = [];
	for (let index = 0; index < length; index += 1) {
		secrets.push(captureSecretKey(value[index], "Listing cursor", "generateListingCursorKey"));
	}
	return Object.freeze(secrets);
}

/** One sealed cursor format: its label, its plaintext bound, and what its associated data binds. */
interface CursorFormat<TScope> {
	/** HKDF info for the format's key and the first element of its associated data. */
	readonly label: string;
	/** The longest position, in UTF-16 code units, the plaintext holds. */
	readonly units: number;
	/** Bytes of the big-endian position length leading the plaintext. */
	readonly lengthBytes: 1 | 2;
	/** The longest client cursor string decoding is attempted for. */
	readonly maxCursorLength: number;
	readonly validPosition: (position: string) => boolean;
	/** The scope fields bound after the label and format version, in a fixed order. */
	readonly scope: (scope: TScope) => readonly string[];
	readonly invalidPosition: string;
	readonly invalidCursor: string;
	/**
	 * Bindable formats only: the membership cursor kind and the tenant, actor and optional target
	 * its bound evidence must name. Every other format is unavailable inside a bound invocation.
	 */
	readonly bound?:
		| {
				readonly kind: MembershipCursorKind;
				readonly parties: (scope: TScope) => {
					readonly tenantId: string;
					readonly actor: { readonly type: string; readonly id: string };
					readonly target?: { readonly type: string; readonly id: string };
				};
		  }
		| undefined;
}

interface CursorSealer<TScope> {
	seal(position: string, scope: TScope, binding?: MembershipCursorBinding): string;
	unseal(cursor: unknown, scope: TScope, binding?: MembershipCursorBinding): string;
}

/** A bindable format's sealer: also the shared structural check. */
type BindableCursorSealer<TScope> = CursorSealer<TScope> & {
	/**
	 * The shared structural check, without opening: bounded base64url, exact sealed length, version
	 * byte 1 and canonical spelling. Throws `InvalidCursorError` before any evidence I/O.
	 */
	precheck(cursor: unknown): void;
};

const LISTING_FORMAT: CursorFormat<ListingCursorScope> = Object.freeze({
	label: KEY_INFO,
	units: MAX_OPAQUE_ID_LENGTH,
	lengthBytes: 1,
	maxCursorLength: MAX_LISTING_CURSOR_LENGTH,
	validPosition: validOpaqueId,
	scope: (scope: ListingCursorScope) => [
		scope.tenantId,
		scope.subject.type,
		scope.subject.id,
		scope.type,
		scope.action,
		scope.permission,
	],
	invalidPosition: "listing positions must be opaque IDs",
	invalidCursor: INVALID_SEALED_CURSOR,
	bound: Object.freeze({
		kind: "accessible" as const,
		parties: (scope: ListingCursorScope) => ({ tenantId: scope.tenantId, actor: scope.subject }),
	}),
});

interface GrantCursorScope {
	readonly role?: "representedSubject" | "issuer";
	readonly includeRevoked?: boolean;
	readonly includeExpired?: boolean;

	readonly tenantId: string;
	readonly subject: { readonly type: string; readonly id: string };
	readonly includeInactive: boolean;
	readonly audience: string;
}

export function createGrantCursorSealer(value: unknown): CursorSealer<GrantCursorScope> {
	return createCursorSealer<GrantCursorScope>(
		{
			...LISTING_FORMAT,
			bound: undefined,
			label: "rolebook/sharing/grants-cursor/v1",
			scope: ({
				tenantId,
				subject,
				includeInactive,
				audience,
				role,
				includeRevoked,
				includeExpired,
			}) => [
				tenantId,
				subject.type,
				subject.id,
				String(includeInactive),
				audience,
				...(role ? [role, String(includeRevoked), String(includeExpired)] : []),
			],
			invalidCursor: "invalid grant listing cursor",
		},
		captureCursorSecrets(value),
	);
}

const AUDIT_FORMAT: CursorFormat<AuditCursorScope> = Object.freeze({
	label: AUDIT_KEY_INFO,
	units: MAX_AUDIT_CURSOR_LENGTH,
	lengthBytes: 2,
	maxCursorLength: MAX_SEALED_AUDIT_CURSOR_LENGTH,
	validPosition: (position: string) =>
		typeof position === "string" &&
		position.length > 0 &&
		position.length <= MAX_AUDIT_CURSOR_LENGTH,
	scope: (scope: AuditCursorScope) => [
		scope.tenantId,
		scope.subject.type,
		scope.subject.id,
		scope.resource.type,
		scope.resource.id,
		"audit",
	],
	invalidPosition: `audit positions must be non-empty strings of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
	invalidCursor: INVALID_SEALED_AUDIT_CURSOR,
	bound: Object.freeze({
		kind: "audit" as const,
		parties: (scope: AuditCursorScope) => ({ tenantId: scope.tenantId, actor: scope.subject }),
	}),
});

const ACCESS_FORMAT: CursorFormat<AccessCursorScope> = Object.freeze({
	label: ACCESS_KEY_INFO,
	units: MAX_OPAQUE_ID_LENGTH,
	lengthBytes: 1,
	maxCursorLength: MAX_LISTING_CURSOR_LENGTH,
	validPosition: validOpaqueId,
	scope: (scope: AccessCursorScope) => [
		scope.tenantId,
		scope.subject.type,
		scope.subject.id,
		scope.type,
		"listAccess",
	],
	invalidPosition: "listAccess positions must be opaque IDs",
	invalidCursor: INVALID_SEALED_ACCESS_CURSOR,
	bound: Object.freeze({
		kind: "access" as const,
		parties: (scope: AccessCursorScope) => ({ tenantId: scope.tenantId, actor: scope.subject }),
	}),
});

export function createOwnerCursorSealer(value: unknown): AccessCursorSealer {
	return createCursorSealer<AccessCursorScope>(
		{
			...ACCESS_FORMAT,
			bound: undefined,
			label: "rolebook/sharing/owner-inventory-cursor/v1",
			scope: ({ tenantId, subject, type }) => [
				tenantId,
				subject.type,
				subject.id,
				type,
				"ownerInventory",
			],
			invalidCursor: "cursor must belong to this tenant, owner and inventory type",
		},
		captureCursorSecrets(value),
	);
}

const SUBJECT_ACCESS_FORMAT: CursorFormat<SubjectAccessCursorScope> = Object.freeze({
	label: "rolebook/sharing/subject-access-cursor/v1",
	units: MAX_OPAQUE_ID_LENGTH,
	lengthBytes: 1,
	maxCursorLength: MAX_LISTING_CURSOR_LENGTH,
	validPosition: validOpaqueId,
	scope: (scope: SubjectAccessCursorScope) => [
		scope.tenantId,
		scope.actor.type,
		scope.actor.id,
		scope.subject.type,
		scope.subject.id,
		scope.type,
		"listSubjectAccess",
	],
	invalidPosition: "listSubjectAccess positions must be opaque IDs",
	invalidCursor:
		"cursor must be a listSubjectAccess cursor issued for this tenant, actor, subject and type",
	bound: Object.freeze({
		kind: "subject-access" as const,
		parties: (scope: SubjectAccessCursorScope) => ({
			tenantId: scope.tenantId,
			actor: scope.actor,
			target: scope.subject,
		}),
	}),
});

/** HKDF info and associated-data label of `governance.listRequests()` cursors. */
const GOVERNANCE_REQUEST_KEY_INFO = "rolebook/sharing/governance-requests-cursor/v1";
/** How long a `governance.listRequests()` cursor stays valid after it is issued: 15 minutes. */
export const GOVERNANCE_REQUEST_CURSOR_TTL_MS = 15 * 60 * 1_000;
/**
 * Plaintext bound in UTF-16 units: a 16-digit zero-padded expiry, a colon and an order key of at
 * most `MAX_OPAQUE_ID_LENGTH` units. Every cursor pads to this bound, so its length (1 + 24 + 1 +
 * 145 x 2 + 16 = 332 bytes, 443 base64url characters) says nothing about the position.
 */
const GOVERNANCE_REQUEST_UNITS = 16 + 1 + MAX_OPAQUE_ID_LENGTH;
const GOVERNANCE_REQUEST_POSITION = /^(\d{16}):(.+)$/s;

function governanceRequestFilters(scope: GovernanceRequestCursorScope): readonly string[] {
	const status = [...new Set(scope.status ?? [])].sort();
	return [
		scope.tenantId,
		scope.actor.type,
		scope.actor.id,
		JSON.stringify(status),
		scope.resource === undefined ? "" : JSON.stringify([scope.resource.type, scope.resource.id]),
		"listRequests",
	];
}

const GOVERNANCE_REQUEST_FORMAT: CursorFormat<GovernanceRequestCursorScope> = Object.freeze({
	label: GOVERNANCE_REQUEST_KEY_INFO,
	units: GOVERNANCE_REQUEST_UNITS,
	lengthBytes: 1,
	maxCursorLength: MAX_LISTING_CURSOR_LENGTH,
	validPosition: (position: string) => {
		if (typeof position !== "string") return false;
		const match = GOVERNANCE_REQUEST_POSITION.exec(position);
		return match !== null && validOpaqueId(match[2]);
	},
	scope: governanceRequestFilters,
	invalidPosition: "governance request positions must be an expiry and an opaque ID",
	invalidCursor:
		"cursor must be a governance request cursor issued for this tenant, actor and filters",
});

function governanceRequestSealer(secrets: readonly Uint8Array[]): GovernanceRequestCursorSealer {
	const sealer = createCursorSealer(GOVERNANCE_REQUEST_FORMAT, secrets);
	return Object.freeze({
		seal(lastOrderKey: string, scope: GovernanceRequestCursorScope, now: number): string {
			if (!validOpaqueId(lastOrderKey))
				throw new RangeError("governance request order keys must be opaque IDs");
			const expiresAt = now + GOVERNANCE_REQUEST_CURSOR_TTL_MS;
			if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(expiresAt))
				throw new RangeError("governance request cursors need a valid clock");
			return sealer.seal(`${String(expiresAt).padStart(16, "0")}:${lastOrderKey}`, scope);
		},
		unseal(cursor: unknown, scope: GovernanceRequestCursorScope, now: number): string {
			const position = sealer.unseal(cursor, scope);
			const match = GOVERNANCE_REQUEST_POSITION.exec(position);
			const expiresAt = match ? Number(match[1]) : Number.NaN;
			if (!match || !Number.isSafeInteger(now) || !(now < expiresAt))
				throw new InvalidCursorError(GOVERNANCE_REQUEST_FORMAT.invalidCursor);
			return match[2] as string;
		},
	});
}

/**
 * Create the `governance.listRequests()` sealer from a `listingCursorKey` value (one key or an
 * ordered rotation list), under its own label. Without a key the sealer uses a random secret, so
 * only this instance can open its cursors.
 */
export function createGovernanceRequestCursorSealer(value: unknown): GovernanceRequestCursorSealer {
	return governanceRequestSealer(captureCursorSecrets(value));
}

/** Everything a named-query cursor is bound to besides its key. */
export interface NamedQueryCursorScope {
	readonly environmentId: string;
	readonly tenantId: string;
	readonly actor: { readonly type: string; readonly id: string };
}

/** HKDF info and associated-data label of named-query cursors (ROLEBOOK-35 cursor v1). */
export const NAMED_QUERY_CURSOR_LABEL = "rolebook/named-query/v1";
/** The longest named-query payload, in UTF-16 code units, the padded plaintext holds. */
export const MAX_NAMED_QUERY_PAYLOAD_UNITS = 4_096;

/**
 * Named-query cursors seal a canonical JSON payload of at most 4,096 UTF-16 units: a two-byte
 * length then the units zero-padded, 2 + 4,096 x 2 = 8,194 plaintext bytes, so every cursor has the
 * same length (8,235 bytes, 10,980 base64url characters) whatever the position or how many
 * candidates were denied before it. The associated data is the existing JSON array
 * `[label, FORMAT_VERSION, environmentId, tenantId, actor.type, actor.id]`.
 */
const NAMED_QUERY_FORMAT: CursorFormat<NamedQueryCursorScope> = Object.freeze({
	label: NAMED_QUERY_CURSOR_LABEL,
	units: MAX_NAMED_QUERY_PAYLOAD_UNITS,
	lengthBytes: 2,
	maxCursorLength: 12_000,
	validPosition: (position: string) =>
		typeof position === "string" &&
		position.length > 0 &&
		position.length <= MAX_NAMED_QUERY_PAYLOAD_UNITS,
	scope: (scope: NamedQueryCursorScope) => [
		scope.environmentId,
		scope.tenantId,
		scope.actor.type,
		scope.actor.id,
	],
	invalidPosition: `named-query payloads must be non-empty strings of at most ${MAX_NAMED_QUERY_PAYLOAD_UNITS} characters`,
	invalidCursor:
		"cursor must be a named-query cursor issued for this environment, tenant, and actor",
});

export type NamedQueryCursorSealer = CursorSealer<NamedQueryCursorScope>;

/**
 * Create the named-query sealer from an explicit `listingCursorKey`: one key or an ordered list of
 * 1 to 8 keys whose first seals and every key opens. Unlike the listing sealer there is no random
 * default, because named queries are served by many instances: a missing key throws.
 */
export function createNamedQueryCursorSealer(value: unknown): NamedQueryCursorSealer {
	if (value === undefined)
		throw new TypeError("Named queries require an explicit listingCursorKey");
	return createCursorSealer(NAMED_QUERY_FORMAT, captureCursorSecrets(value));
}

type AttemptScope = Omit<NamedQueryCursorScope, "environmentId">;

export function createAttemptCursorSealer(value: unknown): CursorSealer<AttemptScope> {
	if (value === undefined)
		throw new TypeError("Delegated attempts require an explicit sealing key");
	return createCursorSealer<AttemptScope>(
		{
			...NAMED_QUERY_FORMAT,
			bound: undefined,
			units: 8192,
			maxCursorLength: 22000,
			validPosition: (position) =>
				typeof position === "string" && position.length > 0 && position.length <= 8192,
			label: "rolebook/sharing/delegated-attempt/v1",
			scope: ({ tenantId, actor }) => [tenantId, actor.type, actor.id],
			invalidPosition: "Invalid delegated attempt payload",
			invalidCursor: "Invalid delegated attempt handle",
		},
		captureCursorSecrets(value),
	);
}

/** Everything a sealed agent-run attempt handle is bound to besides its key. */
export interface AgentRunAttemptCursorScope {
	readonly tenantId: string;
	readonly actor: { readonly type: string; readonly id: string };
	readonly audience: string;
	readonly runId: string;
	readonly restoreEpoch: string;
	readonly invocationId: string;
}

/**
 * The delegated attempt format under its own label and a wider scope: 2 + 8,192 x 2 plaintext
 * bytes, 16,427 sealed bytes, 21,903 base64url characters for every handle.
 */
export function createAgentRunAttemptCursorSealer(
	value: unknown,
): CursorSealer<AgentRunAttemptCursorScope> {
	if (value === undefined)
		throw new TypeError("Agent run attempts require an explicit sealing key");
	return createCursorSealer<AgentRunAttemptCursorScope>(
		{
			...NAMED_QUERY_FORMAT,
			bound: undefined,
			units: 8192,
			maxCursorLength: 22000,
			validPosition: (position) =>
				typeof position === "string" && position.length > 0 && position.length <= 8192,
			label: "rolebook/sharing/agent-run-attempt/v1",
			scope: ({ tenantId, actor, audience, runId, restoreEpoch, invocationId }) => [
				tenantId,
				actor.type,
				actor.id,
				audience,
				runId,
				restoreEpoch,
				invocationId,
			],
			invalidPosition: "Invalid agent run attempt payload",
			invalidCursor: "Invalid agent run attempt handle",
		},
		captureCursorSecrets(value),
	);
}

function deriveCursorKey(secret: Uint8Array, label: string): Buffer {
	return Buffer.from(hkdfSync("sha256", secret, KEY_SALT, label, KEY_BYTES));
}

function cursorSubkey(cursorKey: Buffer, nonce: Buffer): Buffer {
	return createHmac("sha256", cursorKey).update(nonce.subarray(0, SUBKEY_SELECTOR_BYTES)).digest();
}

/** Build one format's sealer over captured secrets, each derived under the format's own label. */
function createCursorSealer<TScope>(
	format: CursorFormat<TScope>,
	secrets: readonly Uint8Array[],
): BindableCursorSealer<TScope> {
	const keys = Object.freeze(secrets.map((secret) => deriveCursorKey(secret, format.label)));
	const sealingKey = keys[0] as Buffer;
	const plaintextBytes = format.lengthBytes + format.units * 2;
	const sealedBytes = 1 + NONCE_BYTES + plaintextBytes + TAG_BYTES;

	function associatedData(scope: TScope, tail: readonly string[]): Buffer {
		// JSON string encoding is injective, so no two scopes share associated data. Organization
		// cursors have an empty tail: their bytes are exactly the original format's.
		return Buffer.from(
			JSON.stringify([format.label, FORMAT_VERSION, ...format.scope(scope), ...tail]),
			"utf8",
		);
	}

	/**
	 * The bound tail for this call: empty for an organization call, the verified evidence for a
	 * bound one, `undefined` when it must fail closed (a bound invocation without evidence, foreign
	 * evidence, or a format no bound caller may use).
	 */
	function boundTail(scope: TScope, binding: unknown): readonly string[] | undefined {
		const bound = format.bound;
		if (binding === undefined) return boundInvocationActive() ? undefined : [];
		return bound && cursorBindingTail(binding, bound.kind, bound.parties(scope));
	}

	/** Decode a well-formed version-1 cursor of this format, or return `undefined` for anything else. */
	function decodeSealedCursor(value: unknown): Buffer | undefined {
		if (
			typeof value !== "string" ||
			value.length > format.maxCursorLength ||
			!BASE64URL.test(value)
		)
			return undefined;
		const bytes = Buffer.from(value, "base64url");
		// Base64url decoding ignores stray trailing bits; require the canonical spelling so one
		// cursor has exactly one accepted string.
		if (
			bytes.byteLength !== sealedBytes ||
			bytes[0] !== FORMAT_VERSION ||
			bytes.toString("base64url") !== value
		)
			return undefined;
		return bytes;
	}

	function openSealedCursor(cursorKey: Buffer, sealed: Buffer, aad: Buffer): string | undefined {
		const nonce = sealed.subarray(1, 1 + NONCE_BYTES);
		const ciphertext = sealed.subarray(1 + NONCE_BYTES, sealedBytes - TAG_BYTES);
		try {
			const decipher = createDecipheriv(
				"aes-256-gcm",
				cursorSubkey(cursorKey, nonce),
				nonce.subarray(SUBKEY_SELECTOR_BYTES),
				{ authTagLength: TAG_BYTES },
			);
			decipher.setAAD(aad);
			decipher.setAuthTag(sealed.subarray(sealedBytes - TAG_BYTES));
			const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
			const length = plaintext.readUIntBE(0, format.lengthBytes);
			const position = plaintext.toString(
				"utf16le",
				format.lengthBytes,
				format.lengthBytes + length * 2,
			);
			return format.validPosition(position) && position.length === length ? position : undefined;
		} catch {
			return undefined;
		}
	}

	return Object.freeze({
		seal(position: string, scope: TScope, binding?: MembershipCursorBinding): string {
			if (!format.validPosition(position)) throw new RangeError(format.invalidPosition);
			const tail = boundTail(scope, binding);
			if (tail === undefined) throw new MembershipBridgeError("EVIDENCE_MISSING", "cursor scope");
			const plaintext = Buffer.alloc(plaintextBytes);
			plaintext.writeUIntBE(position.length, 0, format.lengthBytes);
			plaintext.write(position, format.lengthBytes, "utf16le");
			const nonce = randomBytes(NONCE_BYTES);
			const cipher = createCipheriv(
				"aes-256-gcm",
				cursorSubkey(sealingKey, nonce),
				nonce.subarray(SUBKEY_SELECTOR_BYTES),
				{ authTagLength: TAG_BYTES },
			);
			cipher.setAAD(associatedData(scope, tail));
			const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
			return Buffer.concat([
				Buffer.of(FORMAT_VERSION),
				nonce,
				ciphertext,
				cipher.getAuthTag(),
			]).toString("base64url");
		},
		unseal(cursor: unknown, scope: TScope, binding?: MembershipCursorBinding): string {
			const sealed = decodeSealedCursor(cursor);
			const tail = sealed && boundTail(scope, binding);
			if (sealed && tail) {
				const aad = associatedData(scope, tail);
				for (const key of keys) {
					const position = openSealedCursor(key, sealed, aad);
					if (position !== undefined) return position;
				}
			}
			throw new InvalidCursorError(format.invalidCursor);
		},
		precheck(cursor: unknown): void {
			if (!decodeSealedCursor(cursor)) throw new InvalidCursorError(format.invalidCursor);
		},
	});
}

/**
 * Create the listing cursor sealer for one `createSharing` instance from its optional
 * `listingCursorKey`: one key, or an ordered list whose first key seals and every key opens.
 */
export function createListingCursorSealer(value: unknown): ListingCursorSealer {
	return createCursorSealer(LISTING_FORMAT, captureCursorSecrets(value));
}

/** Create the audit cursor sealer from the same `listingCursorKey` option, under its own label. */
export function createAuditCursorSealer(value: unknown): AuditCursorSealer {
	return createCursorSealer(AUDIT_FORMAT, captureCursorSecrets(value));
}

/**
 * Create every sealer of one `createSharing` instance from one capture of its `listingCursorKey`,
 * so they share the same secrets, including the random one generated when no key is configured.
 */
export function createCursorSealers(value: unknown): CursorSealers {
	const secrets = captureCursorSecrets(value);
	return Object.freeze({
		readmission: createCursorSealer<string>(
			{
				...AUDIT_FORMAT,
				bound: undefined,
				label: "rolebook/sharing/readmission/v1",
				units: 4096,
				maxCursorLength: 12000,
				validPosition: (value: string) => value.length > 0 && value.length <= 4096,
				scope: (binding: string) => [binding],
				invalidCursor: "Invalid readmission scan cursor",
			},
			secrets,
		),
		listing: createCursorSealer(LISTING_FORMAT, secrets),
		audit: createCursorSealer(AUDIT_FORMAT, secrets),
		access: createCursorSealer(ACCESS_FORMAT, secrets),
		governanceRequests: governanceRequestSealer(secrets),
		subjectAccess: createCursorSealer(SUBJECT_ACCESS_FORMAT, secrets),
	});
}
