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
 * - Membership-bound runtimes (`reads.preflight` present): the outer cursor's structure is checked
 *   first, the inspector's eligibility is established before the subject is resolved, and a
 *   continuation is authenticated under both verified generations (an identity-only preflight of
 *   the subject) before anything of the subject is scanned. The inner `listAccess()` cursor is
 *   sealed for the subject under the subject's own generation, never the inspector's; every target
 *   page must carry that same scope, and only the raw position is resealed under the full outer
 *   scope. An ineligible inspector still learns nothing.
 */
import type { ResourceRef } from "@rolebook/core";
import { parseRecipientSubject, validOpaqueId } from "./commands.js";
import type { CursorSealers } from "./cursors.js";
import { AccessibleListingError, AccessListingUnavailableError } from "./errors.js";
import type { AccessEvidence } from "./listing.js";
import { cursorBinding, type MembershipScope, sameScope, scopeFor } from "./membership-bridge.js";
import { sameRef } from "./refs.js";
import type {
	AccessDescriptionResult,
	AccessPage,
	ResourceKey,
	SharingResourceConfigurations,
	TenantContext,
} from "./types.js";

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
	): Promise<AccessEvidence>;
	describe(
		context: TenantContext,
		input: { readonly resource: ResourceKey },
	): Promise<AccessDescriptionResult | { readonly ok: false; readonly code: "NOT_TENANT_MEMBER" }>;
	/** Membership-bound runtimes only: the identity-only strict page of one subject. */
	preflight?(
		context: TenantContext,
		type: string,
	): Promise<{ readonly eligible: boolean; readonly scope?: MembershipScope }>;
}

/**
 * Subject entries examined per call before a page that is not exhausted may be returned. A subject
 * page that examined nothing (its own scan bound) still counts one, so the call always ends.
 */
export const MAX_SUBJECT_ACCESS_SCAN = 200;

const MAX_LIMIT = 100;

interface SubjectAccessRequest {
	readonly subject: ResourceRef;
	readonly type: string;
	readonly limit: number;
	readonly cursor: string | undefined;
	readonly scope: Parameters<CursorSealers["subjectAccess"]["seal"]>[1];
	readonly innerScope: Parameters<CursorSealers["access"]["seal"]>[1];
}

/** The request-shape checks, in order: subject and type, then limit. */
function captureSubjectAccess(
	context: TenantContext,
	input: SubjectAccessQuery,
): SubjectAccessRequest {
	const subject = parseRecipientSubject(input?.subject);
	const type = input?.type;
	if (!subject || !validOpaqueId(type))
		throw new AccessibleListingError("UNKNOWN_RESOURCE_TYPE", "subject and type are required");
	const limit = input.limit;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
		throw new AccessibleListingError("INVALID_LIMIT", `limit must be between 1 and ${MAX_LIMIT}`);
	const actor = Object.freeze({ type: context.actor.type, id: context.actor.id });
	return Object.freeze({
		subject,
		type,
		limit,
		cursor: input.cursor,
		scope: Object.freeze({ tenantId: context.tenantId, actor, subject, type }),
		innerScope: Object.freeze({ tenantId: context.tenantId, subject, type }),
	});
}

/**
 * Membership-bound entry (`reads.preflight` present): the request shape and the outer cursor's
 * structure are checked now, synchronously, before the invocation starts; the returned call reads
 * the captured request only.
 */
export function prepareSubjectAccess(
	reads: SubjectAccessReads & { readonly preflight: NonNullable<SubjectAccessReads["preflight"]> },
	cursors: CursorSealers,
	context: TenantContext,
	input: SubjectAccessQuery,
	resources: SharingResourceConfigurations,
): () => Promise<SubjectAccessPage> {
	const request = captureSubjectAccess(context, input);
	if (!Object.hasOwn(resources, request.type))
		throw new AccessibleListingError(
			"UNKNOWN_RESOURCE_TYPE",
			"type must be a resource type configured for sharing",
		);
	if (request.cursor !== undefined) cursors.subjectAccess.precheck(request.cursor);
	return () => listBoundSubjectAccess(reads, reads.preflight, cursors, context, request);
}

