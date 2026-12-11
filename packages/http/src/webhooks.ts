/**
 * Access-change webhooks: the request body, its signature, and a verification helper for
 * receivers. The body's `event` is exactly the Sharing HTTP API's `WireAuditEvent`; nothing outside
 * that allow-list is ever serialized.
 *
 * Signature: `rolebook-webhook-signature: v1=<hex>`, where `<hex>` is the lowercase hex
 * HMAC-SHA-256, keyed by the endpoint secret's UTF-8 bytes, of `<id>.<timestamp>.<body>`:
 * the `rolebook-webhook-id` header, the `rolebook-webhook-timestamp` header (Unix seconds), and the
 * raw request body. The header may carry several space-separated `v1=` values while a secret is
 * being rotated; one valid value is enough.
 */
import type { AccessChangeAction } from "@rolebook/sharing";
import type { WireAuditEvent } from "./wire.js";

export const WEBHOOK_ID_HEADER = "rolebook-webhook-id";
export const WEBHOOK_TIMESTAMP_HEADER = "rolebook-webhook-timestamp";
export const WEBHOOK_SIGNATURE_HEADER = "rolebook-webhook-signature";
/** Default and maximum accepted clock difference, in seconds, between sender and receiver. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
export const MAX_WEBHOOK_TOLERANCE_SECONDS = 3600;
/** Secrets shorter than this are refused by both the sender and the verifier. */
export const MIN_WEBHOOK_SECRET_LENGTH = 32;
export const MAX_WEBHOOK_SECRET_LENGTH = 512;
/** Bodies larger than this are refused by the verifier before any parsing. */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

/** One access-change webhook request body. */
export interface WireAccessChangeWebhook {
	/** Stable delivery ID, equal to the `rolebook-webhook-id` header; use it to drop duplicates. */
	readonly id: string;
	readonly type: AccessChangeAction;
	/** The sending environment, as configured. */
	readonly environmentId: string;
	readonly event: WireAuditEvent;
}

const DELIVERY_ID = /^evt_[0-9a-f]{32}$/;
const TIMESTAMP = /^[0-9]{1,12}$/;
const SIGNATURE = /^v1=([0-9a-f]{64})$/;
const ENVIRONMENT_ID = /^[\x21-\x7e]{1,128}$/;

function validSecret(secret: unknown): secret is string {
	return (
		typeof secret === "string" &&
		secret.length >= MIN_WEBHOOK_SECRET_LENGTH &&
		secret.length <= MAX_WEBHOOK_SECRET_LENGTH
	);
}

/** The audit actions delivered as access changes (`ACCESS_CHANGE_ACTIONS` in `@rolebook/sharing`). */
export const ACCESS_CHANGE_WEBHOOK_TYPES: readonly AccessChangeAction[] = Object.freeze([
	"member.granted",
	"member.role_changed",
	"member.revoked",
	"member.left",
	"ownership.transferred",
	"invitation.issued",
	"invitation.consumed",
]);
const TYPES: ReadonlySet<string> = new Set(ACCESS_CHANGE_WEBHOOK_TYPES);
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Captured = WireAuditEvent & { readonly action: AccessChangeAction };

function plain(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null
		? (value as Readonly<Record<string, unknown>>)
		: undefined;
}

