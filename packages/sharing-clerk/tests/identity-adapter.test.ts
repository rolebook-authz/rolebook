import { describe, expect, test } from "bun:test";
import {
	CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
	type ClerkEmailAddressRecord,
	type ClerkOrganizationMembershipRecord,
	type ClerkUserRecord,
	createClerkBackendDirectoryReader,
	createClerkIdentityAdapter,
	createClerkMemberRemovedHandler,
} from "../src/index.js";

function createDirectory() {
	const users = new Map<string, ClerkUserRecord>([
		[
			"owner",
			{
				id: "owner",
				primaryEmailAddressId: "email-owner",
				emailAddresses: [
					{
						id: "email-owner",
						emailAddress: "Owner@Example.com",
						verification: { status: "verified" },
					},
				],
			},
		],
		[
			"member",
			{
				id: "member",
				primaryEmailAddressId: "email-member",
				emailAddresses: [
					{
						id: "email-member",
						emailAddress: "member@example.com",
						verification: { status: "unverified" },
					},
				],
			},
		],
	]);
	const members = new Map<string, ClerkOrganizationMembershipRecord>([
		[
			"workspace-a:owner",
			{ id: "orgmem-a", organizationId: "workspace-a", userId: "owner", role: "org:admin" },
		],
		[
			"workspace-b:member",
			{ id: "orgmem-b", organizationId: "workspace-b", userId: "member", role: "org:member" },
		],
	]);
	return { users, members };
}

function adapter(
	directory = createDirectory(),
	mapWorkspaceAssignments?: NonNullable<
		Parameters<typeof createClerkIdentityAdapter>[0]["mapWorkspaceAssignments"]
	>,
) {
	return {
		directory,
		identity: createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership({ organizationId, userId }) {
					return directory.members.get(`${organizationId}:${userId}`);
				},
				async getUser({ userId }) {
					return directory.users.get(userId);
				},
			},
			...(mapWorkspaceAssignments ? { mapWorkspaceAssignments } : {}),
		}),
	};
}

