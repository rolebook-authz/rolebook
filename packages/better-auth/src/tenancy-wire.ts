/**
 * Internal (no package export yet): the frozen browser-safe wire contract of the tenancy work
 * (architecture §5, "Wire"). Both the server bridge (2A) and the client and React bindings (2B)
 * consume this module and the fixtures in `tests/tenancy-wire-cases.ts` without editing them.
 *
 * A pure leaf: this module imports nothing, at runtime or for types, so neither a server module,
 * a `node:*` built-in, SQL nor an ORM can enter a browser graph through it. It reads no global
 * other than the ECMAScript intrinsics and `TextEncoder`.
 *
 * The values match the current plugin (`plugin.ts`) and client transport
 * (`client/transport.ts`) exactly; `tests/tenancy-kit.test.ts` pins that agreement:
 *
 * - discovery is `GET /rolebook/scope`, answering 200 with exactly
 *   `{status:"ready",scope:{actor,tenant,policy}}` or `{status:"no_active_organization"}`: no
 *   mode, generation, raw binding, role or resolver output and no other status;
 * - operations are `POST /rolebook/v1/<operation>` for the ten direct operation keys, with the
 *   existing JSON protocol;
 * - `x-rolebook-actor` and `x-rolebook-tenant` are optional exact refusal checks on operations;
 *   discovery ignores them. No header is named after the expected scope itself;
 * - refusals use the existing `{error:{code,message}}` envelope.
 */

/** The discovery path. */
export const SCOPE_PATH = "/rolebook/scope";
/** The discovery method. */
export const SCOPE_METHOD = "GET";
/** Every direct operation is `POST` under this prefix. */
export const OPERATION_PATH_PREFIX = "/rolebook/v1/";
/** The operation method. */
export const OPERATION_METHOD = "POST";
/** The request media type an operation requires (`charset`, when given, must be `utf-8`). */
export const REQUEST_MEDIA_TYPE = "application/json";
/** The content type of every JSON response. */
export const RESPONSE_CONTENT_TYPE = "application/json; charset=utf-8";

/** The ten direct operation keys, in the plugin's order (`plugin.ts` `OPERATION_KEYS`). */
export const DIRECT_OPERATIONS = Object.freeze([
	"sharing.authorize",
	"sharing.permissions",
	"sharing.describeInheritedAccess",
	"sharing.describeAccess",
	"sharing.describeAccessDetails",
	"sharing.listAccessible",
	"sharing.auditHistory",
	"sharing.execute",
	"sharing.executeIfUnchanged",
	"sharing.explain",
] as const);

export type DirectOperation = (typeof DIRECT_OPERATIONS)[number];

const DIRECT: ReadonlySet<string> = new Set(DIRECT_OPERATIONS);

/** Whether `value` is exactly one of the ten direct operation keys. */
export function isDirectOperation(value: unknown): value is DirectOperation {
	return typeof value === "string" && DIRECT.has(value);
}

/** The path of one direct operation; anything else throws a `TypeError`. */
export function operationPath(operation: DirectOperation): `/rolebook/v1/${DirectOperation}` {
	if (!isDirectOperation(operation)) throw new TypeError("not a direct Rolebook operation");
	return `${OPERATION_PATH_PREFIX}${operation}`;
}

/** The optional refusal header naming the actor the client expects. */
export const EXPECTED_ACTOR_HEADER = "x-rolebook-actor";
/** The optional refusal header naming the tenant the client expects. */
export const EXPECTED_TENANT_HEADER = "x-rolebook-tenant";

/** The most UTF-16 code units of a scope actor. */
export const MAX_ACTOR_LENGTH = 128;
/** The most UTF-16 code units of a scope tenant. */
export const MAX_TENANT_LENGTH = 128;
/** The most UTF-16 code units of a scope policy label. */
export const MAX_POLICY_LENGTH = 512;

function bounded(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= max;
}

