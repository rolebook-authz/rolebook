/**
 * `listSubjectAccess`: what one subject can do on resources of one type, read by an administrator.
 *
 * - The inspecting actor's own tenant eligibility is read first, on a strict page of its own: an
 *   ineligible actor gets an empty, exhausted page and learns nothing about the subject.
 * - The subject's entries come from its own strict `listAccess()` pages (same order, bounds and
 *   policy evidence), which also say whether the subject is a current tenant member.
 * - Each entry is shown only when the actor holds `management.inspect` on it, decided by
 *   `describeAccess()` for the actor. That description must be of the same sharing revision (and,
 *   on a versioned instance, policy version) the entry was decided at, so `allowed`, `reasons` and
 *   the inspection decision describe one state; a mismatch is `AccessListingUnavailableError`
 *   (`changed`), never a mixed entry.
 * - Authorization runs before the limit: hidden entries are skipped and scanning continues, up to
 *   `MAX_SUBJECT_ACCESS_SCAN` examined entries, before a page that is not exhausted is returned. A
 *   caller paging with a small limit cannot count resources it may not inspect.
 */
import type { ResourceRef } from "@rolebook/core";
import { parseRecipientSubject, validOpaqueId } from "./commands.js";
import type { CursorSealers } from "./cursors.js";
import { AccessibleListingError, AccessListingUnavailableError } from "./errors.js";
import { sameRef } from "./refs.js";
import type { AccessDescriptionResult, AccessPage, ResourceKey, TenantContext } from "./types.js";

/** Why the subject holds access on one resource. */
export type SubjectAccessReason =
	| { readonly kind: "owner" }
	| { readonly kind: "member"; readonly role: string; readonly expiresAt?: Date }
	| { readonly kind: "other" };

export interface SubjectAccessItem {
	readonly resource: ResourceKey;
	readonly sharingRevision: string;
	/** One entry per configured action label of the resource type. */
	readonly allowed: Readonly<Record<string, boolean>>;
	readonly reasons: readonly SubjectAccessReason[];
}

export interface SubjectAccessPage {
	readonly subject: ResourceRef;
	/**
	 * Whether the subject is a current member of the tenant, from the subject's own page snapshot.
	 * Absent when the inspecting actor is not itself eligible.
	 */
	readonly subjectEligible?: boolean;
	readonly items: readonly SubjectAccessItem[];
	/** Sealed; present until `exhausted`. Valid only for the same tenant, actor, subject and type. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

export interface SubjectAccessQuery {
	readonly subject: ResourceRef;
	readonly type: string;
	readonly limit: number;
	readonly cursor?: string;
}

/** The reads one listing runs through: the instance's strict page and its own description. */
export interface SubjectAccessReads {
	list(
		context: TenantContext,
		input: { readonly type: string; readonly limit: number; readonly cursor?: string },
	): Promise<{ readonly eligible: boolean; readonly page: AccessPage }>;
	describe(
		context: TenantContext,
		input: { readonly resource: ResourceKey },
	): Promise<AccessDescriptionResult>;
}

/**
 * Subject entries examined per call before a page that is not exhausted may be returned. A subject
 * page that examined nothing (its own scan bound) still counts one, so the call always ends.
 */
export const MAX_SUBJECT_ACCESS_SCAN = 200;

const MAX_LIMIT = 100;

/** List what `input.subject` may do on resources of `input.type`, as seen by `context.actor`. */
export async function listSubjectAccess(
	reads: SubjectAccessReads,
	cursors: CursorSealers,
	context: TenantContext,
	input: SubjectAccessQuery,
): Promise<SubjectAccessPage> {
	const subject = parseRecipientSubject(input?.subject);
	const type = input?.type;
	if (!subject || !validOpaqueId(type))
		throw new AccessibleListingError("UNKNOWN_RESOURCE_TYPE", "subject and type are required");
	const limit = input.limit;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
		throw new AccessibleListingError("INVALID_LIMIT", `limit must be between 1 and ${MAX_LIMIT}`);
	const actor = { type: context.actor.type, id: context.actor.id };
	const scope = { tenantId: context.tenantId, actor, subject, type };
	const innerScope = { tenantId: context.tenantId, subject, type };
	let inner =
		input.cursor === undefined
			? undefined
			: cursors.access.seal(cursors.subjectAccess.unseal(input.cursor, scope), innerScope);
	// The actor first: an ineligible inspector reads nothing of the subject.
	const self = await reads.list(context, { type, limit: 1 });
	if (!self.eligible) return Object.freeze({ subject, items: Object.freeze([]), exhausted: true });
	const subjectContext = { ...context, actor: subject };
	const items: SubjectAccessItem[] = [];
	let subjectEligible: boolean | undefined;
	let examined = 0;
	let exhausted = false;
	while (items.length < limit && examined < MAX_SUBJECT_ACCESS_SCAN) {
		const read = await reads.list(subjectContext, {
			type,
			limit: Math.min(limit - items.length, MAX_SUBJECT_ACCESS_SCAN - examined),
			...(inner === undefined ? {} : { cursor: inner }),
		});
		subjectEligible ??= read.eligible;
		examined += Math.max(1, read.page.resources.length);
		for (const entry of read.page.resources) {
			const item = await inspected(reads, context, subject, entry);
			if (item) items.push(item);
		}
		inner = read.page.nextCursor;
		if (read.page.exhausted || inner === undefined) {
			exhausted = true;
			break;
		}
	}
	const position =
		exhausted || inner === undefined ? undefined : cursors.access.unseal(inner, innerScope);
	return Object.freeze({
		subject,
		subjectEligible: subjectEligible === true,
		items: Object.freeze(items),
		...(position === undefined ? {} : { nextCursor: cursors.subjectAccess.seal(position, scope) }),
		exhausted: position === undefined,
	});
}

/** One subject entry as the actor may see it, or `undefined` when the actor may not inspect it. */
async function inspected(
	reads: SubjectAccessReads,
	context: TenantContext,
	subject: ResourceRef,
	entry: AccessPage["resources"][number],
): Promise<SubjectAccessItem | undefined> {
	const described = await reads.describe(context, { resource: entry.resource });
	if (!described.ok) return undefined;
	if (
		described.access.sharingRevision !== entry.sharingRevision ||
		described.access.policyVersion !== entry.policyVersion
	)
		throw new AccessListingUnavailableError("changed");
	const reasons: SubjectAccessReason[] = [];
	if (sameRef(described.access.owner.subject, subject)) reasons.push({ kind: "owner" });
	for (const member of described.access.members)
		if (sameRef(member.subject, subject))
			reasons.push({
				kind: "member",
				role: member.role,
				...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt }),
			});
	if (reasons.length === 0) reasons.push({ kind: "other" });
	return Object.freeze({
		resource: entry.resource,
		sharingRevision: entry.sharingRevision,
		allowed: entry.allowed,
		reasons: Object.freeze(reasons),
	});
}