describe("Clerk sharing identity adapter", () => {
	test("projects one exact Clerk v3 membership response through the backend reader", async () => {
		const requests: unknown[] = [];
		const directory = createClerkBackendDirectoryReader({
			organizations: {
				async getOrganizationMembershipList(input: unknown) {
					requests.push(input);
					return {
						data: [
							{
								id: "orgmem-a",
								organization: { id: "workspace-a" },
								publicUserData: { userId: "owner" },
								role: "org:admin",
							},
						],
					};
				},
			},
			users: {
				async getUser() {
					return {
						id: "owner",
						primaryEmailAddressId: "email-owner",
						emailAddresses: [
							{
								id: "email-owner",
								emailAddress: "owner@example.com",
								verification: { status: "verified" },
							},
						],
					};
				},
			},
		} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
		const member = await directory.getOrganizationMembership({
			organizationId: "workspace-a",
			userId: "owner",
		});
		expect(requests).toEqual([{ organizationId: "workspace-a", userId: ["owner"], limit: 2 }]);
		expect(member).toEqual({
			id: "orgmem-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:admin",
		});
		expect(Object.isFrozen(member)).toBe(true);
		const user = await directory.getUser({ userId: "owner" });
		expect(user).toEqual({
			id: "owner",
			primaryEmailAddressId: "email-owner",
			emailAddresses: [
				{
					id: "email-owner",
					emailAddress: "owner@example.com",
					verification: { status: "verified" },
				},
			],
		});
		expect(Object.isFrozen(user)).toBe(true);
		expect(Object.isFrozen(user?.emailAddresses)).toBe(true);
	});

	test("normalizes Clerk 404s to absence but propagates other backend failures", async () => {
		const notFound = Object.assign(new Error("not found"), { status: 404 });
		const membershipMissing = createClerkBackendDirectoryReader({
			organizations: {
				async getOrganizationMembershipList() {
					throw notFound;
				},
			},
			users: {
				async getUser() {
					throw new Error("not used");
				},
			},
		} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
		expect(
			await membershipMissing.getOrganizationMembership({
				organizationId: "workspace-a",
				userId: "owner",
			}),
		).toBeUndefined();

		const userMissing = createClerkBackendDirectoryReader({
			organizations: {
				async getOrganizationMembershipList() {
					throw new Error("not used");
				},
			},
			users: {
				async getUser() {
					throw notFound;
				},
			},
		} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
		expect(await userMissing.getUser({ userId: "owner" })).toBeUndefined();

		const failure = Object.assign(new Error("backend unavailable"), { status: 503 });
		const failing = createClerkBackendDirectoryReader({
			organizations: {
				async getOrganizationMembershipList() {
					throw failure;
				},
			},
			users: {
				async getUser() {
					throw failure;
				},
			},
		} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
		await expect(
			failing.getOrganizationMembership({ organizationId: "workspace-a", userId: "owner" }),
		).rejects.toBe(failure);
		await expect(failing.getUser({ userId: "owner" })).rejects.toBe(failure);
	});

	test("fails closed for absent, mismatched, or ambiguous Clerk membership results", async () => {
		for (const data of [
			[],
			[
				{
					id: "wrong-org",
					organization: { id: "workspace-b" },
					publicUserData: { userId: "owner" },
					role: "org:admin",
				},
			],
			[
				{
					id: "null-user",
					organization: { id: "workspace-a" },
					publicUserData: null,
					role: "org:admin",
				},
			],
			[
				{
					id: "first",
					organization: { id: "workspace-a" },
					publicUserData: { userId: "owner" },
					role: "org:admin",
				},
				{
					id: "second",
					organization: { id: "workspace-a" },
					publicUserData: { userId: "owner" },
					role: "org:admin",
				},
			],
			[
				{
					id: "expected",
					organization: { id: "workspace-a" },
					publicUserData: { userId: "owner" },
					role: "org:admin",
				},
				{
					id: "unexpected",
					organization: { id: "workspace-b" },
					publicUserData: { userId: "other" },
					role: "org:member",
				},
			],
		]) {
			const directory = createClerkBackendDirectoryReader({
				organizations: {
					async getOrganizationMembershipList() {
						return { data };
					},
				},
				users: {
					async getUser() {
						throw new Error("not used");
					},
				},
			} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
			expect(
				await directory.getOrganizationMembership({
					organizationId: "workspace-a",
					userId: "owner",
				}),
			).toBeUndefined();
		}
	});

	test("uses the explicit organization and never has an active-organization fallback", async () => {
		const { identity } = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-b",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.eligible).toBe(false);
	});

	test("does not fetch a user until exact membership is confirmed", async () => {
		let getUserCalls = 0;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					return undefined;
				},
				async getUser() {
					getUserCalls += 1;
					return undefined;
				},
			},
		});
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(false);
		expect(getUserCalls).toBe(0);
	});

	test("rejects wrong subject types without directory lookups", async () => {
		let membershipCalls = 0;
		let userCalls = 0;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					membershipCalls += 1;
					return undefined;
				},
				async getUser() {
					userCalls += 1;
					return undefined;
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "service", id: "owner" },
		});
		expect(principal.eligible).toBe(false);
		expect(membershipCalls).toBe(0);
		expect(userCalls).toBe(0);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "subject", subject: { type: "service", id: "owner" } },
			}),
		).toBe(false);
		expect(membershipCalls).toBe(0);
	});

	test("passes both organizationId and userId on every membership lookup", async () => {
		const directory = createDirectory();
		const lookups: Array<{ organizationId: string; userId: string }> = [];
		const rawLookups: unknown[] = [];
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership(input) {
					rawLookups.push(input);
					lookups.push({ ...input });
					return directory.members.get(`${input.organizationId}:${input.userId}`);
				},
				async getUser({ userId }) {
					return directory.users.get(userId);
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		await identity.matchesInvitationRecipient({
			tenantId: "workspace-a",
			principal,
			recipient: { type: "subject", subject: { type: "user", id: "owner" } },
		});
		expect(lookups).toEqual([
			{ organizationId: "workspace-a", userId: "owner" },
			{ organizationId: "workspace-a", userId: "owner" },
		]);
		expect(rawLookups.every((input) => Object.isFrozen(input))).toBe(true);
	});

	test("removed members become ineligible immediately", async () => {
		const { directory, identity } = adapter();
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(true);
		directory.members.delete("workspace-a:owner");
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(false);
	});

	test("fails closed for a mismatched membership, and for a mismatched user at email matching", async () => {
		const directory = createDirectory();
		directory.members.set("workspace-a:owner", {
			id: "orgmem-a",
			organizationId: "workspace-b",
			userId: "owner",
			role: "org:admin",
		});
		expect(
			(
				await adapter(directory).identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(false);
		directory.members.set("workspace-a:owner", {
			id: "orgmem-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:admin",
		});
		directory.users.set("owner", {
			id: "other-user",
			primaryEmailAddressId: "email-owner",
			emailAddresses: [
				{
					id: "email-owner",
					emailAddress: "owner@example.com",
					verification: { status: "verified" },
				},
			],
		});
		const { identity } = adapter(directory);
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		// Authorization needs only the exact membership; the user record is not consulted.
		expect(principal.eligible).toBe(true);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(false);
	});

	test("fails closed for empty or oversized membership IDs and roles", async () => {
		const directory = createDirectory();
		for (const member of [
			{ id: "", role: "org:admin" },
			{ id: "x".repeat(129), role: "org:admin" },
			{ id: "orgmem-a", role: "" },
			{ id: "orgmem-a", role: "x".repeat(129) },
		]) {
			directory.members.set("workspace-a:owner", {
				organizationId: "workspace-a",
				userId: "owner",
				...member,
			});
			expect(
				(
					await adapter(directory).identity.resolvePrincipal({
						tenantId: "workspace-a",
						subject: { type: "user", id: "owner" },
					})
				).eligible,
			).toBe(false);
		}
	});

	test("emits no Rolebook assignments unless mapping is explicit", async () => {
		const principal = await adapter().identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.assignments).toEqual([]);
		expect(principal.authorizationFacts).toBeUndefined();
	});

	test("an explicit empty mapper produces no authorization facts", async () => {
		const principal = await adapter(undefined, () => []).identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.assignments).toEqual([]);
		expect(principal.authorizationFacts).toBeUndefined();
	});

	test("maps roles only through the configured mapper and carries a transactional fact", async () => {
		const principal = await adapter(undefined, ({ tenantId, subject }) => [
			{
				subject,
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
			},
		]).identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.assignments).toHaveLength(1);
		expect(principal.authorizationFacts).toEqual([
			{
				type: CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
				values: { memberId: "orgmem-a", role: "org:admin" },
			},
		]);
	});

	test("observes a current Clerk role change in both mapping and the transaction fact", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory, ({ tenantId, subject, member }) => [
			{
				subject,
				role: member.role === "org:admin" ? "workspace_admin" : "workspace_member",
				scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
			},
		]);
		const before = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(before.assignments[0]?.role).toBe("workspace_admin");
		expect(before.authorizationFacts?.[0]?.values.role).toBe("org:admin");

		directory.members.set("workspace-a:owner", {
			id: "orgmem-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:member",
		});
		const after = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(after.assignments[0]?.role).toBe("workspace_member");
		expect(after.authorizationFacts?.[0]?.values.role).toBe("org:member");
	});

	test("captures a matching membership before the role mapper can mutate the directory record", async () => {
		const record = {
			id: "member-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:member",
		};
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					return record;
				},
				async getUser() {
					throw new Error("resolvePrincipal must not load the Clerk user");
				},
			},
			mapWorkspaceAssignments({ tenantId, subject, member }) {
				// A cache-backed reader can reuse the returned object while later callbacks run.
				record.id = "member-b";
				record.organizationId = "workspace-b";
				record.userId = "other-user";
				record.role = "org:admin";
				return [
					{
						subject,
						role: member.role === "org:admin" ? "workspace_admin" : "workspace_member",
						scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
					},
				];
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.eligible).toBe(true);
		expect(principal.assignments[0]?.role).toBe("workspace_member");
		expect(principal.authorizationFacts).toEqual([
			{
				type: CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
				values: { memberId: "member-a", role: "org:member" },
			},
		]);
	});

	test("authorizes from one membership lookup and loads the user only for email recipients", async () => {
		const directory = createDirectory();
		const calls = { memberships: 0, users: 0 };
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership({ organizationId, userId }) {
					calls.memberships += 1;
					return directory.members.get(`${organizationId}:${userId}`);
				},
				async getUser({ userId }) {
					calls.users += 1;
					return directory.users.get(userId);
				},
			},
			mapWorkspaceAssignments: ({ tenantId, subject }) => [
				{
					subject,
					role: "workspace_admin",
					scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
				},
			],
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.eligible).toBe(true);
		expect(principal.assignments).toHaveLength(1);
		expect(calls).toEqual({ memberships: 1, users: 0 });
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(true);
		expect(calls).toEqual({ memberships: 2, users: 0 });
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: " owner@example.COM " },
			}),
		).toBe(true);
		expect(calls).toEqual({ memberships: 3, users: 1 });
	});

	test("ROLEBOOK-102: a banned or locked Clerk user is ineligible under requireUser and never an invitation recipient", async () => {
		const directory = createDirectory();
		const owner = directory.users.get("owner") as ClerkUserRecord;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership({ organizationId, userId }) {
					return directory.members.get(`${organizationId}:${userId}`);
				},
				async getUser({ userId }) {
					return directory.users.get(userId);
				},
			},
			requireUser: true,
		});
		const resolve = () =>
			identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			});
		const eligible = await resolve();
		expect(eligible.eligible).toBe(true);
		for (const flags of [{ banned: true }, { locked: true }, { banned: true, locked: true }]) {
			directory.users.set("owner", { ...owner, ...flags });
			// The membership still exists in Clerk; the user check fails closed.
			expect((await resolve()).eligible).toBe(false);
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "workspace-a",
					principal: eligible,
					recipient: { type: "email", email: "owner@example.com" },
				}),
			).toBe(false);
		}
		// Explicit false, and a reader that omits the flags, assert neither.
		directory.users.set("owner", { ...owner, banned: false, locked: false });
		expect((await resolve()).eligible).toBe(true);
		directory.users.set("owner", owner);
		expect((await resolve()).eligible).toBe(true);

		// The backend reader reads Clerk's own flags: a banned user reads as absent.
		for (const flags of [
			{ banned: true, locked: false },
			{ banned: false, locked: true },
		]) {
			const reader = createClerkBackendDirectoryReader({
				organizations: {
					async getOrganizationMembershipList() {
						return { data: [] };
					},
				},
				users: {
					async getUser() {
						return { ...owner, ...flags };
					},
				},
			} as unknown as Parameters<typeof createClerkBackendDirectoryReader>[0]);
			expect(await reader.getUser({ userId: "owner" })).toBeUndefined();
		}
	});

	test("requireUser opts into a per-resolution check that the Clerk user still exists", async () => {
		const directory = createDirectory();
		let userCalls = 0;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership({ organizationId, userId }) {
					return directory.members.get(`${organizationId}:${userId}`);
				},
				async getUser({ userId }) {
					userCalls += 1;
					return directory.users.get(userId);
				},
			},
			requireUser: true,
		});
		const resolve = () =>
			identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			});
		const principal = await resolve();
		expect(principal.eligible).toBe(true);
		// The check adds no Clerk data to the principal; it only gates eligibility.
		expect(principal.attributes).toBeUndefined();
		expect(principal.subject).toEqual({ type: "user", id: "owner" });
		expect(userCalls).toBe(1);

		directory.users.set("owner", {
			id: "other-user",
			primaryEmailAddressId: null,
			emailAddresses: [],
		});
		expect((await resolve()).eligible).toBe(false);
		directory.users.delete("owner");
		expect((await resolve()).eligible).toBe(false);
		expect(userCalls).toBe(3);

		// The default keeps one directory call per resolution, so the same missing user is ignored.
		expect(
			(
				await adapter(directory).identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(true);
	});

	test("reads each membership field once and maps from the validated accessor snapshot", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0 };
		const values = {
			id: "member-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:member",
		};
		const member = Object.defineProperties(
			{},
			{
				id: { get: () => (++reads.id === 1 ? values.id : "changed") },
				organizationId: {
					get: () => (++reads.organizationId === 1 ? values.organizationId : "changed"),
				},
				userId: { get: () => (++reads.userId === 1 ? values.userId : "changed") },
				role: { get: () => (++reads.role === 1 ? values.role : "changed") },
			},
		) as ClerkOrganizationMembershipRecord;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					return member;
				},
				async getUser() {
					return { id: "owner", primaryEmailAddressId: null, emailAddresses: [] };
				},
			},
			mapWorkspaceAssignments({ member, subject, tenantId }) {
				return [
					{
						subject,
						role: member.role === values.role ? "workspace_member" : "workspace_admin",
						scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
					},
				];
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(reads).toEqual({ id: 1, organizationId: 1, userId: 1, role: 1 });
		expect(principal.assignments[0]?.role).toBe("workspace_member");
		expect(principal.authorizationFacts?.[0]?.values).toEqual({
			memberId: "member-a",
			role: "org:member",
		});
	});

	test("gives role mappers frozen minimal records and returns frozen copies", async () => {
		let mapperSubject: unknown;
		let mapperMember: unknown;
		const principal = await adapter(undefined, ({ tenantId, subject, member }) => {
			mapperSubject = subject;
			mapperMember = member;
			return [
				{
					subject,
					role: "workspace_admin",
					scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
				},
			];
		}).identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(mapperSubject).toEqual({ type: "user", id: "owner" });
		expect(mapperMember).toEqual({
			id: "orgmem-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "org:admin",
		});
		expect(Object.isFrozen(mapperSubject)).toBe(true);
		expect(Object.isFrozen(mapperMember)).toBe(true);
		expect(Object.isFrozen(principal)).toBe(true);
		expect(Object.isFrozen(principal.subject)).toBe(true);
		expect(Object.isFrozen(principal.tenantScope)).toBe(true);
		expect(Object.isFrozen(principal.assignments)).toBe(true);
		expect(Object.isFrozen(principal.assignments[0])).toBe(true);
		expect(Object.isFrozen(principal.assignments[0]?.scope)).toBe(true);
		expect(Object.isFrozen(principal.assignments[0]?.scope.resource)).toBe(true);
		expect(principal.authorizationFacts).toHaveLength(1);
		expect(Object.isFrozen(principal.authorizationFacts)).toBe(true);
		expect(Object.isFrozen(principal.authorizationFacts?.[0])).toBe(true);
		expect(Object.isFrozen(principal.authorizationFacts?.[0]?.subject)).toBe(true);
		expect(Object.isFrozen(principal.authorizationFacts?.[0]?.values)).toBe(true);
	});

	test("rejects mappings for another tenant or subject", async () => {
		const wrongTenant = adapter(undefined, ({ subject }) => [
			{
				subject,
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: "workspace-b" }, appliesTo: "self" },
			},
		]).identity;
		await expect(
			wrongTenant.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			}),
		).rejects.toThrow("explicit tenant");
		const wrongSubject = adapter(undefined, ({ tenantId }) => [
			{
				subject: { type: "user", id: "member" },
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
			},
		]).identity;
		await expect(
			wrongSubject.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			}),
		).rejects.toThrow("canonical subject");
	});

	test("rejects invalid appliesTo mappings and accepts descendants", async () => {
		const invalidAppliesTo = adapter(
			undefined,
			({ tenantId, subject }) =>
				[
					{
						subject,
						role: "workspace_admin",
						scope: {
							resource: { type: "workspace", id: tenantId },
							appliesTo: "everything",
						},
					},
				] as unknown as ReturnType<
					NonNullable<Parameters<typeof createClerkIdentityAdapter>[0]["mapWorkspaceAssignments"]>
				>,
		).identity;
		await expect(
			invalidAppliesTo.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			}),
		).rejects.toThrow("canonical subject");

		const descendants = await adapter(undefined, ({ tenantId, subject }) => [
			{
				subject,
				role: "workspace_admin",
				scope: {
					resource: { type: "workspace", id: tenantId },
					appliesTo: "descendants",
				},
			},
		]).identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(descendants.assignments[0]?.scope.appliesTo).toBe("descendants");
	});

	test("matches only a verified primary email, never a verified secondary email", async () => {
		const { directory, identity } = adapter();
		directory.users.set("owner", {
			id: "owner",
			primaryEmailAddressId: "primary-unverified",
			emailAddresses: [
				{
					id: "primary-unverified",
					emailAddress: "owner@example.com",
					verification: { status: "unverified" },
				},
				{
					id: "secondary-verified",
					emailAddress: "alternate@example.com",
					verification: { status: "verified" },
				},
			],
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.attributes).toBeUndefined();
		expect(principal.subject.attributes).toBeUndefined();
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "alternate@example.com" },
			}),
		).toBe(false);
	});

	test("copies email addresses by index, so an iterator cannot hide or invent entries", async () => {
		const { directory, identity } = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		const verified = {
			id: "email-owner",
			emailAddress: "owner@example.com",
			verification: { status: "verified" },
		};
		// A duplicate primary address must be rejected even when the iterator shows only one.
		const duplicates = [verified, { ...verified }];
		Object.defineProperty(duplicates, Symbol.iterator, {
			value: function* () {
				yield verified;
			},
		});
		// An iterator must not supply a verified primary address the array does not hold.
		const unverified = [{ ...verified, verification: { status: "unverified" } }];
		Object.defineProperty(unverified, Symbol.iterator, {
			value: function* () {
				yield verified;
			},
		});
		const iterableOnly = {
			*[Symbol.iterator]() {
				yield verified;
			},
		};
		for (const emailAddresses of [duplicates, unverified, iterableOnly]) {
			directory.users.set("owner", {
				id: "owner",
				primaryEmailAddressId: "email-owner",
				emailAddresses: emailAddresses as readonly ClerkEmailAddressRecord[],
			});
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "workspace-a",
					principal,
					recipient: { type: "email", email: "owner@example.com" },
				}),
			).toBe(false);
		}
	});

	test("rejects null, dangling, duplicate, and unverified primary emails", async () => {
		const { directory, identity } = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		for (const user of [
			{ id: "owner", primaryEmailAddressId: null, emailAddresses: [] },
			{ id: "owner", primaryEmailAddressId: "missing", emailAddresses: [] },
			{
				id: "owner",
				primaryEmailAddressId: "email-owner",
				emailAddresses: [
					{
						id: "email-owner",
						emailAddress: "owner@example.com",
						verification: { status: "unverified" },
					},
				],
			},
			{
				id: "owner",
				primaryEmailAddressId: "email-owner",
				emailAddresses: [
					{
						id: "email-owner",
						emailAddress: "owner@example.com",
						verification: { status: "verified" },
					},
					{
						id: "email-owner",
						emailAddress: "owner@example.com",
						verification: { status: "verified" },
					},
				],
			},
			{
				id: "owner",
				primaryEmailAddressId: "email-owner",
				emailAddresses: [
					{
						id: "email-owner",
						emailAddress: "owner@example.com",
						verification: null,
					},
				],
			},
		]) {
			directory.users.set("owner", user);
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "workspace-a",
					principal,
					recipient: { type: "email", email: "owner@example.com" },
				}),
			).toBe(false);
		}
	});

	test("rechecks the current verified primary email and membership at invitation acceptance", async () => {
		const { directory, identity } = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: " owner@example.COM " },
			}),
		).toBe(true);
		directory.users.set("owner", {
			id: "owner",
			primaryEmailAddressId: "email-owner",
			emailAddresses: [
				{
					id: "email-owner",
					emailAddress: "Owner@Example.com",
					verification: { status: "unverified" },
				},
			],
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(false);
		directory.members.delete("workspace-a:owner");
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
	});

	test("selects the primary email from one snapshot of the Clerk user record", async () => {
		let primaryReads = 0;
		const user = {
			id: "owner",
			// A cache-backed record may answer a later read with another address's ID.
			get primaryEmailAddressId() {
				primaryReads += 1;
				return primaryReads === 1 ? "primary-unverified" : "secondary-verified";
			},
			emailAddresses: [
				{
					id: "primary-unverified",
					emailAddress: "owner@example.com",
					verification: { status: "unverified" },
				},
				{
					id: "secondary-verified",
					emailAddress: "alternate@example.com",
					verification: { status: "verified" },
				},
			],
		} satisfies ClerkUserRecord;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership({ organizationId, userId }) {
					return createDirectory().members.get(`${organizationId}:${userId}`);
				},
				async getUser() {
					return user;
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "alternate@example.com" },
			}),
		).toBe(false);
		expect(primaryReads).toBe(1);
	});

	test("validates invitation membership from a single proxy snapshot", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0 };
		const member = new Proxy(
			{ id: "member-a", organizationId: "workspace-a", userId: "owner", role: "member" },
			{
				get(target, property, receiver) {
					if (typeof property === "string" && property in reads) {
						const key = property as keyof typeof reads;
						reads[key]++;
						return reads[key] === 1 ? Reflect.get(target, property, receiver) : "changed";
					}
					return Reflect.get(target, property, receiver);
				},
			},
		) as ClerkOrganizationMembershipRecord;
		const identity = createClerkIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					return member;
				},
				async getUser() {
					return { id: "owner", primaryEmailAddressId: null, emailAddresses: [] };
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		Object.keys(reads).forEach((key) => {
			reads[key as keyof typeof reads] = 0;
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(true);
		expect(reads).toEqual({ id: 1, organizationId: 1, userId: 1, role: 1 });
	});

	test("rejects a principal resolved for another tenant", async () => {
		const { directory, identity } = adapter();
		directory.members.set("workspace-b:owner", {
			id: "orgmem-owner-b",
			organizationId: "workspace-b",
			userId: "owner",
			role: "org:member",
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-b",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
	});

	test("member-removal cleanup receives an immutable canonical event", async () => {
		let received: unknown;
		const handler = createClerkMemberRemovedHandler({
			onMemberRemoved(event) {
				received = event;
			},
		});
		await handler({ organizationId: "workspace-a", userId: "owner" });
		expect(received).toEqual({ organizationId: "workspace-a", userId: "owner" });
		expect(Object.isFrozen(received)).toBe(true);
		await expect(handler({ organizationId: "", userId: "owner" })).rejects.toThrow(
			"organizationId",
		);
	});
});