/**
 * A value that travels unchanged as an HTTP header value: visible US-ASCII (0x21 to 0x7E) with
 * interior spaces only. The actor and tenant are sent back as the refusal headers, so each must
 * survive a WHATWG Fetch `Headers` round trip byte for byte. `Headers` trims leading and trailing
 * HTTP whitespace (SP, HTAB, CR, LF), so both `" a"` and `"\ra\n"` arrive as `"a"`. It throws a
 * `TypeError` for NUL, embedded CR or LF, or any code unit above 0xFF (`ByteString`). Fetch permits
 * Latin-1 obs-text (0x80 to 0xFF) in a `ByteString`, but Rolebook's wire contract restricts
 * values to printable US-ASCII with interior spaces only.
 */
const HEADER_SAFE = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;

/**
 * A scope actor: 1 to 128 UTF-16 code units, header-safe (`HEADER_SAFE`). Stricter than the
 * client transport's length-only `decodeScope`: even "café", which Fetch permits, falls
 * outside the server's printable US-ASCII contract.
 */
export function isScopeActor(value: unknown): value is string {
	return bounded(value, MAX_ACTOR_LENGTH) && HEADER_SAFE.test(value);
}

/** A scope tenant: 1 to 128 UTF-16 code units, header-safe, exactly as `isScopeActor`. */
export function isScopeTenant(value: unknown): value is string {
	return bounded(value, MAX_TENANT_LENGTH) && HEADER_SAFE.test(value);
}

/** A scope policy label: a string of 1 to 512 UTF-16 code units. */
export function isScopePolicy(value: unknown): value is string {
	return bounded(value, MAX_POLICY_LENGTH);
}

/** The actor, tenant and policy label the server derived from the authoritative session. */
export interface ServerScope {
	readonly actor: string;
	readonly tenant: string;
	readonly policy: string;
}

/** One discovery answer, strictly classified (the client transport's `ScopeRead`). */
export type ScopeRead =
	| { readonly kind: "ready"; readonly scope: ServerScope; readonly sharingBase: string }
	| { readonly kind: "no_active_organization" }
	| { readonly kind: "signed_out" }
	| { readonly kind: "unavailable"; readonly code: string };

/** The status discriminants of the client controller's `ScopeState`, in its order. */
export const SCOPE_STATE_STATUSES = Object.freeze([
	"inert",
	"verifying",
	"ready",
	"signed_out",
	"no_active_organization",
	"unavailable",
] as const);

export type ScopeStateStatus = (typeof SCOPE_STATE_STATUSES)[number];

/** The kinds of `ScopeRead`, in its order. */
export const SCOPE_READ_KINDS = Object.freeze([
	"ready",
	"no_active_organization",
	"signed_out",
	"unavailable",
] as const);

export type ScopeReadKind = (typeof SCOPE_READ_KINDS)[number];

/** The exact 200 discovery body of a ready scope. */
export interface ReadyScopeBody {
	readonly status: "ready";
	readonly scope: ServerScope;
}

/** The exact 200 discovery body without a selected eligible tenant. */
export interface NoActiveOrganizationBody {
	readonly status: "no_active_organization";
}

export type ScopeBody = ReadyScopeBody | NoActiveOrganizationBody;

/** A decoded discovery body. */
export type DecodedScopeBody =
	| { readonly kind: "ready"; readonly scope: ServerScope }
	| { readonly kind: "no_active_organization" };

/**
 * The own data values of a plain record with exactly `keys`, or `undefined`. Shape is decided
 * before any value is used: the prototype must be `Object.prototype` or `null`, every own key a
 * string in `keys` (no symbol, no extra key, none missing), and every property an enumerable data
 * property. Each value is taken from its descriptor, so no getter runs. An array is refused.
 *
 * A browser cannot detect a Proxy, and a Proxy's descriptor traps would run here. Bodies come from
 * `JSON.parse`, which never makes one; the server side refuses proxies separately.
 */
function exactRecord(
	value: unknown,
	keys: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const own = Reflect.ownKeys(value);
	if (own.length !== keys.length) return undefined;
	const values: Record<string, unknown> = Object.create(null);
	for (const key of own) {
		if (typeof key !== "string" || !keys.includes(key)) return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true)
			return undefined;
		values[key] = descriptor.value;
	}
	return values;
}