/** List what `input.subject` may do on resources of `input.type`, as seen by `context.actor`. */
export async function listSubjectAccess(
	reads: SubjectAccessReads,
	cursors: CursorSealers,
	context: TenantContext,
	input: SubjectAccessQuery,
): Promise<SubjectAccessPage> {
	const request = captureSubjectAccess(context, input);
	const { subject, type, limit, scope, innerScope } = request;
	if (reads.preflight) {
		if (request.cursor !== undefined) cursors.subjectAccess.precheck(request.cursor);
		return listBoundSubjectAccess(reads, reads.preflight, cursors, context, request);
	}
	let inner =
		request.cursor === undefined
			? undefined
			: cursors.access.seal(
					cursors.subjectAccess.unseal(input.cursor as string, scope),
					innerScope,
				);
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
			const item = await inspected(reads, context, subject, entry, read.attribution);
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

/** The ineligible inspector's page: nothing of the subject, not even its eligibility. */
function emptyPage(subject: ResourceRef): SubjectAccessPage {
	return Object.freeze({ subject, items: Object.freeze([]), exhausted: true });
}

/** `listSubjectAccess` over a membership-bound runtime; see the module comment. */
async function listBoundSubjectAccess(
	reads: SubjectAccessReads,
	preflight: NonNullable<SubjectAccessReads["preflight"]>,
	cursors: CursorSealers,
	context: TenantContext,
	request: SubjectAccessRequest,
): Promise<SubjectAccessPage> {
	const { subject, type, limit, scope, innerScope, cursor } = request;
	// The inspector first, identity only and under its own generation: an ineligible inspector
	// reads nothing, not even the subject's eligibility.
	const self = await preflight(context, type);
	if (!self.eligible) return emptyPage(subject);
	const inspector = self.scope;
	if (inspector === undefined || !scopeFor(inspector, context.tenantId, context.actor))
		throw new AccessListingUnavailableError("identity_evidence_missing");
	const recheckInspector = async (): Promise<void> => {
		const again = await preflight(context, type);
		if (!again.eligible || again.scope === undefined || !sameScope(inspector, again.scope))
			throw new AccessListingUnavailableError("changed");
	};
	const subjectContext = { ...context, actor: subject };
	let target: MembershipScope | undefined;
	let inner: string | undefined;
	if (cursor !== undefined) {
		// Identity only, then the outer cursor under both generations, before any candidate of the
		// subject is read: an invalid or generation-changed continuation scans nothing.
		const probe = await preflight(subjectContext, type);
		if (!probe.eligible) {
			await recheckInspector();
			return Object.freeze({ ...emptyPage(subject), subjectEligible: false });
		}
		if (!probe.scope || !scopeFor(probe.scope, context.tenantId, subject))
			throw new AccessListingUnavailableError("identity_evidence_missing");
		target = probe.scope;
		const position = cursors.subjectAccess.unseal(
			cursor,
			scope,
			cursorBinding("subject-access", inspector, { target }),
		);
		inner = cursors.access.seal(position, innerScope, cursorBinding("access", target));
	}
	/** Both pinned parties are still eligible under exactly their first verified scopes. */
	const recheck = async (): Promise<void> => {
		await recheckInspector();
		if (target === undefined) return;
		const subjectAgain = await preflight(subjectContext, type);
		if (
			!subjectAgain.eligible ||
			subjectAgain.scope === undefined ||
			!sameScope(target, subjectAgain.scope)
		)
			throw new AccessListingUnavailableError("changed");
	};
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
		if (read.eligible) {
			// Every target pass must carry the subject's first verified scope.
			if (
				!read.scope ||
				!scopeFor(read.scope, context.tenantId, subject) ||
				(target !== undefined && !sameScope(target, read.scope))
			)
				throw new AccessListingUnavailableError("changed");
			target ??= read.scope;
		} else if (target !== undefined) {
			// A subject pinned eligible never turns ineligible within one listing.
			throw new AccessListingUnavailableError("changed");
		}
		examined += Math.max(1, read.page.resources.length);
		for (const entry of read.page.resources) {
			const item = await inspected(reads, context, subject, entry, read.attribution);
			if (item) items.push(item);
		}
		// A denial above is a hidden entry only while the inspector is still the same eligible
		// member: an inspector who stopped being one, or whose scope changed, changes the listing.
		await recheck();
		inner = read.page.nextCursor;
		if (read.page.exhausted || inner === undefined) {
			exhausted = true;
			break;
		}
	}
	// Unsealed under the subject's own scope; only the raw position is resealed for the caller.
	const position =
		exhausted || inner === undefined || target === undefined
			? undefined
			: cursors.access.unseal(inner, innerScope, cursorBinding("access", target));
	return Object.freeze({
		subject,
		subjectEligible: subjectEligible === true,
		items: Object.freeze(items),
		...(position === undefined
			? {}
			: {
					nextCursor: cursors.subjectAccess.seal(
						position,
						scope,
						cursorBinding("subject-access", inspector, { target: target as MembershipScope }),
					),
				}),
		exhausted: position === undefined,
	});
}

