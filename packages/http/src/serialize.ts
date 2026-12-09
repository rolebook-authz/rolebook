import { type SharingOperation, MAX_DESCRIBED_INHERITED_ROWS } from "./operations.js";
import { isWellFormed } from "./unicode.js";

function refOf(value: { readonly type: string; readonly id: string }): {
	readonly type: string;
	readonly id: string;
} {
	return { type: value.type, id: value.id };
}

function iso(value: Date): string {
	return value.toISOString();
}

function assignOptional(target: Record<string, unknown>, key: string, value: unknown): void {
	if (value !== undefined) target[key] = value;
}

interface RefLike {
	readonly type: string;
	readonly id: string;
}

interface RecipientLike {
	readonly type: string;
	readonly email?: string;
	readonly subject?: RefLike;
}

function recipientOf(
	value: RecipientLike,
): { type: "subject"; subject: RefLike } | { type: "email"; email: string } {
	if (value.type === "subject")
		return { type: "subject", subject: refOf(value.subject as RefLike) };
	return { type: "email", email: value.email as string };
}

function serializeAuthorize(result: unknown): unknown {
	const source = result as { readonly allowed: boolean; readonly code: string };
	return { allowed: source.allowed, code: source.code };
}

function serializePermissions(result: unknown): unknown {
	const source = result as {
		readonly ok: boolean;
		readonly code: string;
		readonly permissions?: {
			readonly resource: RefLike;
			readonly sharingRevision: string;
			readonly allowed: Readonly<Record<string, boolean>>;
			readonly decisions: Readonly<Record<string, { readonly allowed?: boolean }>>;
		};
	};
	if (source.ok !== true) return { ok: false, code: source.code };
	const permissions = source.permissions as NonNullable<typeof source.permissions>;
	const allowed: Record<string, boolean> = {};
	const decisions: Record<string, { readonly allowed: boolean }> = {};
	for (const key of Object.keys(permissions.allowed)) {
		allowed[key] = permissions.allowed[key] as boolean;
		const decision = permissions.decisions[key];
		decisions[key] = { allowed: decision?.allowed === true };
	}
	return {
		ok: true,
		code: source.code,
		permissions: {
			resource: refOf(permissions.resource),
			sharingRevision: permissions.sharingRevision,
			allowed,
			decisions,
		},
	};
}

interface MemberLike {
	readonly subject: RefLike;
	readonly role: string;
	readonly roleUnavailable?: true;
	readonly createdAt: Date;
	readonly createdBy: RefLike;
	readonly expiresAt?: Date;
}

interface InvitationLike {
	readonly id: string;
	readonly recipient: RecipientLike;
	readonly role: string;
	readonly roleUnavailable?: true;
	readonly expiresAt: Date;
	readonly membershipExpiresAt?: Date;
	readonly createdAt: Date;
	readonly createdBy: RefLike;
}

/**
 * Serialize one direct member. Only `sharing.describeAccessDetails` carries the literal
 * `roleUnavailable: true` flag; the two older describe operations omit it even when the
 * library's description provides it, so their frozen payloads stay byte-identical.
 */
function serializeMember(
	member: MemberLike,
	includeRoleUnavailable = false,
): Record<string, unknown> {
	const serialized: Record<string, unknown> = {
		subject: refOf(member.subject),
		role: member.role,
		...(includeRoleUnavailable && member.roleUnavailable === true ? { roleUnavailable: true } : {}),
		createdAt: iso(member.createdAt),
		createdBy: refOf(member.createdBy),
	};
	assignOptional(
		serialized,
		"expiresAt",
		member.expiresAt === undefined ? undefined : iso(member.expiresAt),
	);
	return serialized;
}

function serializeInvitation(
	invitation: InvitationLike,
	includeRoleUnavailable = false,
): Record<string, unknown> {
	const serialized: Record<string, unknown> = {
		id: invitation.id,
		recipient: recipientOf(invitation.recipient),
		role: invitation.role,
		...(includeRoleUnavailable && invitation.roleUnavailable === true
			? { roleUnavailable: true }
			: {}),
		expiresAt: iso(invitation.expiresAt),
	};
	assignOptional(
		serialized,
		"membershipExpiresAt",
		invitation.membershipExpiresAt === undefined ? undefined : iso(invitation.membershipExpiresAt),
	);
	serialized.createdAt = iso(invitation.createdAt);
	serialized.createdBy = refOf(invitation.createdBy);
	return serialized;
}

