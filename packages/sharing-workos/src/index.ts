import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import type { TenantIdentityAdapter, WorkspaceMemberRecord } from "@rolebook/sharing";
import {
	createWorkspaceIdentityAdapter,
	createWorkspaceMemberRemovedHandler,
	validOpaqueId,
} from "@rolebook/sharing";
import type { WorkOS } from "@workos-inc/node";

/** WorkOS organization-membership lifecycle states. Only `active` makes a user a member. */
export type WorkOSOrganizationMembershipStatus = "active" | "inactive" | "pending";

/**
 * The authority-bearing subset of a WorkOS User Management OrganizationMembership, with the primary
 * role projected to its slug. `@workos-inc/node` v11/v12 records are projected to this shape by
 * `createWorkOSDirectoryReader`. Only the primary `role` is carried; additional `roles` entries
 * are deliberately ignored, so a role mapper and its authorization fact see exactly one slug.
 */
export interface WorkOSOrganizationMembershipRecord {
	readonly id: string;
	readonly organizationId: string;
	readonly userId: string;
	/** The primary WorkOS role slug, for example `admin` or `member`. */
	readonly role: string;
	readonly status: WorkOSOrganizationMembershipStatus;
}

/** The subset of a WorkOS User Management User exposed as principal metadata. */
export interface WorkOSUserRecord {
	readonly id: string;
	readonly email: string;
	readonly emailVerified: boolean;
}

/** Stable fact type understood by PostgreSQL role-fact fence configuration. */
export const WORKOS_ORGANIZATION_MEMBER_AUTHORIZATION_FACT =
	"rolebook.workos.organization-member.v1";

export interface WorkOSDirectoryReader {
	/**
	 * Must query WorkOS organization memberships with both organizationId and userId predicates.
	 * Do not derive organizationId from a session's organization.
	 */
	getOrganizationMembership(input: {
		readonly organizationId: string;
		readonly userId: string;
	}): Promise<WorkOSOrganizationMembershipRecord | undefined>;
	/** Must retrieve the WorkOS user identified by userId from an authoritative backend path. */
	getUser(input: { readonly userId: string }): Promise<WorkOSUserRecord | undefined>;
}

/** The `@workos-inc/node` v11/v12 client subset used by `createWorkOSDirectoryReader`. */
export type WorkOSDirectoryClient = Pick<WorkOS, "userManagement">;

/** The `@workos-inc/node` v11/v12 client subset used by `createWorkOSDirectoryGroupReader`. */
export type WorkOSDirectorySyncClient = Pick<WorkOS, "directorySync">;

/** WorkOS SDK errors expose an HTTP status, without requiring a runtime SDK error class. */
function isNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { readonly status?: unknown }).status === 404
	);
}

/**
 * Copy the authority-bearing subset of a membership, reading each property once, so the status
 * check and the record handed to the shared factory describe the same object.
 */
function snapshotMembership(record: unknown): WorkOSOrganizationMembershipRecord | undefined {
	if (!record || typeof record !== "object") return undefined;
	try {
		const { id, organizationId, userId, role, status } =
			record as WorkOSOrganizationMembershipRecord;
		return Object.freeze({ id, organizationId, userId, role, status });
	} catch {
		return undefined;
	}
}

function snapshotUser(user: WorkOSUserRecord): WorkOSUserRecord {
	// Read each directory-owned property once. The copy supplies principal attributes, so a
	// cache-backed record cannot answer the identity check and the metadata differently.
	const { id, email, emailVerified } = user;
	// A malformed email would reach application metadata unchecked; the factory treats a throw as a
	// missing user, so the principal fails closed instead.
	if (typeof email !== "string") throw new TypeError("WorkOS user email must be a string");
	return Object.freeze({ id, email, emailVerified: emailVerified === true });
}

/**
 * Create the narrow reader from a WorkOS Node SDK client. Membership list responses are never
 * trusted from their request alone: one exact organization/user match is required. The request
 * filters on `statuses: ["active"]` explicitly rather than relying on the API's default, and the
 * projected status is still checked by the adapter as defense in depth.
 */