/** One subject entry as the actor may see it, or `undefined` when the actor may not inspect it. */
async function inspected(
	reads: SubjectAccessReads,
	context: TenantContext,
	subject: ResourceRef,
	entry: AccessPage["resources"][number],
	attribution: AccessEvidence["attribution"],
): Promise<SubjectAccessItem | undefined> {
	const described = await reads.describe(context, { resource: entry.resource });
	if (!described.ok) {
		if (reads.preflight && described.code === "NOT_TENANT_MEMBER")
			throw new AccessListingUnavailableError("changed");
		return undefined;
	}
	if (
		described.access.sharingRevision !== entry.sharingRevision ||
		described.access.policyVersion !== entry.policyVersion
	)
		throw new AccessListingUnavailableError("changed");
	const reasons: SubjectAccessReason[] = [];
	// A matched rule names its declaring role, which may be inherited. A group match
	// is always indirect, even when the subject also has a direct row on the resource.
	const direct = new Set<string>();
	let other = false;
	for (const decision of Object.values(entry.decisions)) {
		if (!decision.allowed) continue;
		if (!decision.matched || decision.matched.via) other = true;
		else direct.add(decision.matched.role);
	}
	if (attribution) {
		const { roles, ownershipRole, memberRoles } = attribution;
		const contributes = (role: string) => {
			const closure = new Set([role]);
			for (const name of closure) {
				if (!Object.hasOwn(roles, name)) continue;
				for (const parent of roles[name]?.inherits ?? []) closure.add(parent);
			}
			let matched = false;
			for (const name of closure) if (direct.delete(name)) matched = true;
			return matched;
		};
		if (sameRef(described.access.owner.subject, subject) && contributes(ownershipRole))
			reasons.push({ kind: "owner" });
		const label = attribution.directRoles.get(entry.resource.id);
		const role =
			label !== undefined && Object.hasOwn(memberRoles, label) ? memberRoles[label] : undefined;
		if (role && contributes(role)) {
			// Expiry can remove the contributing row without changing the sharing revision.
			const member = described.access.members.find(
				(row) => sameRef(row.subject, subject) && row.role === label,
			);
			if (!member || member.roleUnavailable) throw new AccessListingUnavailableError("changed");
			reasons.push({
				kind: "member",
				role: member.role,
				...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt }),
			});
		}
	}
	if (other || direct.size || reasons.length === 0) reasons.push({ kind: "other" });
	return Object.freeze({
		resource: entry.resource,
		sharingRevision: entry.sharingRevision,
		allowed: entry.allowed,
		reasons: Object.freeze(reasons),
	});
}