/**
 * Return `undefined` for malformed discovery bodies. Actor and tenant must be header-safe
 * ASCII so they can be replayed as refusal headers. The client transport's `decodeScope`
 * accepts broader strings such as "café". Reject symbol keys, hidden keys and accessors
 * without invoking getters.
 */
export function decodeServerScopeBody(body: unknown): DecodedScopeBody | undefined {
	const none = exactRecord(body, ["status"]);
	if (none !== undefined)
		return none.status === "no_active_organization"
			? Object.freeze({ kind: "no_active_organization" as const })
			: undefined;
	const ready = exactRecord(body, ["status", "scope"]);
	if (ready === undefined || ready.status !== "ready") return undefined;
	const scope = exactRecord(ready.scope, ["actor", "tenant", "policy"]);
	if (scope === undefined) return undefined;
	const { actor, tenant, policy } = scope;
	if (!isScopeActor(actor) || !isScopeTenant(tenant) || !isScopePolicy(policy)) return undefined;
	return Object.freeze({
		kind: "ready" as const,
		scope: Object.freeze({ actor, tenant, policy }),
	});
}

/** The exact ready body for `scope`; an out-of-bounds field throws a `TypeError`. */
export function readyScopeBody(scope: ServerScope): ReadyScopeBody {
	const decoded = decodeServerScopeBody({
		status: "ready",
		scope: { actor: scope.actor, tenant: scope.tenant, policy: scope.policy },
	});
	if (decoded?.kind !== "ready") throw new TypeError("not a valid Rolebook server scope");
	return Object.freeze({ status: "ready" as const, scope: decoded.scope });
}

const NO_ACTIVE_ORGANIZATION: NoActiveOrganizationBody = Object.freeze({
	status: "no_active_organization" as const,
});

/** The exact body without a selected eligible tenant. */
export function noActiveOrganizationBody(): NoActiveOrganizationBody {
	return NO_ACTIVE_ORGANIZATION;
}

/** Whether `body` is exactly a valid discovery body. */
export function isScopeBody(body: unknown): body is ScopeBody {
	return decodeServerScopeBody(body) !== undefined;
}

/**
 * The refusal headers a client sends for one server scope: exactly actor and tenant. Every value
 * is header-safe, so `new Headers(expectedScopeHeaders(scope))` never throws and never changes a
 * value for a scope `decodeServerScopeBody` accepted.
 */
export function expectedScopeHeaders(
	scope: Pick<ServerScope, "actor" | "tenant">,
): Readonly<Record<typeof EXPECTED_ACTOR_HEADER | typeof EXPECTED_TENANT_HEADER, string>> {
	const { actor, tenant } = scope;
	if (!isScopeActor(actor) || !isScopeTenant(tenant))
		throw new TypeError("not a valid Rolebook server scope");
	return Object.freeze({
		[EXPECTED_ACTOR_HEADER]: actor,
		[EXPECTED_TENANT_HEADER]: tenant,
	});
}

/** One optional refusal header as received: `null` (or `undefined`) when absent. */
export type ExpectedHeaderValue = string | null | undefined;

/**
 * Whether one optional refusal header admits `current`. Absent admits. A present value admits
 * only when it is exactly `current`, compared by UTF-16 code units with no trimming, case folding
 * or normalization; so an empty value or any other spelling refuses.
 *
 * A repeated header reaches this check as one value: WHATWG Fetch `Headers.get` combines the
 * values of every header of that name, in order, separated by `", "` (0x2C 0x20). The combined
 * value is compared like any other, so it admits only when it is itself exactly `current`: two
 * copies of `"a"` arrive as `"a, a"` and refuse a current `"a"`. Scope values may contain a comma
 * and a space, so a combined value is not refused merely for being combined.
 */
