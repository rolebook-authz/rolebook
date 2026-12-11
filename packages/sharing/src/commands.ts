import type { ResourceRef } from "@rolebook/core";
import { isGovernedExecutionKey } from "./governance-foundation-state.js";
import type {
	InvitationRecipient,
	SharingCommand,
	SharingMutationResult,
	SharingResourceConfigurations,
	TenantContext,
} from "./types.js";
import {
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_INVITATION_EMAIL_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
} from "./types.js";

type Command = SharingCommand<SharingResourceConfigurations>;
type GrantRole = Extract<Command, { readonly kind: "grantRole" }>;
type ChangeRole = Extract<Command, { readonly kind: "changeRole" }>;
type IssueInvitation = Extract<Command, { readonly kind: "issueInvitation" }>;
/**
 * Dates are captured as primitive timestamps, so even their setters cannot alter a command. An
 * absent expiry stays absent; `changeRole` keeps `null`, which clears a membership's expiry.
 */
export type CapturedSharingCommand =
	| Exclude<Command, GrantRole | ChangeRole | IssueInvitation>
	| (Omit<GrantRole, "expiresAt"> & { readonly expiresAt?: number })
	| (Omit<ChangeRole, "expiresAt"> & { readonly expiresAt?: number | null })
	| (Omit<IssueInvitation, "expiresAt" | "membershipExpiresAt"> & {
			readonly expiresAt: number;
			readonly membershipExpiresAt?: number;
	  });
type InvalidMutation = Extract<SharingMutationResult, { readonly ok: false }>;
type CaptureResult =
	| { readonly ok: true; readonly command: CapturedSharingCommand }
	| InvalidMutation;

export function validOpaqueId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_OPAQUE_ID_LENGTH;
}

export function malformedContext(context: TenantContext): boolean {
	return (
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(context.actor.type) ||
		!validOpaqueId(context.actor.id)
	);
}

/**
 * Maximum `JSON.stringify(id).length`, quotes included, for an id `validAuditEventId` admits.
 * The subtracted room is the adapter cursor's instant and the array syntax around the event ID,
 * so an ID that passes the check can always be issued as an adapter cursor. Policy-store cursors
 * use the same cap when they measure the widest admitted audit id.
 */
export const AUDIT_CURSOR_ID_BUDGET = MAX_AUDIT_CURSOR_LENGTH - 64;

/**
 * An audit event ID every adapter admits at write time and decodes on read: a string of
 * 1..`MAX_AUDIT_EVENT_ID_LENGTH` UTF-16 units whose JSON encoding also fits the cursor budget, so a
 * control-character-heavy ID can never produce a position longer than `MAX_AUDIT_CURSOR_LENGTH`.
 */
export function validAuditEventId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_AUDIT_EVENT_ID_LENGTH &&
		JSON.stringify(value).length <= AUDIT_CURSOR_ID_BUDGET
	);
}

export function ownDataRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
	try {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const keys = Reflect.ownKeys(descriptors);
		if (keys.length > 16) return undefined;
		const result: Record<string, unknown> = Object.create(null);
		for (const key of keys) {
			if (typeof key !== "string") return undefined;
			const descriptor = descriptors[key];
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			result[key] = descriptor.value;
		}
		return Object.freeze(result);
	} catch {
		return undefined;
	}
}

export function parseRecipientSubject(value: unknown): ResourceRef | undefined {
	const source = ownDataRecord(value);
	const type = source?.type;
	const id = source?.id;
	if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
	return Object.freeze({ type, id });
}

export function parseInvitationRecipient(value: unknown): InvitationRecipient | undefined {
	try {
		const source = ownDataRecord(value);
		switch (source?.type) {
			case "email": {
				const email = source.email;
				if (
					typeof email !== "string" ||
					email.length === 0 ||
					email.length > MAX_INVITATION_EMAIL_LENGTH
				)
					return undefined;
				return Object.freeze({ type: "email", email });
			}
			case "subject": {
				const subject = parseRecipientSubject(source.subject);
				return subject ? Object.freeze({ type: "subject", subject }) : undefined;
			}
			default:
				return undefined;
		}
	} catch {
		return undefined;
	}
}

function invalid(code: InvalidMutation["code"]): InvalidMutation {
	return Object.freeze({ ok: false, code });
}