function serializeDescribe(result: unknown, includeRoleUnavailable = false): unknown {
	const source = result as {
		readonly ok: boolean;
		readonly code: string;
		readonly access?: {
			readonly resource: RefLike;
			readonly sharingRevision: string;
			readonly owner: {
				readonly subject: RefLike;
				readonly createdAt: Date;
				readonly createdBy: RefLike;
			};
			readonly members: readonly MemberLike[];
			readonly invitations?: readonly InvitationLike[];
		};
	};
	if (source.ok !== true) return { ok: false, code: source.code };
	const access = source.access as NonNullable<typeof source.access>;
	const serialized: Record<string, unknown> = {
		resource: refOf(access.resource),
		sharingRevision: access.sharingRevision,
		owner: {
			subject: refOf(access.owner.subject),
			createdAt: iso(access.owner.createdAt),
			createdBy: refOf(access.owner.createdBy),
		},
		members: access.members.map((member) => serializeMember(member, includeRoleUnavailable)),
	};
	if (access.invitations !== undefined) {
		serialized.invitations = access.invitations.map((invitation) =>
			serializeInvitation(invitation, includeRoleUnavailable),
		);
	}
	return { ok: true, code: source.code, access: serialized };
}

interface EventLike {
	readonly id: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly actor: RefLike;
	readonly action: string;
	readonly subject?: RefLike;
	readonly invitationId?: string;
	readonly fromTenantId?: string;
	readonly toTenantId?: string;
	readonly occurredAt: Date;
}

function serializeEvent(event: EventLike): Record<string, unknown> {
	const serialized: Record<string, unknown> = {
		id: event.id,
		tenantId: event.tenantId,
		resourceType: event.resourceType,
		resourceId: event.resourceId,
		actor: refOf(event.actor),
		action: event.action,
	};
	if (event.subject !== undefined) serialized.subject = refOf(event.subject);
	assignOptional(serialized, "invitationId", event.invitationId);
	assignOptional(serialized, "fromTenantId", event.fromTenantId);
	assignOptional(serialized, "toTenantId", event.toTenantId);
	serialized.occurredAt = iso(event.occurredAt);
	return serialized;
}

function serializeList(result: unknown): unknown {
	const source = result as {
		readonly resources: readonly { readonly resource: RefLike }[];
		readonly nextCursor?: string;
		readonly exhausted: boolean;
	};
	const serialized: Record<string, unknown> = {
		resources: source.resources.map((item) => ({ resource: refOf(item.resource) })),
	};
	assignOptional(serialized, "nextCursor", source.nextCursor);
	serialized.exhausted = source.exhausted;
	return serialized;
}

function serializeAudit(result: unknown): unknown {
	const source = result as {
		readonly ok: boolean;
		readonly code: string;
		readonly page?: {
			readonly resource: RefLike;
			readonly events: readonly EventLike[];
			readonly nextCursor?: string;
			readonly exhausted: boolean;
		};
	};
	if (source.ok !== true) return { ok: false, code: source.code };
	const page = source.page as NonNullable<typeof source.page>;
	const serialized: Record<string, unknown> = {
		resource: refOf(page.resource),
		events: page.events.map((event) => serializeEvent(event)),
	};
	assignOptional(serialized, "nextCursor", page.nextCursor);
	serialized.exhausted = page.exhausted;
	return { ok: true, code: source.code, page: serialized };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function serializeExecute(result: unknown, input: Readonly<Record<string, unknown>>): unknown {
	const source = result as {
		readonly ok: boolean;
		readonly code: string;
		readonly sharingRevision?: string;
		readonly invitation?: { readonly id: string; readonly token: string };
	};
	if (source.ok !== true) return { ok: false, code: source.code };
	const serialized: Record<string, unknown> = {
		ok: true,
		code: source.code,
		sharingRevision: source.sharingRevision,
	};
	const command = input.command;
	if (
		source.code === "APPLIED" &&
		isPlainObject(command) &&
		command.kind === "issueInvitation" &&
		source.invitation !== undefined
	) {
		serialized.invitation = {
			id: String(source.invitation.id),
			token: String(source.invitation.token),
		};
	}
	return serialized;
}

/** Deepest nesting copied from an inspection result: the limit `parseStrictJson` reads back. */
const MAX_EXPLAIN_DEPTH = 64;

function notPlainJson(): never {
	throw new TypeError("Inspection result is not plain JSON data");
}

/** The value of an own data property, or a throw for anything else (an accessor, a missing key). */
function ownData(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor === undefined || !("value" in descriptor)) notPlainJson();
	return descriptor.value;
}

