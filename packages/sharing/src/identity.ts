import type { ResourceRef, RoleAssignment, Subject } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import { sameRef } from "./refs.js";
import type {
	InvitationRecipient,
	TenantIdentityAdapter,
	TenantPrincipal,
	TransactionalAuthorizationFact,
} from "./types.js";
import { MAX_INVITATION_EMAIL_LENGTH } from "./types.js";

/**
 * The authority-bearing subset of an identity provider's organization or workspace membership.
 * Better Auth organization members and Clerk organization memberships share this shape.
 */
export interface WorkspaceMemberRecord {
	readonly id: string;
	readonly organizationId: string;
	readonly userId: string;
	readonly role: string;
}

/** Authoritative organization and user IDs from a provider's member-removal notification. */
export interface WorkspaceMemberRemovedEvent {
	readonly organizationId: string;
	readonly userId: string;
}

/**
 * The provider-specific parts of a workspace identity adapter. Option and membership validation,
 * record snapshots, mapped-assignment checks, authorization facts, and invitation-recipient
 * matching are implemented once by `createWorkspaceIdentityAdapter()`, so first-party adapters
 * cannot drift apart.
 */
export interface WorkspaceIdentityAdapterOptions<TUser extends { readonly id: string }> {
	/** Stable fact type understood by the storage adapter's role-fact fence. */
	readonly authorizationFactType: string;
	/**
	 * Must query membership with both organizationId and userId predicates. Never derive the
	 * organization from a session's active organization.
	 */
	readonly getMember: (input: {
		readonly organizationId: string;
		readonly userId: string;
	}) => Promise<WorkspaceMemberRecord | undefined>;
	/** Must retrieve the user identified by userId from an authoritative backend path. */
	readonly getUser: (input: { readonly userId: string }) => Promise<TUser | undefined>;
	/**
	 * Copy the provider user record into a new object, reading each property it needs exactly once.
	 * Accessors and cache-backed Proxies may change between reads, so every later check uses this
	 * copy, which the factory freezes. Returning undefined, returning the input itself, or throwing
	 * treats the user as absent.
	 */
	readonly snapshotUser: (user: TUser) => TUser | undefined;
	/**
	 * The snapshot's verified invitation email, or undefined when no address qualifies. Throwing is
	 * treated as having no verified email.
	 */
	readonly verifiedEmail: (user: TUser) => string | undefined;
	/**
	 * Also load the current user while resolving a principal, and treat the principal as ineligible
	 * unless that user exists with the requested ID. Off by default: the exact membership lookup
	 * establishes eligibility, so the user is otherwise loaded only to match an email-bound
	 * invitation. Any truthy value enables the check.
	 */
	readonly requireUser?: boolean | undefined;
	/**
	 * Application metadata for `TenantPrincipal.attributes`, which Rolebook conditions never see.
	 * It receives the user loaded by `requireUser`, which must therefore be enabled. It runs on the
	 * validated snapshots, so a throw is an adapter defect: it propagates, like a mapper error,
	 * rather than being reported as an ordinary ineligible principal.
	 */
	readonly principalAttributes?:
		| ((input: {
				readonly user: TUser;
				readonly member: WorkspaceMemberRecord;
		  }) => Readonly<Record<string, unknown>>)
		| undefined;
	readonly subjectType?: string | undefined;
	readonly workspaceResourceType?: string | undefined;
	/**
	 * Explicitly map a provider workspace role to Rolebook workspace assignments. The default emits
	 * none, so workspace membership never grants a private-resource permission by itself.
	 */
	readonly mapWorkspaceAssignments?:
		| ((input: {
				readonly tenantId: string;
				readonly subject: ResourceRef;
				readonly member: WorkspaceMemberRecord;
		  }) => readonly RoleAssignment[])
		| undefined;
	/**
	 * Canonical form used to compare an email recipient with the user's verified email. Defaults
	 * to trim and lowercase. A result that is not a non-empty string of at most
	 * `MAX_INVITATION_EMAIL_LENGTH` characters never matches.
	 */
	readonly normalizeEmail?: ((email: string) => string) | undefined;
}

const ASSIGNMENT_MISMATCH =
	"Workspace assignment mappings must target the canonical subject and explicit tenant";

function validEmail(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= MAX_INVITATION_EMAIL_LENGTH
	);
}

function defaultNormalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

function frozenRef(type: string, id: string): ResourceRef {
	return Object.freeze({ type, id });
}

function ineligible(type: string, id: string): TenantPrincipal {
	return Object.freeze({
		eligible: false,
		subject: frozenRef(type, id),
		tenantScope: frozenRef(type, id),
		assignments: Object.freeze([]),
	});
}

