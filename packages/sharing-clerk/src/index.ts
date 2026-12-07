import type { ClerkClient } from "@clerk/backend";
import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import type { TenantIdentityAdapter } from "@rolebook/sharing";
import {
	createWorkspaceIdentityAdapter,
	createWorkspaceMemberRemovedHandler,
	validOpaqueId,
} from "@rolebook/sharing";

/**
 * The authority-bearing subset of Clerk's backend OrganizationMembership record.
 * `@clerk/backend` v3 records are structurally compatible with this narrow shape.
 */
export interface ClerkOrganizationMembershipRecord {
	readonly id: string;
	readonly organizationId: string;
	readonly userId: string;
	readonly role: string;
}

/** The subset of a Clerk backend EmailAddress needed to establish recipient identity. */
export interface ClerkEmailAddressRecord {
	readonly id: string;
	readonly emailAddress: string;
	readonly verification: { readonly status: string } | null;
}

/**
 * The authority-bearing subset of Clerk's backend User record. A verified secondary address is
 * intentionally insufficient: only the address referenced by `primaryEmailAddressId` is used.
 * A user whose `banned` or `locked` is `true` is treated as missing: never eligible under
 * `requireUser`, and never an invitation recipient. A reader that omits them asserts neither.
 */
export interface ClerkUserRecord {
	readonly id: string;
	readonly primaryEmailAddressId: string | null;
	readonly emailAddresses: readonly ClerkEmailAddressRecord[];
	/** Clerk's ban flag. `true` makes the user ineligible. */
	readonly banned?: boolean;
	/** Clerk's lockout flag (too many failed sign-ins). `true` makes the user ineligible. */
	readonly locked?: boolean;
}

/** Stable fact type understood by PostgreSQL role-fact fence configuration. */
export const CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT = "rolebook.clerk.organization-member.v1";

export interface ClerkDirectoryReader {
	/**
	 * Must query Clerk organization membership with both organizationId and userId predicates.
	 * Do not derive organizationId from a session's active organization.
	 */
	getOrganizationMembership(input: {
		readonly organizationId: string;
		readonly userId: string;
	}): Promise<ClerkOrganizationMembershipRecord | undefined>;
	/** Must retrieve the Clerk user identified by userId from an authoritative backend path. */
	getUser(input: { readonly userId: string }): Promise<ClerkUserRecord | undefined>;
}

/** The `@clerk/backend` v3 client subset used by `createClerkBackendDirectoryReader`. */
export type ClerkBackendDirectoryClient = Pick<ClerkClient, "organizations" | "users">;

/**
 * Copy the authority-bearing subset of a Clerk user, reading each property once. Primary-email
 * selection then runs on this frozen copy, so a cache-backed record or Proxy cannot answer the
 * primary-address ID, the address, and its verification status inconsistently. A banned or locked
 * user has no snapshot: it reads as a missing user, so it fails closed everywhere a user is needed.
 */
function snapshotUser(user: ClerkUserRecord): ClerkUserRecord | undefined {
	const { id, primaryEmailAddressId, emailAddresses, banned, locked } = user;
	if (banned === true || locked === true) return undefined;
	// Copy a real array by index. `Array.from` would follow a custom iterator, which could hide a
	// duplicate primary address or substitute a verified one that the array does not hold.
	if (!Array.isArray(emailAddresses)) throw new TypeError("Clerk emailAddresses must be an array");
	const length = emailAddresses.length;
	const copies: ClerkEmailAddressRecord[] = [];
	for (let index = 0; index < length; index += 1) {
		const email: ClerkEmailAddressRecord | undefined = emailAddresses[index];
		if (!email) throw new TypeError("Clerk emailAddresses must not contain empty entries");
		const status = email.verification?.status;
		copies.push(
			Object.freeze({
				id: email.id,
				emailAddress: email.emailAddress,
				verification: typeof status === "string" ? Object.freeze({ status }) : null,
			}),
		);
	}
	return Object.freeze({ id, primaryEmailAddressId, emailAddresses: Object.freeze(copies) });
}

/** Clerk backend errors expose an HTTP status, without requiring a runtime SDK error class. */
function isNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { readonly status?: unknown }).status === 404
	);
}

/**
 * Create the narrow reader from a Clerk Backend SDK client. Membership list responses are never
 * trusted from their request alone: one exact nested organization/user match is required.
 */