/**
 * Copy an inspection result exactly as plain JSON data: strings, finite numbers, booleans, null,
 * dense arrays with no extra keys, and plain objects whose keys are all own enumerable data
 * properties. Anything else throws a `TypeError`, so no getter, `toJSON`, symbol, or prototype is
 * ever invoked or carried. Nothing is dropped or renamed: whether the copy is the documented result
 * is the `ExplainResult` schema's decision.
 */
export function copyWireData(value: unknown, depth = 1): unknown {
	if (typeof value === "string") return isWellFormed(value) ? value : notPlainJson();
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : notPlainJson();
	if (typeof value !== "object" || depth > MAX_EXPLAIN_DEPTH) notPlainJson();
	const prototype = Object.getPrototypeOf(value);
	const keys = Reflect.ownKeys(value);
	if (Array.isArray(value)) {
		const length = ownData(value, "length") as number;
		if (prototype !== Array.prototype || keys.length !== length + 1) notPlainJson();
		const items: unknown[] = [];
		for (let index = 0; index < length; index += 1) {
			items.push(copyWireData(ownData(value, String(index)), depth + 1));
		}
		return items;
	}
	if (prototype !== Object.prototype && prototype !== null) notPlainJson();
	const entries: [string, unknown][] = [];
	for (const key of keys) {
		if (
			typeof key !== "string" ||
			!isWellFormed(key) ||
			!Object.prototype.propertyIsEnumerable.call(value, key)
		)
			notPlainJson();
		entries.push([key, copyWireData(ownData(value, key), depth + 1)]);
	}
	// Object.fromEntries keeps an own "__proto__" key a data property.
	return Object.fromEntries(entries);
}

/**
 * The `{ direct, inherited }` description shared by `sharing.describeInheritedAccess` and
 * `sharing.describeAccessDetails`. Only the details operation's direct rows carry
 * `roleUnavailable`; inherited rows carry it in both. A flat description has no inherited
 * section in the library result and serializes as `inherited: []`.
 */
function serializeDescribeWithInherited(result: unknown, directRoleUnavailable: boolean): unknown {
	const description = serializeDescribe(result, directRoleUnavailable) as {
		ok: boolean;
		code: string;
		access?: Record<string, unknown>;
	};
	if (!description.ok) return description;
	const access = (
		result as {
			access: {
				members: readonly unknown[];
				inherited?: readonly {
					from: RefLike;
					depth: number;
					subject: RefLike;
					role: string;
					roleUnavailable?: true;
					expiresAt?: Date;
				}[];
			};
		}
	).access;
	const inherited = access.inherited ?? [];
	if (inherited.length > MAX_DESCRIBED_INHERITED_ROWS)
		return { ok: false, code: "NOT_FOUND_OR_DENIED" };
	return {
		ok: true,
		code: description.code,
		access: {
			direct: description.access,
			inherited: inherited.map((row) => ({
				from: refOf(row.from),
				depth: row.depth,
				subject: refOf(row.subject),
				role: row.role,
				...(row.roleUnavailable === true ? { roleUnavailable: true } : {}),
				...(row.expiresAt === undefined ? {} : { expiresAt: iso(row.expiresAt) }),
			})),
		},
	};
}

export function serializeResult(
	operation: SharingOperation,
	result: unknown,
	input: Readonly<Record<string, unknown>>,
): unknown {
	if (operation.startsWith("sharing.delegated.")) return copyWireData(result);
	switch (operation) {
		case "sharing.authorize":
			return serializeAuthorize(result);
		case "sharing.permissions":
			return serializePermissions(result);
		case "sharing.describeAccess":
			return serializeDescribe(result);
		case "sharing.describeInheritedAccess":
			return serializeDescribeWithInherited(result, false);
		case "sharing.describeAccessDetails":
			return serializeDescribeWithInherited(result, true);
		case "sharing.listAccessible":
			return serializeList(result);
		case "sharing.auditHistory":
			return serializeAudit(result);
		case "sharing.execute":
		case "sharing.executeIfUnchanged":
			return serializeExecute(result, input);
		case "sharing.explain":
			return copyWireData(result, 1);
	}
}
