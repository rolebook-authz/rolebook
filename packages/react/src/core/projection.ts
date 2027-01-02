import type { SharingCommand, SharingResourceConfigurations } from "@rolebook/sharing";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { SharingCommandError } from "./errors.js";
import {
	normalizeScope,
	type SharingResource,
	type SharingScope,
	type SubjectRef,
} from "./scope.js";

type AnyCommand = SharingCommand<SharingResourceConfigurations>;
type WithoutKey<T> = T extends unknown ? Omit<T, "idempotencyKey"> : never;

/**
 * The management commands the kit sends, without an idempotency key: the kit supplies it.
 * `acceptInvitation` carries a bearer token and is a recipient flow; the kit never sends it, so
 * an invitation token is never part of an intent.
 */
export type SharingKitCommand = WithoutKey<
	Exclude<AnyCommand, { readonly kind: "acceptInvitation" }>
>;
export type SharingKitCommandKind = SharingKitCommand["kind"];

/**
 * The captured command, including an optional precondition omitted from the server fingerprint:
 * references reduced to `{ type, id }`, every `Date` captured once as epoch milliseconds,
 * `transferOwnership.formerOwnerRole` spelled `null` when absent, `changeRole.expiresAt` keeping
 * its three states (absent, a timestamp, `null`), and optional expiries omitted when absent.
 *
 * It is deeply frozen and holds only primitives, so nothing the caller does after `projectCommand`
 * returns (a `Date` setter, a property write, a getter) can change it. The command that is sent,
 * on the first attempt and on every explicit retry, is rebuilt from it by `commandFromProjection`.
 */
export type ProjectedCommand = { readonly expectedSharingRevision?: string } & (
	| {
			readonly kind: "grantRole";
			readonly resource: SharingResource;
			readonly subject: SubjectRef;
			readonly role: string;
			readonly expiresAt?: number;
	  }
	| {
			readonly kind: "changeRole";
			readonly resource: SharingResource;
			readonly subject: SubjectRef;
			readonly role: string;
			readonly expiresAt?: number | null;
	  }
	| {
			readonly kind: "revokeMember";
			readonly resource: SharingResource;
			readonly subject: SubjectRef;
	  }
	| {
			readonly kind: "transferOwnership";
			readonly resource: SharingResource;
			readonly to: SubjectRef;
			readonly formerOwnerRole: string | null;
	  }
	| {
			readonly kind: "issueInvitation";
			readonly resource: SharingResource;
			readonly recipient:
				| { readonly type: "subject"; readonly subject: SubjectRef }
				| { readonly type: "email"; readonly email: string };
			readonly role: string;
			readonly expiresAt: number;
			readonly membershipExpiresAt?: number;
	  }
	| {
			readonly kind: "revokeInvitation";
			readonly resource: SharingResource;
			readonly invitationId: string;
	  }
);

/** Server limits mirrored locally: `MAX_OPAQUE_ID_LENGTH` and `MAX_INVITATION_EMAIL_LENGTH`. */
export const MAX_OPAQUE_ID_LENGTH = 128;
export const MAX_INVITATION_EMAIL_LENGTH = 320;

const getTime = Date.prototype.getTime;

/** Own enumerable data properties only. A getter, a proxy-like accessor, or a class is refused. */
function record(value: unknown, what: string): Readonly<Record<string, unknown>> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new SharingCommandError(`${what} must be a plain object`);
	}
	const prototype = Object.getPrototypeOf(value) as unknown;
	if (prototype !== Object.prototype && prototype !== null) {
		throw new SharingCommandError(`${what} must be a plain object`);
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const result: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(descriptors)) {
		if (typeof key !== "string") throw new SharingCommandError(`${what} has a symbol key`);
		const descriptor = descriptors[key] as PropertyDescriptor;
		if (!("value" in descriptor)) throw new SharingCommandError(`${what}.${key} is an accessor`);
		if (descriptor.enumerable) result[key] = descriptor.value;
	}
	// A present precondition must never disappear during capture, even if it is hidden.
	if (
		(what === "command" || what === "projection") &&
		"expectedSharingRevision" in value &&
		!Object.hasOwn(result, "expectedSharingRevision")
	) {
		throw new SharingCommandError(
			`${what}.expectedSharingRevision must be an own enumerable field`,
		);
	}
	return result;
}

function opaque(value: unknown, what: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_OPAQUE_ID_LENGTH) {
		throw new SharingCommandError(
			`${what} must be a string of 1 to ${MAX_OPAQUE_ID_LENGTH} characters`,
		);
	}
	return value;
}