export function createWorkOSDirectoryReader(client: WorkOSDirectoryClient): WorkOSDirectoryReader {
	return Object.freeze({
		async getOrganizationMembership({
			organizationId,
			userId,
		}: {
			readonly organizationId: string;
			readonly userId: string;
		}) {
			let response: Awaited<
				ReturnType<WorkOSDirectoryClient["userManagement"]["listOrganizationMemberships"]>
			>;
			try {
				response = await client.userManagement.listOrganizationMemberships({
					organizationId,
					userId,
					statuses: ["active"],
					limit: 2,
				});
			} catch (error) {
				if (isNotFoundError(error)) return undefined;
				throw error;
			}
			const data = response.data;
			// Index a real array rather than destructuring it, which would follow a custom iterator.
			if (!Array.isArray(data) || data.length !== 1) return undefined;
			const membership = data[0];
			if (!membership || typeof membership !== "object") return undefined;
			const {
				id,
				organizationId: membershipOrganizationId,
				userId: membershipUserId,
				role,
				status,
			} = membership;
			if (membershipOrganizationId !== organizationId || membershipUserId !== userId)
				return undefined;
			return Object.freeze({
				id,
				organizationId: membershipOrganizationId,
				userId: membershipUserId,
				role: role?.slug,
				status,
			});
		},
		async getUser({ userId }: { readonly userId: string }) {
			let user: Awaited<ReturnType<WorkOSDirectoryClient["userManagement"]["getUser"]>>;
			try {
				user = await client.userManagement.getUser(userId);
			} catch (error) {
				if (isNotFoundError(error)) return undefined;
				throw error;
			}
			// Project without validating: the adapter's snapshot validates, so a malformed record
			// becomes an ineligible principal rather than a lookup error. A non-object or unreadable
			// record is absence for the same reason, never a destructuring TypeError.
			if (!user || typeof user !== "object") return undefined;
			try {
				const { id, email, emailVerified } = user;
				return Object.freeze({ id, email, emailVerified });
			} catch {
				return undefined;
			}
		},
	});
}

export interface WorkOSIdentityAdapterOptions {
	readonly directory: WorkOSDirectoryReader;
	readonly subjectType?: string;
	readonly workspaceResourceType?: string;
	/**
	 * Explicitly map a WorkOS role slug to Rolebook workspace assignments. The default emits none,
	 * so organization membership never grants a private-resource permission by itself. The member's
	 * `role` is the WorkOS role slug of an `active` membership.
	 */
	readonly mapWorkspaceAssignments?: (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly member: WorkspaceMemberRecord;
	}) => readonly RoleAssignment[];
}

export interface WorkOSMemberRemovedEvent {
	readonly organizationId: string;
	readonly userId: string;
}

/**
 * Adapt WorkOS User Management users and organization memberships to Rolebook Sharing's identity
 * seam. The reader receives an explicit organizationId and userId for every membership lookup, and
 * only an `active` membership makes a user a member: `pending` and `inactive` memberships are
 * ineligible. Every resolution also loads the WorkOS user, which must still exist, and exposes its
 * email and emailVerified flag on `principal.attributes` as metadata, never as authorization facts.
 *
 * Email-bound invitations always fail closed. WorkOS is a remote directory, so its email and
 * verification state cannot be locked inside the sharing transaction; issue subject-bound
 * invitations instead. Validation, snapshots, mapped-assignment checks, and invitation matching are
 * shared with the other first-party adapters through `@rolebook/sharing`.
 */
export function createWorkOSIdentityAdapter(
	options: WorkOSIdentityAdapterOptions,
): TenantIdentityAdapter {
	const directory = options.directory;
	return createWorkspaceIdentityAdapter<WorkOSUserRecord>({
		authorizationFactType: WORKOS_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
		subjectType: options.subjectType,
		workspaceResourceType: options.workspaceResourceType,
		mapWorkspaceAssignments: options.mapWorkspaceAssignments,
		async getMember(input) {
			const member = snapshotMembership(await directory.getOrganizationMembership(input));
			if (member?.status !== "active") return undefined;
			const { id, organizationId, userId, role } = member;
			return Object.freeze({ id, organizationId, userId, role });
		},
		getUser: (input) => directory.getUser(input),
		snapshotUser,
		// No remote address is invitation authority: there is no transaction-local recipient fence.
		verifiedEmail: () => undefined,
		// The principal exposes profile metadata, so resolution loads the current user and requires it.
		requireUser: true,
		// Profile metadata is not fenced by the organization-member transaction fact, so it stays on
		// principal attributes and out of condition evaluation, as in the Better Auth adapter.
		principalAttributes: ({ user }) => ({
			email: user.email,
			emailVerified: user.emailVerified === true,
		}),
	});
}

/**
 * Invoke this after validating a WorkOS `organization_membership.deleted` event and translating it
 * to its authoritative organization and user IDs. It is cleanup only: current membership is still
 * checked on every sharing operation.
 */
