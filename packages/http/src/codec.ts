import type { SharingOperation } from "./operations.js";
import { parseRfc3339 } from "./rfc3339.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

/** Deep copy for JSON: Date → toISOString() (an invalid Date → "Invalid Date"); arrays and plain objects recurse; anything else as is. */
export function toWireJson(value: unknown): unknown {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
	}
	if (Array.isArray(value)) return value.map((item) => toWireJson(item));
	if (isPlainObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toWireJson(item)]));
	}
	return value;
}

/**
 * JSON text of the request body: execute → { command: toWireJson(input) }; executeIfUnchanged takes
 * the command with its `expectedSharingRevision` and sends that precondition beside the command,
 * { command, expectedSharingRevision }; others → toWireJson(input).
 */
export function encodeRequestBody(operation: SharingOperation, input: unknown): string {
	if (operation === "sharing.execute") return JSON.stringify({ command: toWireJson(input) });
	if (operation === "sharing.executeIfUnchanged") {
		// No precondition to lift is sent without one, which the server refuses: never unconditional.
		if (!isPlainObject(input)) return JSON.stringify({ command: toWireJson(input) });
		const { expectedSharingRevision, ...command } = input;
		return JSON.stringify({ command: toWireJson(command), expectedSharingRevision });
	}
	return JSON.stringify(toWireJson(input));
}

function reviveDate(value: unknown): Date {
	const parsed = typeof value === "string" ? parseRfc3339(value) : undefined;
	if (parsed === undefined) throw new TypeError("Invalid date in sharing response");
	return parsed;
}

function copyRef(value: unknown): { type: unknown; id: unknown } {
	const ref = value as { type: unknown; id: unknown };
	return { type: ref.type, id: ref.id };
}

function withOptionalDate(
	source: Record<string, unknown>,
	key: string,
	target: Record<string, unknown>,
): void {
	if (!Object.hasOwn(source, key)) return;
	target[key] = reviveDate(source[key]);
}

function reviveDescribe(json: Record<string, unknown>, includeRoleUnavailable = false): unknown {
	if (json.ok !== true) return json;
	const access = json.access as Record<string, unknown>;
	const owner = access.owner as Record<string, unknown>;
	const members = (access.members as readonly Record<string, unknown>[]).map((member) => {
		const revived: Record<string, unknown> = {
			subject: copyRef(member.subject),
			role: member.role,
			createdAt: reviveDate(member.createdAt),
			createdBy: copyRef(member.createdBy),
		};
		// Only the details operation's direct rows carry the flag; older payloads never gain it.
		if (includeRoleUnavailable && member.roleUnavailable === true) revived.roleUnavailable = true;
		withOptionalDate(member, "expiresAt", revived);
		return revived;
	});
	const revivedAccess: Record<string, unknown> = {
		resource: copyRef(access.resource),
		sharingRevision: access.sharingRevision,
		owner: {
			subject: copyRef(owner.subject),
			createdAt: reviveDate(owner.createdAt),
			createdBy: copyRef(owner.createdBy),
		},
		members,
	};
	if (Object.hasOwn(access, "invitations")) {
		revivedAccess.invitations = (access.invitations as readonly Record<string, unknown>[]).map(
			(invitation) => {
				const revived: Record<string, unknown> = {
					id: invitation.id,
					recipient: reviveRecipient(invitation.recipient),
					role: invitation.role,
					expiresAt: reviveDate(invitation.expiresAt),
					createdAt: reviveDate(invitation.createdAt),
					createdBy: copyRef(invitation.createdBy),
				};
				if (includeRoleUnavailable && invitation.roleUnavailable === true)
					revived.roleUnavailable = true;
				withOptionalDate(invitation, "membershipExpiresAt", revived);
				return revived;
			},
		);
	}
	return { ok: true, code: json.code, access: revivedAccess };
}

function reviveRecipient(value: unknown): unknown {
	const recipient = value as { type?: unknown; subject?: unknown; email?: unknown };
	if (recipient.type === "subject") return { type: "subject", subject: copyRef(recipient.subject) };
	return { type: recipient.type, email: recipient.email };
}

function reviveAudit(json: Record<string, unknown>): unknown {
	if (json.ok !== true) return json;
	const page = json.page as Record<string, unknown>;
	const revivedPage: Record<string, unknown> = {
		resource: copyRef(page.resource),
		events: (page.events as readonly Record<string, unknown>[]).map((event) => {
			const revived: Record<string, unknown> = {
				id: event.id,
				tenantId: event.tenantId,
				resourceType: event.resourceType,
				resourceId: event.resourceId,
				actor: copyRef(event.actor),
				action: event.action,
			};
			if (Object.hasOwn(event, "subject")) revived.subject = copyRef(event.subject);
			if (Object.hasOwn(event, "invitationId")) revived.invitationId = event.invitationId;
			if (Object.hasOwn(event, "fromTenantId")) revived.fromTenantId = event.fromTenantId;
			if (Object.hasOwn(event, "toTenantId")) revived.toTenantId = event.toTenantId;
			revived.occurredAt = reviveDate(event.occurredAt);
			return revived;
		}),
	};
	if (Object.hasOwn(page, "nextCursor")) revivedPage.nextCursor = page.nextCursor;
	revivedPage.exhausted = page.exhausted;
	return { ok: true, code: json.code, page: revivedPage };
}

/** Revive response dates, returning a new value. Throws TypeError("Invalid date in sharing response") on a date that does not parse. */
export function reviveResult(operation: SharingOperation, json: unknown): unknown {
	if (operation === "sharing.delegated.listGrants" && isPlainObject(json) && json.ok === true) {
		return {
			ok: true,
			...(Object.hasOwn(json, "nextCursor") ? { nextCursor: json.nextCursor } : {}),
			grants: (json.grants as Record<string, unknown>[]).map((row) => ({
				id: row.id,
				revision: row.revision,
				expiresAt: row.expiresAt,
				status: row.status,
				representedSubject: copyRef(row.representedSubject),
				issuer: copyRef(row.issuer),
				delegate: copyRef(row.delegate),
			})),
		};
	}
	if (operation === "sharing.describeAccess" && isPlainObject(json)) return reviveDescribe(json);
	if (
		(operation === "sharing.describeInheritedAccess" ||
			operation === "sharing.describeAccessDetails") &&
		isPlainObject(json) &&
		json.ok === true
	) {
		const access = json.access as Record<string, unknown>;
		const { access: direct } = reviveDescribe(
			{ ...json, access: access.direct },
			operation === "sharing.describeAccessDetails",
		) as {
			access: unknown;
		};
		const inherited = (access.inherited as Record<string, unknown>[]).map((row) => {
			const member: Record<string, unknown> = {
				from: copyRef(row.from),
				depth: row.depth,
				subject: copyRef(row.subject),
				role: row.role,
			};
			if (row.roleUnavailable === true) member.roleUnavailable = true;
			withOptionalDate(row, "expiresAt", member);
			return member;
		});
		return { ok: true, code: json.code, access: { direct, inherited } };
	}
	if (operation === "sharing.auditHistory" && isPlainObject(json)) return reviveAudit(json);
	return json;
}