function id(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function ref(value: unknown): { readonly type: string; readonly id: string } | undefined {
	const source = plain(value);
	return source && id(source.type, 128) && id(source.id, 128)
		? { type: source.type, id: source.id }
		: undefined;
}

/**
 * Validate an access change and copy exactly the `WireAuditEvent` fields, in a fixed order;
 * `undefined` when anything required is missing or malformed. Unknown fields are dropped.
 */
function captureEvent(value: unknown): Captured | undefined {
	const source = plain(value);
	if (!source) return undefined;
	const optional = (field: unknown) =>
		field === undefined || field === null ? undefined : id(field, 128) ? field : null;
	const subject =
		source.subject === undefined || source.subject === null ? undefined : ref(source.subject);
	const actor = ref(source.actor);
	const invitationId = optional(source.invitationId);
	const fromTenantId = optional(source.fromTenantId);
	const toTenantId = optional(source.toTenantId);
	const action = source.action;
	const occurredAt = source.occurredAt;
	if (
		!id(source.id, 256) ||
		!id(source.tenantId, 128) ||
		!id(source.resourceType, 128) ||
		!id(source.resourceId, 256) ||
		typeof action !== "string" ||
		!TYPES.has(action) ||
		!actor ||
		(action === "member.left" && (subject?.type !== actor.type || subject.id !== actor.id)) ||
		(source.subject !== undefined && source.subject !== null && !subject) ||
		invitationId === null ||
		fromTenantId === null ||
		toTenantId === null ||
		typeof occurredAt !== "string" ||
		!ISO_INSTANT.test(occurredAt) ||
		!Number.isFinite(Date.parse(occurredAt))
	)
		return undefined;
	return {
		id: source.id,
		tenantId: source.tenantId,
		resourceType: source.resourceType,
		resourceId: source.resourceId,
		actor,
		action: action as AccessChangeAction,
		...(subject === undefined ? {} : { subject }),
		...(invitationId === undefined ? {} : { invitationId }),
		...(fromTenantId === undefined ? {} : { fromTenantId }),
		...(toTenantId === undefined ? {} : { toTenantId }),
		occurredAt,
	};
}

/** The allow-listed wire event, fields in a fixed order. */
function wireEvent(event: Captured): WireAuditEvent {
	return {
		id: event.id,
		tenantId: event.tenantId,
		resourceType: event.resourceType,
		resourceId: event.resourceId,
		actor: { type: event.actor.type, id: event.actor.id },
		action: event.action,
		...(event.subject === undefined
			? {}
			: { subject: { type: event.subject.type, id: event.subject.id } }),
		...(event.invitationId === undefined ? {} : { invitationId: event.invitationId }),
		...(event.fromTenantId === undefined ? {} : { fromTenantId: event.fromTenantId }),
		...(event.toTenantId === undefined ? {} : { toTenantId: event.toTenantId }),
		occurredAt: event.occurredAt,
	};
}

/**
 * The exact request body for one access change. Only allow-listed fields are copied; anything else
 * on `event` (an idempotency key, token material, lineage, an unknown field) is dropped. Throws a
 * `TypeError` when the event, ID or environment does not validate. The same input always yields the
 * same string, so every retry sends identical bytes.
 */
export function serializeAccessChangeWebhook(input: {
	readonly id: string;
	readonly environmentId: string;
	readonly event: unknown;
}): string {
	const event = captureEvent(input.event);
	if (!event) throw new TypeError("Access-change event does not validate");
	if (typeof input.id !== "string" || !DELIVERY_ID.test(input.id))
		throw new TypeError("Invalid webhook delivery ID");
	if (typeof input.environmentId !== "string" || !ENVIRONMENT_ID.test(input.environmentId))
		throw new TypeError("Invalid webhook environment ID");
	const body: WireAccessChangeWebhook = {
		id: input.id,
		type: event.action,
		environmentId: input.environmentId,
		event: wireEvent(event),
	};
	return JSON.stringify(body);
}

const encoder = new TextEncoder();

async function hmac(secret: string, message: string): Promise<Uint8Array> {
	const key = await globalThis.crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function hex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

function fromHex(value: string): Uint8Array {
	const bytes = new Uint8Array(value.length / 2);
	for (let index = 0; index < bytes.length; index += 1)
		bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
	return bytes;
}

/** Constant-time comparison of two equal-length byte arrays; different lengths are unequal. */
export function timingSafeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;
	for (let index = 0; index < left.length; index += 1)
		difference |= (left[index] as number) ^ (right[index] as number);
	return difference === 0;
}

/** The `rolebook-webhook-signature` value for one request. Throws on a short or long secret. */
export async function signAccessChangeWebhook(input: {
	readonly secret: string;
	readonly id: string;
	readonly timestamp: number;
	readonly body: string;
}): Promise<string> {
	if (!validSecret(input.secret))
		throw new TypeError(
			`Webhook secret must be ${MIN_WEBHOOK_SECRET_LENGTH}–${MAX_WEBHOOK_SECRET_LENGTH} characters`,
		);
	if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0)
		throw new TypeError("Webhook timestamp must be non-negative Unix seconds");
	const mac = await hmac(input.secret, `${input.id}.${input.timestamp}.${input.body}`);
	return `v1=${hex(mac)}`;
}

export type AccessChangeWebhookVerification =
	| {
			readonly ok: true;
			readonly id: string;
			readonly timestamp: number;
			readonly webhook: WireAccessChangeWebhook;
	  }
	| {
			readonly ok: false;
			readonly reason:
				| "missing-header"
				| "malformed-header"
				| "stale-timestamp"
				| "invalid-signature"
				| "malformed-body";
	  };

/** A `Headers` object or a plain record of header values (names compared case-insensitively). */
export type WebhookHeaderSource =
	| { get(name: string): string | null }
	| Readonly<Record<string, string | readonly string[] | undefined>>;