export function createWorkOSMemberRemovedHandler(input: {
	readonly onMemberRemoved: (event: WorkOSMemberRemovedEvent) => void | Promise<void>;
}): (event: WorkOSMemberRemovedEvent) => Promise<void> {
	return createWorkspaceMemberRemovedHandler({
		provider: "WorkOS",
		onMemberRemoved: input.onMemberRemoved,
	});
}

/** Upper bound on directory groups returned for one user; a larger result fails closed. */
export const MAX_DIRECTORY_GROUPS = 100;

/** Upper bound on a directory group's display name. */
export const MAX_DIRECTORY_GROUP_NAME_LENGTH = 256;

/** The subset of a WorkOS Directory Sync group needed to scope it to one organization. */
export interface WorkOSDirectoryGroupRecord {
	readonly id: string;
	readonly directoryId: string;
	readonly organizationId: string | null;
	readonly name: string;
}

/** A user's Directory Sync group, scoped to the organization it was listed for. */
export interface DirectoryGroup {
	readonly id: string;
	readonly name: string;
}

export interface WorkOSDirectoryGroupReader {
	/**
	 * Must list the Directory Sync groups of the directory user identified by userId. Every
	 * returned record must carry its own organizationId and directoryId; the caller rejects a
	 * record from another organization and a listing that spans more than one directory.
	 */
	listDirectoryGroups(input: {
		readonly organizationId: string;
		readonly userId: string;
	}): Promise<readonly WorkOSDirectoryGroupRecord[]>;
}

/** WorkOS's maximum list page size; larger `limit` values are not honoured by the API. */
export const WORKOS_MAX_PAGE_SIZE = 100;

const INVALID_CONTINUATION = "Directory Sync group pagination returned an invalid continuation";

/**
 * WorkOS does not know the directory user whose groups were requested (a 404 on the first page).
 * The listing fails closed rather than reading as no groups: a stale directory-user mapping would
 * otherwise drop every group-carried membership and deny without a signal. The WorkOS error is
 * kept as `cause`.
 */
export class DirectoryUserNotFoundError extends Error {
	readonly code = "DIRECTORY_USER_NOT_FOUND" as const;

	constructor(options?: { readonly cause?: unknown }) {
		super("Directory Sync user not found", options);
		this.name = "DirectoryUserNotFoundError";
	}
}

/**
 * Create the group reader from a WorkOS Node SDK client. `userId` is the WorkOS Directory Sync
 * user ID (`directory_user_…`). Pages of at most `WORKOS_MAX_PAGE_SIZE` groups are requested, and
 * every `listMetadata.after` cursor is followed explicitly until the listing ends or holds more than
 * `MAX_DIRECTORY_GROUPS` groups. An oversized membership therefore reaches `listUserDirectoryGroups`
 * and fails its bound instead of being silently truncated at a page boundary. A repeated cursor, a
 * continuation after an empty page, an oversized page, or a 404 after the first page rejects. A 404
 * on the first page (an unknown directory user) rejects with `DirectoryUserNotFoundError`.
 */
export function createWorkOSDirectoryGroupReader(
	client: WorkOSDirectorySyncClient,
): WorkOSDirectoryGroupReader {
	return Object.freeze({
		// `organizationId` is not sent: GET /directory_groups has no organization filter. Scoping is
		// enforced afterwards by `listUserDirectoryGroups`, which checks every returned record.
		async listDirectoryGroups({
			userId,
		}: {
			readonly organizationId: string;
			readonly userId: string;
		}) {
			const groups: WorkOSDirectoryGroupRecord[] = [];
			const cursors = new Set<string>();
			let after: string | undefined;
			for (;;) {
				let response: Awaited<ReturnType<WorkOSDirectorySyncClient["directorySync"]["listGroups"]>>;
				try {
					response = await client.directorySync.listGroups({
						user: userId,
						limit: WORKOS_MAX_PAGE_SIZE,
						...(after === undefined ? {} : { after }),
					});
				} catch (error) {
					// An unknown directory user is not "no groups": its groups may carry denies, so the
					// listing fails closed with a typed error. A page vanishing mid-listing propagates.
					if (after === undefined && isNotFoundError(error))
						throw new DirectoryUserNotFoundError({ cause: error });
					throw error;
				}
				const page = response.data;
				// A missing listMetadata object is a malformed page, not the end of the listing.
				const metadata: unknown = response.listMetadata;
				if (!metadata || typeof metadata !== "object")
					throw new TypeError("Directory Sync group pages must carry a listMetadata object");
				const next = (metadata as { readonly after?: unknown }).after;
				if (!Array.isArray(page) || page.length > WORKOS_MAX_PAGE_SIZE)
					throw new TypeError("Directory Sync group pages must be bounded arrays");
				// Snapshot each record as its page arrives: a live client object must not change
				// between this page and the next request, or between the reader and the validation.
				for (let index = 0; index < page.length; index += 1)
					groups.push(snapshotGroup(page[index]));
				// Past the package bound the caller rejects anyway, so stop requesting pages.
				if (groups.length > MAX_DIRECTORY_GROUPS || next === null || next === undefined)
					return groups;
				if (typeof next !== "string" || next.length === 0 || cursors.has(next) || page.length === 0)
					throw new Error(INVALID_CONTINUATION);
				cursors.add(next);
				after = next;
			}
		},
	});
}