function ref(value: unknown, what: string): SubjectRef {
	const source = record(value, what);
	return Object.freeze({
		type: opaque(source.type, `${what}.type`),
		id: opaque(source.id, `${what}.id`),
	});
}

/** A real, valid `Date`, read once through the intrinsic `getTime`. */
function instant(value: unknown, what: string): number {
	if (!(value instanceof Date)) throw new SharingCommandError(`${what} must be a Date`);
	let time: number;
	try {
		time = getTime.call(value);
	} catch {
		throw new SharingCommandError(`${what} must be a Date`);
	}
	if (!Number.isFinite(time)) throw new SharingCommandError(`${what} must be a valid Date`);
	return time;
}

/**
 * Capture a command once, synchronously, before any asynchronous step. Throws
 * `SharingCommandError` for anything the kit will not send. An `idempotencyKey` on the input is
 * ignored: the kit owns the key.
 */
export function projectCommand(command: unknown): ProjectedCommand {
	const source = record(command, "command");
	const resource = ref(source.resource, "command.resource");
	const kind = source.kind;
	let projected: ProjectedCommand;
	switch (kind) {
		case "grantRole": {
			const expiresAt =
				source.expiresAt === undefined ? undefined : instant(source.expiresAt, "command.expiresAt");
			projected = {
				kind,
				resource,
				subject: ref(source.subject, "command.subject"),
				role: opaque(source.role, "command.role"),
				...(expiresAt === undefined ? {} : { expiresAt }),
			};
			break;
		}
		case "changeRole": {
			const expiresAt =
				source.expiresAt === undefined
					? undefined
					: source.expiresAt === null
						? null
						: instant(source.expiresAt, "command.expiresAt");
			projected = {
				kind,
				resource,
				subject: ref(source.subject, "command.subject"),
				role: opaque(source.role, "command.role"),
				...(expiresAt === undefined ? {} : { expiresAt }),
			};
			break;
		}
		case "revokeMember":
			projected = { kind, resource, subject: ref(source.subject, "command.subject") };
			break;
		case "transferOwnership":
			projected = {
				kind,
				resource,
				to: ref(source.to, "command.to"),
				formerOwnerRole:
					source.formerOwnerRole === undefined
						? null
						: opaque(source.formerOwnerRole, "command.formerOwnerRole"),
			};
			break;
		case "issueInvitation": {
			const recipientSource = record(source.recipient, "command.recipient");
			let recipient: Extract<ProjectedCommand, { kind: "issueInvitation" }>["recipient"];
			if (recipientSource.type === "subject") {
				recipient = Object.freeze({
					type: "subject",
					subject: ref(recipientSource.subject, "command.recipient.subject"),
				});
			} else if (recipientSource.type === "email") {
				const email = recipientSource.email;
				if (
					typeof email !== "string" ||
					email.length === 0 ||
					email.length > MAX_INVITATION_EMAIL_LENGTH
				) {
					throw new SharingCommandError("command.recipient.email must be 1 to 320 characters");
				}
				recipient = Object.freeze({ type: "email", email });
			} else {
				throw new SharingCommandError("command.recipient.type must be subject or email");
			}
			const membershipExpiresAt =
				source.membershipExpiresAt === undefined
					? undefined
					: instant(source.membershipExpiresAt, "command.membershipExpiresAt");
			projected = {
				kind,
				resource,
				recipient,
				role: opaque(source.role, "command.role"),
				expiresAt: instant(source.expiresAt, "command.expiresAt"),
				...(membershipExpiresAt === undefined ? {} : { membershipExpiresAt }),
			};
			break;
		}
		case "revokeInvitation":
			projected = {
				kind,
				resource,
				invitationId: opaque(source.invitationId, "command.invitationId"),
			};
			break;
		default:
			throw new SharingCommandError("command.kind is not a management command the kit sends");
	}
	if (Object.hasOwn(source, "expectedSharingRevision")) {
		const expectedSharingRevision = opaque(
			source.expectedSharingRevision,
			"command.expectedSharingRevision",
		);
		return Object.freeze({ ...projected, expectedSharingRevision });
	}
	return Object.freeze(projected);
}

/** The exact command sent for a projection: fresh `Date` objects every time, the kit's key. */
export function commandFromProjection(
	projected: ProjectedCommand,
	idempotencyKey: string,
): AnyCommand {
	return { ...commandInputFromProjection(projected), idempotencyKey };
}

/** Rebuild a captured command before the runner assigns its key. */
export function commandInputFromProjection(projected: ProjectedCommand): SharingKitCommand {
	const command = commandBody(projected);
	if (!("expectedSharingRevision" in projected)) return command;
	return {
		...command,
		expectedSharingRevision: opaque(
			projected.expectedSharingRevision,
			"command.expectedSharingRevision",
		),
	};
}

