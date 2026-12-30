import type { ResourceRef } from "@rolebook/core";
import {
	bindPrincipal,
	enterDecisionRead,
	principalFor,
	qualifySnapshotPrincipal,
	readState,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { incarnationInput } from "./audit.js";
import {
	ownDataRecord,
	parseInvitationRecipient,
	parseRecipientSubject,
	validOpaqueId,
} from "./commands.js";
import { preciseEnd } from "./delegation.js";
import { inheritedEvidence } from "./hierarchy-runtime.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import { sameRef } from "./refs.js";
import type {
	AccessDescriptionResult,
	AccessMember,
	InheritedAccessMember,
	PendingInvitation,
	ResourceKey,
	SharingAccessSnapshot,
	SharingOwnership,
	SharingResourceConfiguration,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

import { MAX_PENDING_INVITATIONS } from "./types.js";

type Description = AccessDescriptionResult;
type Member = AccessMember;
type Invitation = PendingInvitation;

const DENIED: Description = Object.freeze({ ok: false, code: "NOT_FOUND_OR_DENIED" });

/**
 * Capture a stored instant once as a primitive timestamp. `undefined` means the value is not a
 * `Date` holding a finite time, which every caller treats as storage output that does not decode.
 */
function timestamp(value: unknown): number | undefined {
	try {
		const time = Date.prototype.getTime.call(value);
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

/** The configured member role label a stored role names, looked up as an own property only. */
function memberRoleLabel(
	configuration: SharingResourceConfiguration,
	role: unknown,
): string | undefined {
	return typeof role === "string" && Object.hasOwn(configuration.memberRoles, role)
		? role
		: undefined;
}

function captureOwnership(ownership: unknown): SharingOwnership | undefined {
	const source = ownDataRecord(ownership);
	const subject = parseRecipientSubject(source?.subject);
	const createdAt = timestamp(source?.createdAt);
	const createdBy = parseRecipientSubject(source?.createdBy);
	if (!subject || createdAt === undefined || !createdBy) return undefined;
	return Object.freeze({ subject, createdAt: new Date(createdAt), createdBy });
}

/** Use the validated Date reading for both the public value and the liveness check. */
function liveEnd(expiresAt: number | undefined, remainder: unknown): number {
	if (remainder !== undefined && typeof remainder !== "number") return Number.NaN;
	return preciseEnd(expiresAt ?? Infinity, remainder);
}

/**
 * The live memberships of the snapshot, copied. The adapter has already left expired rows out;
 * they are filtered again against the module clock, as `buildAssignments` does. One membership
 * that does not decode, or names a role the configuration does not expose, fails the whole read:
 * storage and configuration disagree, and a partial list would misstate who has access.
 */
function describeMembers(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	now: number,
): readonly Member[] | undefined {
	const unavailable = access.unavailableRoles?.get(state.resource.ref.type);
	const members: Member[] = [];
	for (const membership of state.memberships) {
		const source = ownDataRecord(membership);
		const subject = parseRecipientSubject(source?.subject);
		const role = memberRoleLabel(configuration, source?.role);
		const storedRole = source?.role;
		const roleUnavailable =
			role === undefined && typeof storedRole === "string" && unavailable?.has(storedRole) === true;
		const createdAt = timestamp(source?.createdAt);
		const createdBy = parseRecipientSubject(source?.createdBy);
		const expiresAt = source?.expiresAt === undefined ? undefined : timestamp(source.expiresAt);
		if (
			!subject ||
			(!role && !roleUnavailable) ||
			createdAt === undefined ||
			!createdBy ||
			(source?.expiresAt !== undefined && expiresAt === undefined)
		)
			return undefined;
		const end = liveEnd(expiresAt, source?.expiryRemainderMicros);
		if (Number.isNaN(end)) return undefined;
		if (end <= now) continue;
		const roleLabel = role ?? storedRole;
		if (typeof roleLabel !== "string") return undefined;
		members.push(
			Object.freeze({
				subject,
				role: roleLabel,
				...(roleUnavailable ? { roleUnavailable: true as const } : {}),
				createdAt: new Date(createdAt),
				createdBy,
				...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
			}),
		);
	}
	// Adapters return memberships in no promised order; sort so every adapter describes alike.
	return Object.freeze(members.sort(byCreationThenSubject));
}

/**
 * `sharing.inheritance/1`: the live memberships stored on the target's ancestors that apply to it,
 * from the inherited read's own evidence (one read point, one instant: IN-5, IN-6). `undefined`
 * for a flat read, where nothing inherits. Nothing is listed when the target's type does not
 * inherit on this tenant. `null` fails the description closed: a row off the chain, a label the
 * ancestor's type does not configure, or an unusable instant.
 */
function describeInherited(
	access: SharingAccess,
	state: SharingAccessSnapshot,
): readonly InheritedAccessMember[] | undefined | null {
	const evidence = inheritedEvidence(state);
	if (!evidence) return undefined;
	const { chain, memberships } = evidence.snapshot;
	const target = chain[0]?.ref;
	const now = Date.parse(evidence.readPoint.evaluatedAt);
	if (!target || !Number.isFinite(now)) return null;
	if (!evidence.readPoint.inheritingTypes.has(target.type)) return Object.freeze([]);
	const inherited: InheritedAccessMember[] = [];
	for (const membership of memberships) {
		const depth = chain.findIndex((link) => sameRef(link.ref, membership.scope));
		if (depth < 0) return null;
		if (depth === 0) continue;
		const configuration = resourceConfiguration(access.resources, membership.scope.type);
		if (!configuration) return null;
		const roleUnavailable =
			memberRoleLabel(configuration, membership.role) === undefined &&
			access.unavailableRoles?.get(membership.scope.type)?.has(membership.role) === true;
		if (memberRoleLabel(configuration, membership.role) === undefined && !roleUnavailable)
			return null;
		const expiresAt =
			membership.expiresAt === undefined ? undefined : timestamp(membership.expiresAt);
		if (membership.expiresAt !== undefined && expiresAt === undefined) return null;
		const end = liveEnd(expiresAt, membership.expiryRemainderMicros);
		if (Number.isNaN(end)) return null;
		if (end <= now) continue;
		const subject = parseRecipientSubject(membership.subject);
		if (!subject) return null;
		inherited.push(
			Object.freeze({
				from: Object.freeze({ type: membership.scope.type, id: membership.scope.id }),
				depth,
				subject,
				role: membership.role,
				...(roleUnavailable ? { roleUnavailable: true as const } : {}),
				...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
			}),
		);
	}
	return Object.freeze(
		inherited.sort(
			(left, right) =>
				left.depth - right.depth ||
				compareText(left.subject.type, right.subject.type) ||
				compareText(left.subject.id, right.subject.id),
		),
	);
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function byCreationThenSubject(left: Member, right: Member): number {
	return (
		left.createdAt.getTime() - right.createdAt.getTime() ||
		compareText(left.subject.type, right.subject.type) ||
		compareText(left.subject.id, right.subject.id)
	);
}

/**
 * Validate one stored invitation and copy it without its token digest. `null` means it is not
 * pending at `now` (consumed, revoked, or expired) and is dropped; `undefined` means it does not
 * decode, which fails the whole read.
 */
function pendingInvitation(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	resourceType: string,
	stored: unknown,
	now: number,
): Invitation | null | undefined {
	const source = ownDataRecord(stored);
	const id = source?.id;
	const recipient = parseInvitationRecipient(source?.recipient);
	const role = memberRoleLabel(configuration, source?.role);
	const storedRole = source?.role;
	const roleUnavailable =
		role === undefined &&
		typeof storedRole === "string" &&
		access.unavailableRoles?.get(resourceType)?.has(storedRole) === true;
	const expiresAt = timestamp(source?.expiresAt);
	const createdAt = timestamp(source?.createdAt);
	const createdBy = parseRecipientSubject(source?.createdBy);
	const membershipExpiresAt =
		source?.membershipExpiresAt === undefined ? undefined : timestamp(source.membershipExpiresAt);
	if (
		!validOpaqueId(id) ||
		!recipient ||
		(!role && !roleUnavailable) ||
		expiresAt === undefined ||
		createdAt === undefined ||
		!createdBy ||
		(source?.membershipExpiresAt !== undefined && membershipExpiresAt === undefined)
	)
		return undefined;
	// An adapter must not return consumed or revoked invitations; the module does not rely on it.
	if (source?.consumedAt !== undefined || source?.revokedAt !== undefined || expiresAt <= now)
		return null;
	const roleLabel = role ?? storedRole;
	if (typeof roleLabel !== "string") return undefined;
	return Object.freeze({
		id,
		recipient,
		role: roleLabel,
		...(roleUnavailable ? { roleUnavailable: true as const } : {}),
		expiresAt: new Date(expiresAt),
		...(membershipExpiresAt === undefined
			? {}
			: { membershipExpiresAt: new Date(membershipExpiresAt) }),
		createdAt: new Date(createdAt),
		createdBy,
	});
}

function byInvitationCreation(left: Invitation, right: Invitation): number {
	return left.createdAt.getTime() - right.createdAt.getTime() || compareText(left.id, right.id);
}

/**
 * The resource's pending invitations, a second storage read after the access snapshot, so it may
 * observe a later revision, but never another incarnation. A list that is not an array (including
 * the adapter's `undefined` for an incarnation that is no longer live), or one entry that does not
 * decode, fails the whole read closed rather than answering a partial list.
 */
async function describeInvitations(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	context: TenantContext,
	state: SharingAccessSnapshot,
	resource: ResourceRef,
	now: number,
): Promise<readonly Invitation[] | undefined> {
	// Stay on the incarnation the actor was authorized on: after a deletion and re-creation in
	// between, the adapter answers `undefined` rather than the new resource's invitations.
	const incarnation = incarnationInput(state);
	if (!incarnation) return undefined;
	const stored: unknown = await configuration.adapter.listPendingInvitations({
		bounded: true,
		tenantId: context.tenantId,
		resourceId: resource.id,
		...incarnation,
	});
	if (!Array.isArray(stored) || stored.length > MAX_PENDING_INVITATIONS) return undefined;
	const invitations: Invitation[] = [];
	for (const entry of stored as readonly unknown[]) {
		const invitation = pendingInvitation(access, configuration, resource.type, entry, now);
		if (invitation === undefined) return undefined;
		if (invitation) invitations.push(invitation);
	}
	return Object.freeze(invitations.sort(byInvitationCreation));
}

/**
 * Describe who has access to one resource for an actor allowed `management.inspect` on it. The
 * actor is resolved first, then the complete membership list is read with the actor fenced in the
 * same snapshot, and Rolebook decides inspection on that state. Pending invitations are added only
 * when the same binding also allows `management.invitations`. Every way the answer can fail,
 * including storage output that does not decode, is the single `NOT_FOUND_OR_DENIED`.
 */
export async function describeAccess(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey },
): Promise<Description> {
	const captured = ownDataRecord(input);
	const resource = parseRecipientSubject(captured?.resource);
	if (!resource) return DENIED;
	const configuration = resourceConfiguration(access.resources, resource.type);
	if (!configuration) return DENIED;
	if (!Object.values(access.resources).some((resource) => resource?.inheritance === "ancestors")) {
		// A definition without inherited access keeps the original single read, unprojected. Any
		// definition that opts a type in (even when this type does not) is routed through the
		// adapter's decision read first, so an enrolled tenant never meets the generic identity
		// callback and a mismatched definition is refused there.
		const resolved = await principalFor(access, context);
		if (!resolved) return DENIED;
		const state = await readState(context, resource, configuration, resolved, undefined, {
			projection: false,
		});
		if (!state) return DENIED;
		const principal = qualifySnapshotPrincipal(resolved, state);
		const described = await describeState(
			access,
			configuration,
			context,
			resource,
			principal,
			state,
		);
		return described === RETRY ? DENIED : described;
	}
	// sharing.inheritance/1. Inspection is decided first on the ordinary actor-projected decision
	// read, so an actor without access never causes the every-subject read (whose budget or
	// validation refusal would reveal that the resource exists). Only an allowed inspector reads
	// every membership on the target and its managed chain at one read point; the description is
	// built from that read alone, and inspection is decided again on it.
	const gate = await enterDecisionRead(access, context, resource, configuration);
	if (!gate) return DENIED;
	const gateBinding = bindPrincipal(access, configuration, gate.state, gate.principal);
	const inspect = configuration.management.inspect;
	if (
		inspect === undefined ||
		gateBinding?.bound.check({ permission: inspect, resource: gate.state.resource }).allowed !==
			true
	)
		return DENIED;
	for (let attempt = 0; attempt < MAX_DESCRIBE_ATTEMPTS; attempt += 1) {
		const entered = await enterDecisionRead(access, context, resource, configuration, {
			members: "all",
		});
		if (!entered) return DENIED;
		const described = await describeState(
			access,
			configuration,
			context,
			resource,
			entered.principal,
			entered.state,
			async () => {
				// Pending invitations are a second storage read. Fence it: the decision read after it must
				// still see the same incarnation, sharing revision and managed chain (a move changes a
				// link revision), or the invitations may belong to a state the actor was not authorized on.
				const fence = await enterDecisionRead(access, context, resource, configuration);
				return fence !== undefined && sameDescribedState(entered.state, fence.state);
			},
		);
		if (described !== RETRY) return described;
	}
	throw new HierarchyUnavailableError("serialization_conflict");
}

const MAX_DESCRIBE_ATTEMPTS = 3;
const RETRY = Symbol("retry");

/** Same incarnation, sharing revision and (on an inherited read) the same chain links. */
function sameDescribedState(left: SharingAccessSnapshot, right: SharingAccessSnapshot): boolean {
	if (
		left.sharingRevision !== right.sharingRevision ||
		left.incarnationId !== right.incarnationId ||
		left.resourceVersion !== right.resourceVersion
	)
		return false;
	const a = inheritedEvidence(left)?.snapshot.chain;
	const b = inheritedEvidence(right)?.snapshot.chain;
	if (a === undefined || b === undefined) return a === b;
	return (
		a.length === b.length &&
		a.every(
			(link, index) =>
				sameRef(link.ref, b[index]?.ref ?? { type: "", id: "" }) &&
				link.linkRevision === b[index]?.linkRevision,
		)
	);
}

async function describeState(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	context: TenantContext,
	resource: ResourceRef,
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	fence?: () => Promise<boolean>,
): Promise<Description | typeof RETRY> {
	// `buildAssignments` keeps only the principal's own memberships, so binding on the complete
	// list decides exactly as the projected read `authorize()` uses would.
	const binding = bindPrincipal(access, configuration, state, principal);
	const allows = (permission: string | undefined) =>
		permission !== undefined &&
		binding?.bound.check({ permission, resource: state.resource }).allowed === true;
	// `defineSharing` always stores the resolved `inspect`; an absent one only fails closed.
	if (!allows(configuration.management.inspect)) return DENIED;
	// An inherited read judges every expiry, direct members included, at its one read-point instant.
	const evidence = inheritedEvidence(state);
	const now =
		evidence === undefined
			? access.clock.now().getTime()
			: Date.parse(evidence.readPoint.evaluatedAt);
	if (!Number.isFinite(now)) return DENIED;
	const owner = captureOwnership(state.ownership);
	const members = describeMembers(access, configuration, state, now);
	if (!owner || !members) return DENIED;
	const inherited = describeInherited(access, state);
	if (inherited === null) return DENIED;
	let invitations: readonly Invitation[] | undefined;
	if (allows(configuration.management.invitations)) {
		invitations = await describeInvitations(access, configuration, context, state, resource, now);
		if (!invitations) return DENIED;
		if (fence !== undefined && !(await fence())) return RETRY;
	}
	return Object.freeze({
		ok: true,
		code: "DESCRIBED",
		access: Object.freeze({
			resource,
			sharingRevision: state.sharingRevision,
			owner,
			members,
			...(invitations ? { invitations } : {}),
			...(inherited ? { inherited } : {}),
			...(access.policyVersion === undefined ? {} : { policyVersion: access.policyVersion }),
		}),
	});
}