export function createClerkBackendDirectoryReader(
	client: ClerkBackendDirectoryClient,
): ClerkDirectoryReader {
	return Object.freeze({
		async getOrganizationMembership({
			organizationId,
			userId,
		}: {
			readonly organizationId: string;
			readonly userId: string;
		}) {
			let response: Awaited<
				ReturnType<ClerkBackendDirectoryClient["organizations"]["getOrganizationMembershipList"]>
			>;
			try {
				response = await client.organizations.getOrganizationMembershipList({
					organizationId,
					userId: [userId],
					limit: 2,
				});
			} catch (error) {
				if (isNotFoundError(error)) return undefined;
				throw error;
			}
			if (response.data.length !== 1) return undefined;
			const [membership] = response.data;
			const publicUserData = membership?.publicUserData;
			if (
				!membership ||
				membership.organization.id !== organizationId ||
				!publicUserData ||
				publicUserData.userId !== userId
			)
				return undefined;
			return Object.freeze({
				id: membership.id,
				organizationId: membership.organization.id,
				userId: publicUserData.userId,
				role: membership.role,
			});
		},
		async getUser({ userId }: { readonly userId: string }) {
			let user: Awaited<ReturnType<ClerkBackendDirectoryClient["users"]["getUser"]>>;
			try {
				user = await client.users.getUser(userId);
			} catch (error) {
				if (isNotFoundError(error)) return undefined;
				throw error;
			}
			// A banned or locked user reads as absent.
			return snapshotUser(user);
		},
	});
}

export interface ClerkIdentityAdapterOptions {
	readonly directory: ClerkDirectoryReader;
	readonly subjectType?: string;
	readonly workspaceResourceType?: string;
	/**
	 * Explicitly map a Clerk organization role to Rolebook workspace assignments. The default emits
	 * none, so organization membership never grants a private-resource permission by itself.
	 */
	readonly mapWorkspaceAssignments?: (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly member: ClerkOrganizationMembershipRecord;
	}) => readonly RoleAssignment[];
	readonly normalizeEmail?: (email: string) => string;
	/**
	 * Also fetch the Clerk user on every principal resolution and treat the principal as ineligible
	 * unless that user still exists with the requested ID. Off by default: the exact membership
	 * lookup establishes eligibility, so authorization costs one directory call. Enable it when the
	 * `ClerkDirectoryReader` is not authoritative for memberships (for example a cache or a
	 * webhook-fed projection) and a deleted user must stop resolving before its membership row does,
	 * or when a banned or locked Clerk user must lose access: Clerk keeps a banned user's
	 * organization memberships, so only this per-resolution user check makes them ineligible.
	 */
	readonly requireUser?: boolean;
}

export interface ClerkMemberRemovedEvent {
	readonly organizationId: string;
	readonly userId: string;
}

function verifiedPrimaryEmail(user: ClerkUserRecord): string | undefined {
	const primaryEmailAddressId = user.primaryEmailAddressId;
	if (!validOpaqueId(primaryEmailAddressId)) return undefined;
	const primary = user.emailAddresses.filter((email) => email.id === primaryEmailAddressId);
	if (primary.length !== 1) return undefined;
	const [email] = primary;
	return email?.verification?.status === "verified" ? email.emailAddress : undefined;
}

/**
 * Adapt Clerk's user and organization-membership records to Rolebook Sharing's identity seam.
 * The reader receives an explicit organizationId and userId for every membership lookup; active
 * organization state is deliberately unavailable at this interface. By default authorization needs
 * only the membership lookup and the user is fetched solely to match an email-bound invitation;
 * `requireUser` opts into a per-resolution user check. Validation, snapshots, mapped-assignment
 * checks, and invitation matching are shared with the Better Auth adapter through
 * `@rolebook/sharing`.
 */
export function createClerkIdentityAdapter(
	options: ClerkIdentityAdapterOptions,
): TenantIdentityAdapter {
	return createWorkspaceIdentityAdapter<ClerkUserRecord>({
		authorizationFactType: CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
		subjectType: options.subjectType,
		workspaceResourceType: options.workspaceResourceType,
		mapWorkspaceAssignments: options.mapWorkspaceAssignments,
		normalizeEmail: options.normalizeEmail,
		getMember: (input) => options.directory.getOrganizationMembership(input),
		getUser: (input) => options.directory.getUser(input),
		snapshotUser,
		verifiedEmail: verifiedPrimaryEmail,
		requireUser: options.requireUser,
	});
}

/**
 * Invoke this after validating a Clerk `organizationMembership.deleted` webhook and translating
 * it to its authoritative organization and user IDs. It is cleanup only: current membership is
 * still checked on every sharing operation.
 */
export function createClerkMemberRemovedHandler(input: {
	readonly onMemberRemoved: (event: ClerkMemberRemovedEvent) => void | Promise<void>;
}): (event: ClerkMemberRemovedEvent) => Promise<void> {
	return createWorkspaceMemberRemovedHandler({
		provider: "Clerk",
		onMemberRemoved: input.onMemberRemoved,
	});
}