function commandBody(projected: ProjectedCommand): SharingKitCommand {
	const resource = { type: projected.resource.type, id: projected.resource.id };
	switch (projected.kind) {
		case "grantRole":
			return {
				kind: "grantRole",
				resource,
				subject: { ...projected.subject },
				role: projected.role,
				...(projected.expiresAt === undefined ? {} : { expiresAt: new Date(projected.expiresAt) }),
			};
		case "changeRole":
			return {
				kind: "changeRole",
				resource,
				subject: { ...projected.subject },
				role: projected.role,
				...(projected.expiresAt === undefined
					? {}
					: { expiresAt: projected.expiresAt === null ? null : new Date(projected.expiresAt) }),
			};
		case "revokeMember":
			return { kind: "revokeMember", resource, subject: { ...projected.subject } };
		case "transferOwnership":
			return {
				kind: "transferOwnership",
				resource,
				to: { ...projected.to },
				...(projected.formerOwnerRole === null
					? {}
					: { formerOwnerRole: projected.formerOwnerRole }),
			};
		case "issueInvitation":
			return {
				kind: "issueInvitation",
				resource,
				recipient:
					projected.recipient.type === "subject"
						? { type: "subject", subject: { ...projected.recipient.subject } }
						: { type: "email", email: projected.recipient.email },
				role: projected.role,
				expiresAt: new Date(projected.expiresAt),
				...(projected.membershipExpiresAt === undefined
					? {}
					: { membershipExpiresAt: new Date(projected.membershipExpiresAt) }),
			};
		case "revokeInvitation":
			return {
				kind: "revokeInvitation",
				resource,
				invitationId: projected.invitationId,
			};
	}
}

/**
 * The opaque identities of one intent. `intentId` binds tenant, actor and the projected command,
 * the same inputs as the server's idempotency fingerprint; `resourceDigest` binds tenant, actor
 * and resource so a resource's unresolved intents can be listed. Neither binds policy or context.
 * Both are SHA-256 hex: no payload, address, or role is recoverable from the stored record without
 * guessing the whole command.
 */
export interface IntentIdentity {
	readonly intentId: string;
	readonly resourceDigest: string;
}

const INTENT_VERSION = "rolebook-react/intent/v1";
const RESOURCE_VERSION = "rolebook-react/intent-resource/v1";

export async function intentIdentity(
	scope: SharingScope,
	projected: ProjectedCommand,
): Promise<IntentIdentity> {
	const s = normalizeScope(scope);
	// A precondition guards the write, but a committed key must replay even after its revision changes.
	let body: unknown = projected;
	if ("expectedSharingRevision" in projected) {
		const { expectedSharingRevision, ...unconditional } = record(projected, "projection");
		opaque(expectedSharingRevision, "projection.expectedSharingRevision");
		body = unconditional;
	}
	const [intentId, resourceDigest] = await Promise.all([
		sha256Hex(canonicalJson([INTENT_VERSION, s.tenant, s.actor, body])),
		resourceDigestFor(s, projected.resource),
	]);
	return Object.freeze({ intentId, resourceDigest });
}

/** Bind a retry to the admitted precondition without storing the revision in the intent record. */
export function revisionDigestFor(intentId: string, revision: string): Promise<string> {
	return sha256Hex(canonicalJson(["rolebook-react/revision/v1", intentId, revision]));
}

export function resourceDigestFor(scope: SharingScope, resource: SharingResource): Promise<string> {
	const s = normalizeScope(scope);
	return sha256Hex(
		canonicalJson([RESOURCE_VERSION, s.tenant, s.actor, resource.type, resource.id]),
	);
}

/** Re-validate a projection that came back from an application store. */
export function parseProjection(value: unknown): ProjectedCommand {
	const source = record(value, "projection");
	switch (source.kind) {
		case "grantRole":
		case "changeRole":
		case "issueInvitation": {
			const copy: Record<string, unknown> = { ...source };
			for (const field of ["expiresAt", "membershipExpiresAt"] as const) {
				const time = source[field];
				if (typeof time === "number") copy[field] = new Date(time);
				else if (time !== undefined && time !== null) {
					throw new SharingCommandError(`projection.${field} must be a timestamp`);
				}
			}
			const projected = projectCommand(copy);
			// A changeRole `null` must survive the round trip; `projectCommand` keeps it.
			return projected;
		}
		case "transferOwnership":
			return projectCommand(
				source.formerOwnerRole === null ? { ...source, formerOwnerRole: undefined } : source,
			);
		default:
			return projectCommand(source);
	}
}