/** A malformed membership expiry: anything other than absent, a valid `Date`, or an allowed `null`. */
const MALFORMED_EXPIRY = Symbol("malformed expiry");

/**
 * Capture an optional membership expiry once, as a primitive timestamp. `undefined` stays absent
 * and `null` is kept only where the command allows it; a string, a plain object, an invalid
 * `Date`, or anything else is malformed.
 */
function captureMembershipExpiry(
	value: unknown,
	nullable: boolean,
): number | null | undefined | typeof MALFORMED_EXPIRY {
	if (value === undefined) return undefined;
	if (value === null) return nullable ? null : MALFORMED_EXPIRY;
	let timestamp: number;
	try {
		timestamp = Date.prototype.getTime.call(value);
	} catch {
		return MALFORMED_EXPIRY;
	}
	return Number.isFinite(timestamp) ? timestamp : MALFORMED_EXPIRY;
}

/** Capture every command field before invoking identity, token, clock, or storage callbacks. */
export function captureSharingCommand(value: unknown): CaptureResult {
	try {
		const source = ownDataRecord(value);
		if (!source) return invalid("NOT_FOUND_OR_DENIED");
		const resource = parseRecipientSubject(source.resource);
		const idempotencyKey = source.idempotencyKey;
		// The governed execution spelling is not a direct key. Every other opaque id, including a
		// bare 64-hex digest, stays a valid caller-supplied key.
		if (!resource || !validOpaqueId(idempotencyKey) || isGovernedExecutionKey(idempotencyKey))
			return invalid("NOT_FOUND_OR_DENIED");
		// An absent precondition is an unconditional command. A present one that is not a revision
		// spelling, an own `undefined` included, is malformed, never dropped: dropping it would apply
		// the command unconditionally.
		let expectedSharingRevision: string | undefined;
		if (Object.hasOwn(source, "expectedSharingRevision")) {
			const expected = source.expectedSharingRevision;
			if (!validOpaqueId(expected)) return invalid("NOT_FOUND_OR_DENIED");
			expectedSharingRevision = expected;
		}
		const common = {
			resource,
			idempotencyKey,
			...(expectedSharingRevision === undefined ? {} : { expectedSharingRevision }),
		};
		const kind = source.kind;
		let command: CapturedSharingCommand;
		switch (kind) {
			case "grantRole":
			case "changeRole": {
				const subject = parseRecipientSubject(source.subject);
				if (!subject) return invalid("NOT_TENANT_MEMBER");
				const role = source.role;
				if (!validOpaqueId(role)) return invalid("ROLE_NOT_ALLOWED");
				const expiresAt = captureMembershipExpiry(source.expiresAt, kind === "changeRole");
				if (expiresAt === MALFORMED_EXPIRY) return invalid("MEMBERSHIP_EXPIRY_INVALID");
				// `grantRole` refused `null` above, so only a timestamp reaches its command.
				command =
					kind === "grantRole"
						? {
								...common,
								kind,
								subject,
								role,
								...(typeof expiresAt === "number" ? { expiresAt } : {}),
							}
						: { ...common, kind, subject, role, ...(expiresAt === undefined ? {} : { expiresAt }) };
				break;
			}
			case "leave":
				if (
					Object.keys(source).some(
						(key) =>
							key !== "kind" &&
							key !== "resource" &&
							key !== "idempotencyKey" &&
							key !== "expectedSharingRevision",
					)
				)
					return invalid("NOT_FOUND_OR_DENIED");
				command = { ...common, kind };
				break;
			case "revokeMember": {
				const subject = parseRecipientSubject(source.subject);
				if (!subject) return invalid("NOT_TENANT_MEMBER");
				command = { ...common, kind, subject };
				break;
			}
			case "transferOwnership": {
				const to = parseRecipientSubject(source.to);
				if (!to) return invalid("NOT_TENANT_MEMBER");
				const formerOwnerRole = source.formerOwnerRole;
				if (formerOwnerRole !== undefined && !validOpaqueId(formerOwnerRole))
					return invalid("ROLE_NOT_ALLOWED");
				command = {
					...common,
					kind,
					to,
					...(formerOwnerRole === undefined ? {} : { formerOwnerRole }),
				};
				break;
			}
			case "issueInvitation": {
				const recipient = parseInvitationRecipient(source.recipient);
				if (!recipient) return invalid("INVITATION_RECIPIENT_INVALID");
				const role = source.role;
				if (!validOpaqueId(role)) return invalid("ROLE_NOT_ALLOWED");
				let expiresAt: number;
				try {
					expiresAt = Date.prototype.getTime.call(source.expiresAt);
				} catch {
					return invalid("INVITATION_EXPIRED");
				}
				if (!Number.isFinite(expiresAt)) return invalid("INVITATION_EXPIRED");
				const membershipExpiresAt = captureMembershipExpiry(source.membershipExpiresAt, false);
				if (membershipExpiresAt === MALFORMED_EXPIRY || membershipExpiresAt === null)
					return invalid("MEMBERSHIP_EXPIRY_INVALID");
				command = {
					...common,
					kind,
					recipient,
					role,
					expiresAt,
					...(membershipExpiresAt === undefined ? {} : { membershipExpiresAt }),
				};
				break;
			}
			case "acceptInvitation": {
				const token = source.token;
				if (typeof token !== "string" || token.length === 0 || token.length > 512)
					return invalid("INVITATION_UNAVAILABLE");
				command = { ...common, kind, token };
				break;
			}
			case "revokeInvitation": {
				const invitationId = source.invitationId;
				if (!validOpaqueId(invitationId)) return invalid("INVITATION_UNAVAILABLE");
				command = { ...common, kind, invitationId };
				break;
			}
			default:
				return invalid("NOT_FOUND_OR_DENIED");
		}
		return Object.freeze({ ok: true, command: Object.freeze(command) });
	} catch {
		return invalid("NOT_FOUND_OR_DENIED");
	}
}