export function expectedHeaderAdmits(expected: ExpectedHeaderValue, current: string): boolean {
	if (expected === null || expected === undefined) return true;
	if (typeof expected !== "string" || expected.length === 0) return false;
	return expected === current;
}

/**
 * The operation's expected-scope refusal check: `true` when both optional headers admit the
 * session's actor and tenant. A `false` answer is `401 UNAUTHENTICATED` ("Session scope
 * changed") before dispatch. Discovery never applies it.
 */
export function expectedScopeAdmits(
	expected: { readonly actor: ExpectedHeaderValue; readonly tenant: ExpectedHeaderValue },
	current: Pick<ServerScope, "actor" | "tenant">,
): boolean {
	return (
		expectedHeaderAdmits(expected.actor, current.actor) &&
		expectedHeaderAdmits(expected.tenant, current.tenant)
	);
}

/** One validation issue of an error envelope (`@rolebook/http` `WireIssue`). */
export interface WireIssue {
	readonly path: string;
	readonly message: string;
}

/**
 * The error envelope every refusal uses (`@rolebook/server` `errorResponse`), in the three shapes
 * of the `@rolebook/http` `Error` schema: an ordinary error (optionally with issues, never a
 * reason), or one of the two unavailabilities, each always with its own allowlisted reason.
 */
export interface WireErrorEnvelope {
	readonly error: {
		readonly code: string;
		readonly message: string;
		readonly issues?: readonly WireIssue[];
		readonly reason?: string;
	};
}

/** Why a sharing operation answered `HIERARCHY_UNAVAILABLE`. */
export type HierarchyUnavailableReason = (typeof HIERARCHY_UNAVAILABLE_REASONS)[number];
/** Why `sharing.listAccessible` answered `ACCESS_LISTING_UNAVAILABLE`. */
export type AccessListingUnavailableReason = (typeof ACCESS_LISTING_UNAVAILABLE_REASONS)[number];

/** The two unavailability codes, each with the reasons its envelope must carry. */
export interface UnavailableReasons {
	readonly HIERARCHY_UNAVAILABLE: HierarchyUnavailableReason;
	readonly ACCESS_LISTING_UNAVAILABLE: AccessListingUnavailableReason;
}

type RefusalStatus = 400 | 401 | 403 | 415 | 500 | 503;

const refusal = <C extends string>(status: RefusalStatus, code: C, message: string) =>
	Object.freeze({ status, code, message });

/** The exact refusals of the plugin's admission, by situation (`plugin.ts`). */
export const WIRE_REFUSALS = Object.freeze({
	invalidRequest: refusal(400, "INVALID_REQUEST", "An HTTP request is required"),
	/** Discovery without an authenticated session. */
	noSession: refusal(401, "UNAUTHENTICATED", "No authenticated session"),
	/** An operation without a session or without a selected eligible tenant. */
	noTenantContext: refusal(401, "UNAUTHENTICATED", "No authenticated tenant context"),
	/** An operation whose refusal headers do not admit the session. */
	scopeChanged: refusal(401, "UNAUTHENTICATED", "Session scope changed"),
	csrf: refusal(403, "CSRF", "Cross-site request refused"),
	unsupportedMediaType: refusal(
		415,
		"UNSUPPORTED_MEDIA_TYPE",
		"Content-Type must be application/json",
	),
	internal: refusal(500, "INTERNAL", "Internal error"),
	schemaUnavailable: refusal(503, "SHARING_SCHEMA_UNAVAILABLE", "Sharing schema unavailable"),
} as const);

export type WireRefusalName = keyof typeof WIRE_REFUSALS;

/** Admission refusals carry no reason. Each unavailability requires its own reason. */
export type WireRefusal =
	| ((typeof WIRE_REFUSALS)[WireRefusalName] & { readonly reason?: never })
	| {
			[C in keyof UnavailableReasons]: Readonly<{
				status: RefusalStatus;
				code: C;
				message: string;
				reason: UnavailableReasons[C];
			}>;
	  }[keyof UnavailableReasons];