function snapshotMember(member: unknown): WorkspaceMemberRecord | undefined {
	if (!member || typeof member !== "object") return undefined;
	try {
		// Read each directory-owned property once. Accessors and cache-backed Proxies may change
		// between reads, so validation, mapping, and authorization facts must share this copy.
		const { id, organizationId, userId, role } = member as WorkspaceMemberRecord;
		return Object.freeze({ id, organizationId, userId, role });
	} catch {
		return undefined;
	}
}

function copyAssignment(input: RoleAssignment): RoleAssignment | undefined {
	try {
		// Read each nested object once and copy every field from that one reference. Re-reading
		// `subject` or `scope` would let an accessor stitch fields from different objects into an
		// assignment that none of them described.
		const { subject, role, scope } = input;
		const { resource, appliesTo } = scope;
		return Object.freeze({
			subject: frozenRef(subject.type, subject.id),
			role,
			scope: Object.freeze({ resource: frozenRef(resource.type, resource.id), appliesTo }),
		});
	} catch {
		return undefined;
	}
}

function canonicalAssignments(input: {
	readonly mapped: unknown;
	readonly subject: ResourceRef;
	readonly tenantId: string;
	readonly workspaceResourceType: string;
}): readonly RoleAssignment[] {
	if (!Array.isArray(input.mapped))
		throw new Error("Workspace assignment mappings must return an array of assignments");
	const canonical: RoleAssignment[] = [];
	for (const candidate of input.mapped) {
		// Validate the copy rather than the mapper's object, so an accessor cannot pass validation
		// and then return a different value when copied.
		const assignment = copyAssignment(candidate);
		if (
			!assignment ||
			!validOpaqueId(assignment.role) ||
			!sameRef(assignment.subject, input.subject) ||
			assignment.scope.resource.type !== input.workspaceResourceType ||
			assignment.scope.resource.id !== input.tenantId ||
			(assignment.scope.appliesTo !== "self" && assignment.scope.appliesTo !== "descendants")
		) {
			throw new Error(ASSIGNMENT_MISMATCH);
		}
		canonical.push(assignment);
	}
	return Object.freeze(canonical);
}

function workspaceMemberAuthorizationFact(input: {
	readonly type: string;
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly member: WorkspaceMemberRecord;
}): TransactionalAuthorizationFact {
	return Object.freeze({
		type: input.type,
		tenantId: input.tenantId,
		subject: frozenRef(input.subject.type, input.subject.id),
		values: Object.freeze({ memberId: input.member.id, role: input.member.role }),
	});
}

/**
 * Build a `TenantIdentityAdapter` from a provider's membership and user lookups. Every lookup
 * receives the explicit tenant and subject IDs. Current membership is rechecked on every call, and
 * directory records are snapshotted before validation so later callbacks cannot alter them.
 */