/** The subject whose stored direct row the transition judges, for member commands only. */
export function memberSubjectOf(
	command: CapturedSharingCommand,
	actor: ResourceRef,
): ResourceRef | undefined {
	switch (command.kind) {
		case "leave":
			return actor;
		case "grantRole":
		case "changeRole":
		case "revokeMember":
			return command.subject;
		default:
			return undefined;
	}
}

function canonicalRef(reference: ResourceRef): Readonly<{ type: string; id: string }> {
	return { type: reference.type, id: reference.id };
}

/**
 * The idempotency identity of a command. `expectedSharingRevision` is deliberately not part of it:
 * the precondition gates the first application, so a conditional retry still matches the record
 * its own earlier commit stored, and a command fingerprints as it did before preconditions existed.
 */
export function commandFingerprintPayload(
	context: TenantContext,
	command: CapturedSharingCommand,
): string {
	let value: Readonly<Record<string, unknown>>;
	switch (command.kind) {
		case "grantRole":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				subject: canonicalRef(command.subject),
				role: command.role,
				// A permanent grant is fingerprinted exactly as it was before expiries existed, so a
				// retry across the upgrade still matches its stored record and answers ALREADY_APPLIED.
				...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
			};
			break;
		case "changeRole":
			// Three states stay distinct: absent (keep the expiry) is omitted from the JSON, a
			// timestamp sets it, and `null` clears it.
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				subject: canonicalRef(command.subject),
				role: command.role,
				...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
			};
			break;
		case "leave":
			value = { kind: command.kind, resource: canonicalRef(command.resource) };
			break;
		case "revokeMember":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				subject: canonicalRef(command.subject),
			};
			break;
		case "transferOwnership":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				to: canonicalRef(command.to),
				formerOwnerRole: command.formerOwnerRole ?? null,
			};
			break;
		case "issueInvitation":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				recipient:
					command.recipient.type === "subject"
						? { type: "subject", subject: canonicalRef(command.recipient.subject) }
						: command.recipient.type === "email"
							? { type: "email", email: command.recipient.email }
							: null,
				role: command.role,
				expiresAt: command.expiresAt,
				// Omitted for a permanent membership, so the payload matches the pre-expiry spelling.
				...(command.membershipExpiresAt === undefined
					? {}
					: { membershipExpiresAt: command.membershipExpiresAt }),
			};
			break;
		case "acceptInvitation":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				token: command.token,
			};
			break;
		case "revokeInvitation":
			value = {
				kind: command.kind,
				resource: canonicalRef(command.resource),
				invitationId: command.invitationId,
			};
			break;
	}
	return JSON.stringify({
		tenantId: context.tenantId,
		actor: canonicalRef(context.actor),
		command: value,
	});
}
