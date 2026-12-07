import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import type { TenantIdentityAdapter } from "@rolebook/sharing";
import {
	createWorkspaceIdentityAdapter,
	createWorkspaceMemberRemovedHandler,
} from "@rolebook/sharing";
import type { User as BetterAuthUser } from "better-auth";
import type { Member as BetterAuthOrganizationMember } from "better-auth/plugins/organization";

export type BetterAuthMemberRecord = Pick<
	BetterAuthOrganizationMember,
	"id" | "organizationId" | "userId" | "role"
>;

export type BetterAuthUserRecord = Pick<BetterAuthUser, "id" | "email"> &
	Partial<Pick<BetterAuthUser, "emailVerified" | "name">>;

/** Stable fact type understood by PostgreSQL role-fact fence configuration. */
export const BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT =
	"rolebook.better-auth.workspace-member.v1";

export interface BetterAuthDirectoryReader {
	/** Must query Better Auth membership with both organizationId and userId predicates. */
	getOrganizationMember(input: {
		readonly organizationId: string;
		readonly userId: string;
	}): Promise<BetterAuthMemberRecord | undefined>;
	getUser(input: { readonly userId: string }): Promise<BetterAuthUserRecord | undefined>;
}

export interface BetterAuthIdentityAdapterOptions {
	readonly directory: BetterAuthDirectoryReader;
	readonly subjectType?: string;
	readonly workspaceResourceType?: string;
	/**
	 * Explicitly map a Better Auth workspace role to Rolebook workspace assignments. The default
	 * emits none, so organization membership never grants a private-resource permission by itself.
	 */
	readonly mapWorkspaceAssignments?: (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly member: BetterAuthMemberRecord;
	}) => readonly RoleAssignment[];
	readonly normalizeEmail?: (email: string) => string;
}

function snapshotUser(user: BetterAuthUserRecord): BetterAuthUserRecord {
	// Read each directory-owned property once. The copy supplies principal attributes and the
	// verified email, so a cache-backed record cannot answer each check differently.
	const { id, email, emailVerified } = user;
	return Object.freeze({ id, email, emailVerified: emailVerified === true });
}

function verifiedEmail(user: BetterAuthUserRecord): string | undefined {
	return user.emailVerified === true ? user.email : undefined;
}

/**
 * Adapt Better Auth's user and organization-member records to Rolebook Sharing's identity seam.
 * The reader receives an explicit organizationId for every lookup; active-organization defaults
 * are deliberately unavailable at this interface. Validation, snapshots, mapped-assignment checks,
 * and invitation matching are shared with the Clerk adapter through `@rolebook/sharing`.
 */
export function createBetterAuthIdentityAdapter(
	options: BetterAuthIdentityAdapterOptions,
): TenantIdentityAdapter {
	return createWorkspaceIdentityAdapter<BetterAuthUserRecord>({
		authorizationFactType: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
		subjectType: options.subjectType,
		workspaceResourceType: options.workspaceResourceType,
		mapWorkspaceAssignments: options.mapWorkspaceAssignments,
		normalizeEmail: options.normalizeEmail,
		getMember: (input) => options.directory.getOrganizationMember(input),
		getUser: (input) => options.directory.getUser(input),
		snapshotUser,
		verifiedEmail,
		// The principal exposes profile metadata, so resolution loads the current user and requires it.
		requireUser: true,
		// Profile metadata is not fenced by the workspace-member transaction fact, so it stays on
		// principal attributes and out of condition evaluation, just as the Clerk adapter does.
		principalAttributes: ({ user, member }) => ({
			email: user.email,
			emailVerified: user.emailVerified === true,
			workspaceRole: member.role,
		}),
	});
}

/**
 * Organization lifecycle hooks may use this callback for cleanup, but authorization still checks
 * current Better Auth membership on every operation. It is intentionally not a security fence.
 * The forwarded IDs are validated and frozen; a malformed hook event rejects without cleanup.
 */
export function createBetterAuthMemberRemovedHandler(input: {
	readonly onMemberRemoved: (event: {
		readonly organizationId: string;
		readonly userId: string;
	}) => void | Promise<void>;
}) {
	const forward = createWorkspaceMemberRemovedHandler({
		provider: "Better Auth",
		onMemberRemoved: input.onMemberRemoved,
	});
	return async (event: {
		readonly organization: { readonly id: string };
		readonly member: { readonly userId: string };
	}) => {
		await forward({ organizationId: event.organization.id, userId: event.member.userId });
	};
}