function header(headers: WebhookHeaderSource, name: string): string | undefined {
	if (typeof (headers as { get?: unknown }).get === "function") {
		const value = (headers as { get(name: string): string | null }).get(name);
		return value ?? undefined;
	}
	const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
	for (const key of Object.keys(record)) {
		if (key.toLowerCase() !== name) continue;
		const value = record[key];
		return typeof value === "string" ? value : undefined;
	}
	return undefined;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Check one received webhook: the signature against every given secret, in constant time, and the
 * timestamp against `toleranceSeconds` (default 300, at most 3600) either side of `now`. Pass the
 * raw body exactly as received, before any JSON parsing: preferably its bytes, which are copied
 * once, size-checked and decoded as strict UTF-8, or the decoded string. The body is read exactly
 * once, so the event returned is always the one whose signature was checked. A verified body still
 * has to be deduplicated by `id`: delivery is at least once.
 */
export async function verifyAccessChangeWebhook(input: {
	readonly secret: string | readonly string[];
	readonly headers: WebhookHeaderSource;
	readonly body: string | Uint8Array;
	readonly toleranceSeconds?: number;
	/** Current time in milliseconds; defaults to `Date.now()`. */
	readonly now?: () => number;
}): Promise<AccessChangeWebhookVerification> {
	const secrets = typeof input.secret === "string" ? [input.secret] : [...input.secret];
	if (secrets.length === 0 || secrets.length > 8 || !secrets.every(validSecret))
		throw new TypeError(
			`Webhook secrets must be 1–8 strings of ${MIN_WEBHOOK_SECRET_LENGTH}–${MAX_WEBHOOK_SECRET_LENGTH} characters`,
		);
	const tolerance = input.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
	if (!Number.isInteger(tolerance) || tolerance < 1 || tolerance > MAX_WEBHOOK_TOLERANCE_SECONDS)
		throw new RangeError(`toleranceSeconds must be 1–${MAX_WEBHOOK_TOLERANCE_SECONDS}`);
	// One read of the body: every later step uses this snapshot, never `input.body` again.
	const raw: unknown = input.body;
	let body: string;
	if (typeof raw === "string") {
		body = raw;
	} else if (raw instanceof Uint8Array) {
		if (raw.byteLength > MAX_WEBHOOK_BODY_BYTES) return { ok: false, reason: "malformed-body" };
		try {
			// Uint8Array.prototype.slice copies, even for a Node Buffer, whose own slice is a view.
			body = strictUtf8.decode(Uint8Array.prototype.slice.call(raw));
		} catch {
			return { ok: false, reason: "malformed-body" };
		}
	} else throw new TypeError("Pass the raw request body as bytes or a string");

	const id = header(input.headers, WEBHOOK_ID_HEADER);
	const timestampText = header(input.headers, WEBHOOK_TIMESTAMP_HEADER);
	const signatureText = header(input.headers, WEBHOOK_SIGNATURE_HEADER);
	if (id === undefined || timestampText === undefined || signatureText === undefined)
		return { ok: false, reason: "missing-header" };
	if (!DELIVERY_ID.test(id) || !TIMESTAMP.test(timestampText))
		return { ok: false, reason: "malformed-header" };
	const candidates = signatureText.trim().split(/\s+/);
	const signatures: Uint8Array[] = [];
	for (const candidate of candidates.slice(0, 8)) {
		const match = SIGNATURE.exec(candidate);
		if (match?.[1]) signatures.push(fromHex(match[1]));
	}
	if (signatures.length === 0) return { ok: false, reason: "malformed-header" };
	const timestamp = Number(timestampText);
	const nowMs = (input.now ?? Date.now)();
	// A clock that is not a finite number would make every timestamp look fresh.
	if (typeof nowMs !== "number" || !Number.isFinite(nowMs))
		throw new TypeError("now() must return a finite number of milliseconds");
	const nowSeconds = Math.floor(nowMs / 1000);
	if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: "stale-timestamp" };
	if (encoder.encode(body).length > MAX_WEBHOOK_BODY_BYTES)
		return { ok: false, reason: "malformed-body" };

	const message = `${id}.${timestampText}.${body}`;
	let valid = false;
	for (const secret of secrets) {
		const expected = await hmac(secret, message);
		// Every candidate is compared; the loop never exits early on a match.
		for (const signature of signatures) valid = timingSafeEqualBytes(expected, signature) || valid;
	}
	if (!valid) return { ok: false, reason: "invalid-signature" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return { ok: false, reason: "malformed-body" };
	}
	const record = parsed as Partial<WireAccessChangeWebhook> | null;
	const event = captureEvent(record?.event);
	if (
		!record ||
		typeof record !== "object" ||
		record.id !== id ||
		typeof record.environmentId !== "string" ||
		!ENVIRONMENT_ID.test(record.environmentId) ||
		!event ||
		record.type !== event.action
	)
		return { ok: false, reason: "malformed-body" };
	return {
		ok: true,
		id,
		timestamp,
		webhook: {
			id,
			type: event.action,
			environmentId: record.environmentId,
			event: wireEvent(event),
		},
	};
}