/**
 * The exact envelope body of one refusal: `{error:{code,message}}`, or `{error:{code,message,
 * reason}}` for an unavailability. The body is built and then decoded by `decodeErrorEnvelope`, so
 * every envelope this returns is one that decoder accepts; anything else (an invalid code, a
 * message with a lone surrogate, an unavailability without its allowlisted reason, a reason on any
 * other code) throws a `TypeError`.
 */
export function errorEnvelope(refusal: WireRefusal): WireErrorEnvelope {
	const { code, message, reason } = refusal;
	const error =
		UNAVAILABLE_REASONS.has(code) || reason !== undefined
			? { code, message, reason }
			: { code, message };
	const decoded = decodeErrorEnvelope({ error });
	if (decoded === undefined) throw new TypeError("not a valid Rolebook wire refusal");
	return decoded;
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** An error code as the client transport accepts it. */
export function isErrorCode(value: unknown): value is string {
	return typeof value === "string" && CODE.test(value);
}

/**
 * Why a sharing operation answered `HIERARCHY_UNAVAILABLE`: exactly `@rolebook/http`'s
 * `WIRE_HIERARCHY_UNAVAILABLE_REASONS`, in its order (`tests/tenancy-kit.test.ts` pins the copy).
 */
export const HIERARCHY_UNAVAILABLE_REASONS = Object.freeze([
	"not_enrolled",
	"enrolled",
	"building",
	"quarantined",
	"epoch_mismatch",
	"lifecycle_mismatch",
	"protocol_floor",
	"corrupt",
	"barrier_missing",
	"profile_unbound",
	"profile_mismatch",
	"budget_exhausted",
	"policy_incompatible",
	"unsupported_isolation",
	"serialization_conflict",
	"policy_identity_unresolved",
	"policy_profile_mismatch",
	"identity_unavailable",
	"graph_quarantined",
	"graph_corrupt",
	"principal_cap",
	"registry_unavailable",
	"lineage_invalid",
	"budget",
] as const);

/**
 * Why `sharing.listAccessible` answered `ACCESS_LISTING_UNAVAILABLE`: exactly `@rolebook/http`'s
 * `WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS`, in its order.
 */
export const ACCESS_LISTING_UNAVAILABLE_REASONS = Object.freeze([
	"capability_missing",
	"identity_evidence_missing",
	"policy_evidence_missing",
	"unrepresentable_identity",
	"expiry_crossed",
	"session_expired",
	"snapshot_unavailable",
	"changed",
] as const);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A string with no lone surrogate: exactly `@rolebook/http`'s `isWellFormed` (`unicode.ts`). */
function wellFormed(value: unknown): value is string {
	return typeof value === "string" && !LONE_SURROGATE.test(value);
}

const UNAVAILABLE_REASONS: ReadonlyMap<string, readonly string[]> = new Map<
	string,
	readonly string[]
>([
	["HIERARCHY_UNAVAILABLE", HIERARCHY_UNAVAILABLE_REASONS],
	["ACCESS_LISTING_UNAVAILABLE", ACCESS_LISTING_UNAVAILABLE_REASONS],
]);

/**
 * The elements of a plain dense array, or `undefined`: the prototype must be `Array.prototype`,
 * the own keys exactly the indices and `length`, and every index an enumerable data property,
 * each read from its descriptor.
 */
function exactArray(value: unknown): readonly unknown[] | undefined {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
	const length = value.length;
	if (Reflect.ownKeys(value).length !== length + 1) return undefined;
	const items: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true)
			return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/**
 * Strictly decode an error envelope; anything else is `undefined`. Exactly `{error}`, under the
 * same shape rules as `decodeServerScopeBody`, whose record is one of the `@rolebook/http` `Error`
 * schema's shapes:
 *
 * - `HIERARCHY_UNAVAILABLE` or `ACCESS_LISTING_UNAVAILABLE`: exactly `code`, `message` and a
 *   `reason` from that code's allowlist (`HIERARCHY_UNAVAILABLE_REASONS`,
 *   `ACCESS_LISTING_UNAVAILABLE_REASONS`); a missing or unlisted reason, or any issues, refuses;
 * - any other code: `code`, `message` and optionally `issues`, an array of exactly
 *   `{path, message}` strings; a `reason` refuses.
 *
 * Every string the schema types as a string (`message`, each issue's `path` and `message`) must be
 * well-formed, as `@rolebook/http`'s validator requires of every string: a lone surrogate refuses.
 *
 * The one difference from the schema: a code is any `isErrorCode` string, not only the protocol's
 * `WIRE_ERROR_CODES`, because the plugin answers codes of its own (`SHARING_SCHEMA_UNAVAILABLE`).
 * On every body whose code is a protocol code, this decoder and `matchesSchema("Error", body)`
 * agree (`tests/tenancy-kit.test.ts`).
 */
export function decodeErrorEnvelope(body: unknown): WireErrorEnvelope | undefined {
	const outer = exactRecord(body, ["error"]);
	if (outer === undefined) return undefined;
	const inner = outer.error;
	if (typeof inner !== "object" || inner === null) return undefined;
	const optional = Reflect.ownKeys(inner).filter(
		(key): key is string => key === "issues" || key === "reason",
	);
	const record = exactRecord(inner, ["code", "message", ...optional]);
	if (record === undefined) return undefined;
	const { code, message } = record;
	if (!isErrorCode(code) || !wellFormed(message)) return undefined;
	const reasons = UNAVAILABLE_REASONS.get(code);
	if (reasons !== undefined) {
		const { reason } = record;
		if ("issues" in record || typeof reason !== "string" || !reasons.includes(reason))
			return undefined;
		return Object.freeze({ error: Object.freeze({ code, message, reason }) });
	}
	if ("reason" in record) return undefined;
	if (!("issues" in record)) return Object.freeze({ error: Object.freeze({ code, message }) });
	const entries = exactArray(record.issues);
	if (entries === undefined) return undefined;
	const issues: WireIssue[] = [];
	for (const entry of entries) {
		const issue = exactRecord(entry, ["path", "message"]);
		if (issue === undefined) return undefined;
		if (!wellFormed(issue.path) || !wellFormed(issue.message)) return undefined;
		issues.push(Object.freeze({ path: issue.path, message: issue.message }));
	}
	return Object.freeze({
		error: Object.freeze({ code, message, issues: Object.freeze(issues) }),
	});
}

/**
 * The bound scope policy label (architecture §5, "Refresh"). A view-invalidation cache key only,
 * never a credential: deterministic, bounded and opaque, in its own version domain so it can never
 * equal a label of another version or of an organization kit that does not use this prefix.
 *
 * Format: `rb-bound-scope.v1.` followed by exactly 43 base64url characters, the unpadded encoding
 * of a 32-byte digest. The server bridge computes the digest (SHA-256) over
 * `boundPolicyLabelInput(...)`; this module encodes, frames and validates, and never sees an
 * account or membership incarnation. The input's generation is hashed, never shown.
 */
export const BOUND_POLICY_LABEL_PREFIX = "rb-bound-scope.v1.";
/** The domain-separation tag hashed first in every label input. */
export const BOUND_POLICY_LABEL_DOMAIN = "rolebook/tenancy/bound-scope-policy/v1";
/** The digest length the label encodes. */
export const BOUND_POLICY_LABEL_DIGEST_BYTES = 32;
/** Every bound label has exactly this length (18 + 43 = 61 code units, within 1..512). */
export const BOUND_POLICY_LABEL_LENGTH = BOUND_POLICY_LABEL_PREFIX.length + 43;

const BOUND_LABEL = /^rb-bound-scope\.v1\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** Whether `value` is exactly a well-formed bound policy label of this version. */
export function isBoundPolicyLabel(value: unknown): value is string {
	return typeof value === "string" && BOUND_LABEL.test(value);
}

/** The static inputs of one bound label: the policy identity, deployment and generation. */
export interface BoundPolicyLabelParts {
	/** The kit's static policy identity (its organization-style policy label). */
	readonly policy: string;
	readonly deploymentId: string;
	/** The actor's binding generation: a decimal string of a positive signed int8. */
	readonly generation: string;
}

/**
 * The most UTF-16 code units of a bound kit's `deploymentId`. Every deployment the tenancy capture
 * (`captureTenancyOptions`) admits satisfies `isBoundDeploymentId`, the verifier's own rule (a
 * non-empty, well-formed string) bounded here, so no captured deployment can make
 * `boundPolicyLabelInput` throw. The capture refuses more on PostgreSQL only (a NUL, which the
 * deployment anchor refuses there); the label framing itself carries any well-formed text.
 */
export const MAX_DEPLOYMENT_ID_LENGTH = 128;

const GENERATION = /^[1-9][0-9]{0,18}$/;
const MAX_GENERATION = 9223372036854775807n;

function wellFormedText(value: unknown, max: number): value is string {
	return wellFormed(value) && value.length >= 1 && value.length <= max;
}

/**
 * A bound kit's deployment: 1 to `MAX_DEPLOYMENT_ID_LENGTH` UTF-16 code units with no lone
 * surrogate (so it has a UTF-8 spelling).
 */
export function isBoundDeploymentId(value: unknown): value is string {
	return wellFormedText(value, MAX_DEPLOYMENT_ID_LENGTH);
}

/**
 * The exact bytes the server hashes for one bound label: the domain tag, then each part as a
 * 4-byte big-endian UTF-8 length and its UTF-8 bytes, in the order policy, deployment, generation.
 * Length framing makes the encoding injective. Invalid parts throw a `TypeError`: a policy of
 * 1..512 well-formed code units, a deployment accepted by `isBoundDeploymentId`, and a generation in
 * `[1, 9223372036854775807]` as canonical decimal.
 */
export function boundPolicyLabelInput(parts: BoundPolicyLabelParts): Uint8Array {
	const { policy, deploymentId, generation } = parts;
	if (!wellFormedText(policy, MAX_POLICY_LENGTH))
		throw new TypeError("bound policy label: invalid policy identity");
	if (!isBoundDeploymentId(deploymentId))
		throw new TypeError("bound policy label: invalid deployment");
	if (
		typeof generation !== "string" ||
		!GENERATION.test(generation) ||
		BigInt(generation) > MAX_GENERATION
	)
		throw new TypeError("bound policy label: invalid generation");
	const encoder = new TextEncoder();
	const fields = [BOUND_POLICY_LABEL_DOMAIN, policy, deploymentId, generation].map((text) =>
		encoder.encode(text),
	);
	const total = fields.reduce((sum, field) => sum + 4 + field.length, 0);
	const bytes = new Uint8Array(total);
	const view = new DataView(bytes.buffer);
	let offset = 0;
	for (const field of fields) {
		view.setUint32(offset, field.length);
		bytes.set(field, offset + 4);
		offset += 4 + field.length;
	}
	return bytes;
}

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** The bound label of one 32-byte digest; any other length throws a `TypeError`. */
export function formatBoundPolicyLabel(digest: Uint8Array): string {
	if (!(digest instanceof Uint8Array) || digest.length !== BOUND_POLICY_LABEL_DIGEST_BYTES)
		throw new TypeError("bound policy label: the digest must be 32 bytes");
	let text = "";
	for (let index = 0; index < digest.length; index += 3) {
		const a = digest[index] as number;
		const b = index + 1 < digest.length ? (digest[index + 1] as number) : 0;
		const c = index + 2 < digest.length ? (digest[index + 2] as number) : 0;
		const chunk = (a << 16) | (b << 8) | c;
		const remaining = digest.length - index;
		text += BASE64URL[(chunk >> 18) & 63];
		text += BASE64URL[(chunk >> 12) & 63];
		if (remaining > 1) text += BASE64URL[(chunk >> 6) & 63];
		if (remaining > 2) text += BASE64URL[chunk & 63];
	}
	return `${BOUND_POLICY_LABEL_PREFIX}${text}`;
}