export function createWorkspaceIdentityAdapter<TUser extends { readonly id: string }>(
	options: WorkspaceIdentityAdapterOptions<TUser>,
): TenantIdentityAdapter {
	const {
		authorizationFactType,
		getMember,
		getUser,
		snapshotUser,
		verifiedEmail,
		principalAttributes,
		mapWorkspaceAssignments,
	} = options;
	// Requiring the user is the stricter mode, so any truthy misconfiguration selects it.
	const requireUser = Boolean(options.requireUser);
	const subjectType = options.subjectType ?? "user";
	const workspaceResourceType = options.workspaceResourceType ?? "workspace";
	const normalizeEmail = options.normalizeEmail ?? defaultNormalizeEmail;
	if (!validOpaqueId(subjectType))
		throw new Error("subjectType must be a bounded non-empty identifier");
	if (!validOpaqueId(workspaceResourceType))
		throw new Error("workspaceResourceType must be a bounded non-empty identifier");
	if (!validOpaqueId(authorizationFactType))
		throw new Error("authorizationFactType must be a bounded non-empty identifier");
	if (principalAttributes && !requireUser)
		throw new Error("principalAttributes requires requireUser, which loads the user it receives");

	async function currentMember(
		tenantId: string,
		userId: string,
	): Promise<WorkspaceMemberRecord | undefined> {
		const member = snapshotMember(
			await getMember(Object.freeze({ organizationId: tenantId, userId })),
		);
		return member &&
			validOpaqueId(member.id) &&
			validOpaqueId(member.role) &&
			member.organizationId === tenantId &&
			member.userId === userId
			? member
			: undefined;
	}

	async function currentUser(userId: string): Promise<TUser | undefined> {
		const user = await getUser(Object.freeze({ userId }));
		if (!user || typeof user !== "object") return undefined;
		let snapshot: TUser | undefined;
		try {
			snapshot = snapshotUser(user);
		} catch {
			return undefined;
		}
		// Returning the input would freeze the directory's live record and skip the copy that makes
		// later reads consistent, so it is treated as a missing user.
		if (!snapshot || snapshot === user || snapshot.id !== userId) return undefined;
		Object.freeze(snapshot);
		return snapshot;
	}

	async function resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		const tenantId = input.tenantId;
		const { type, id: userId } = input.subject;
		if (!validOpaqueId(tenantId) || type !== subjectType || !validOpaqueId(userId))
			return ineligible(type, userId);
		const member = await currentMember(tenantId, userId);
		if (!member) return ineligible(type, userId);

		let attributes: Readonly<Record<string, unknown>> | undefined;
		if (requireUser) {
			const user = await currentUser(userId);
			if (!user) return ineligible(type, userId);
			if (principalAttributes)
				attributes = Object.freeze({ ...principalAttributes({ user, member }) });
		}

		// The subject carries only canonical `type` and `id`. Provider roles, emails, and other
		// mutable attributes could otherwise reach Rolebook conditions without a transaction fact.
		const subject: Subject = frozenRef(subjectType, userId);
		const assignments = canonicalAssignments({
			mapped: mapWorkspaceAssignments?.({ tenantId, subject, member }) ?? [],
			subject,
			tenantId,
			workspaceResourceType,
		});
		return Object.freeze({
			eligible: true,
			subject,
			tenantScope: frozenRef(workspaceResourceType, tenantId),
			assignments,
			...(assignments.length > 0
				? {
						authorizationFacts: Object.freeze([
							workspaceMemberAuthorizationFact({
								type: authorizationFactType,
								tenantId,
								subject,
								member,
							}),
						]),
					}
				: {}),
			...(attributes ? { attributes } : {}),
		});
	}

	function currentVerifiedEmail(user: TUser): string | undefined {
		try {
			return verifiedEmail(user);
		} catch {
			return undefined;
		}
	}

	async function matchesEmailRecipient(userId: string, email: string): Promise<boolean> {
		if (!validEmail(email)) return false;
		const user = await currentUser(userId);
		const current = user ? currentVerifiedEmail(user) : undefined;
		if (!validEmail(current)) return false;
		// A custom normalizer can map unparseable input to `undefined` or `""`. Two such results
		// would compare equal, so only a non-empty, bounded string can take part in a match.
		const normalizedCurrent: unknown = normalizeEmail(current);
		const normalizedRecipient: unknown = normalizeEmail(email);
		return (
			validEmail(normalizedCurrent) &&
			validEmail(normalizedRecipient) &&
			normalizedCurrent === normalizedRecipient
		);
	}

	async function matchesInvitationRecipient(input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}): Promise<boolean> {
		const { tenantId, principal, recipient } = input;
		if (!validOpaqueId(tenantId) || principal.eligible !== true) return false;
		const { subject, tenantScope } = principal;
		const userId = subject.id;
		if (
			subject.type !== subjectType ||
			!validOpaqueId(userId) ||
			tenantScope.type !== workspaceResourceType ||
			tenantScope.id !== tenantId
		)
			return false;
		if (!(await currentMember(tenantId, userId))) return false;
		switch (recipient.type) {
			case "subject": {
				const { type, id } = recipient.subject;
				return type === subjectType && id === userId;
			}
			case "email":
				return matchesEmailRecipient(userId, recipient.email);
			default:
				return false;
		}
	}

	return Object.freeze({ resolvePrincipal, matchesInvitationRecipient });
}

/**
 * Validate and freeze a provider's member-removal notification before cleanup code sees it. The
 * handler is cleanup only: current membership is still checked on every sharing operation.
 */
export function createWorkspaceMemberRemovedHandler(input: {
	/** Provider name used in the error for a malformed event. */
	readonly provider: string;
	readonly onMemberRemoved: (event: WorkspaceMemberRemovedEvent) => void | Promise<void>;
}): (event: WorkspaceMemberRemovedEvent) => Promise<void> {
	const { provider, onMemberRemoved } = input;
	return async (event) => {
		const { organizationId, userId } = event;
		if (!validOpaqueId(organizationId) || !validOpaqueId(userId))
			throw new Error(
				`${provider} member-removal events require bounded organizationId and userId`,
			);
		await onMemberRemoved(Object.freeze({ organizationId, userId }));
	};
}