const GROUP_OUTSIDE_ORGANIZATION =
	"Directory group records must belong to the explicit organization";

function snapshotGroup(record: unknown): WorkOSDirectoryGroupRecord {
	if (!record || typeof record !== "object")
		throw new TypeError("Directory group records must be objects");
	try {
		const { id, directoryId, organizationId, name } = record as WorkOSDirectoryGroupRecord;
		return Object.freeze({ id, directoryId, organizationId, name });
	} catch {
		throw new TypeError("Directory group records must be readable");
	}
}

/**
 * List a directory user's Directory Sync groups within one organization, as a frozen, deduplicated
 * list of at most `MAX_DIRECTORY_GROUPS` `{ id, name }` entries. Each record is read once; a
 * malformed record, a record from another organization (or from a directory with no organization),
 * records from more than one directory, a duplicate ID with a different name, or an oversized
 * result rejects the whole call.
 *
 * This binds the listing to the organization, not to a person: any directory user ID in that
 * organization passes. The caller must establish that `userId` is the Directory Sync user of the
 * principal it has already resolved (for example from a mapping it stores when processing
 * Directory Sync events), and must never accept a directory user ID from the client.
 *
 * Directory Sync is eventually consistent: a group removal in the identity provider takes effect
 * only once WorkOS has processed the sync event, so group-derived access lags revocation.
 * Applications needing immediate revocation must not rely on directory groups alone.
 */
export async function listUserDirectoryGroups(input: {
	readonly directory: WorkOSDirectoryGroupReader;
	readonly organizationId: string;
	readonly userId: string;
}): Promise<readonly DirectoryGroup[]> {
	const { directory, organizationId, userId } = input;
	if (!validOpaqueId(organizationId) || !validOpaqueId(userId))
		throw new Error("Directory group listing requires bounded organizationId and userId");
	const records = await directory.listDirectoryGroups(Object.freeze({ organizationId, userId }));
	// Copy a real array by index. A custom iterator could otherwise hide or invent entries.
	if (!Array.isArray(records)) throw new TypeError("Directory group listings must be arrays");
	const length = records.length;
	if (length > MAX_DIRECTORY_GROUPS)
		throw new Error(`Directory group listings must contain at most ${MAX_DIRECTORY_GROUPS} groups`);
	const byId = new Map<string, DirectoryGroup>();
	let listingDirectoryId: string | undefined;
	for (let index = 0; index < length; index += 1) {
		const {
			id,
			directoryId,
			organizationId: groupOrganizationId,
			name,
		} = snapshotGroup(records[index]);
		if (groupOrganizationId !== organizationId) throw new Error(GROUP_OUTSIDE_ORGANIZATION);
		// A directory user belongs to exactly one directory, so its groups must too.
		if (!validOpaqueId(directoryId) || (listingDirectoryId ?? directoryId) !== directoryId)
			throw new Error("Directory group records must all belong to one directory");
		listingDirectoryId = directoryId;
		if (
			!validOpaqueId(id) ||
			typeof name !== "string" ||
			name.length === 0 ||
			name.length > MAX_DIRECTORY_GROUP_NAME_LENGTH
		)
			throw new TypeError("Directory group records require a bounded id and name");
		const existing = byId.get(id);
		if (existing) {
			if (existing.name !== name)
				throw new Error("Directory group records must not disagree about a group's name");
			continue;
		}
		byId.set(id, Object.freeze({ id, name }));
	}
	return Object.freeze([...byId.values()]);
}
