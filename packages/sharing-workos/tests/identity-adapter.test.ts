import { describe, expect, test } from "bun:test";
import {
	createWorkOSDirectoryGroupReader,
	createWorkOSDirectoryReader,
	createWorkOSIdentityAdapter,
	createWorkOSMemberRemovedHandler,
	DirectoryUserNotFoundError,
	listUserDirectoryGroups,
	MAX_DIRECTORY_GROUP_NAME_LENGTH,
	MAX_DIRECTORY_GROUPS,
	WORKOS_MAX_PAGE_SIZE,
	WORKOS_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
	type WorkOSDirectoryGroupRecord,
	type WorkOSOrganizationMembershipRecord,
	type WorkOSUserRecord,
} from "../src/index.js";

type MembershipClient = Parameters<typeof createWorkOSDirectoryReader>[0];
type GroupClient = Parameters<typeof createWorkOSDirectoryGroupReader>[0];
type Mapper = NonNullable<
	Parameters<typeof createWorkOSIdentityAdapter>[0]["mapWorkspaceAssignments"]
>;

function createDirectory() {
	const users = new Map<string, WorkOSUserRecord>([
		["owner", { id: "owner", email: "Owner@Example.com", emailVerified: true }],
		["member", { id: "member", email: "member@example.com", emailVerified: false }],
	]);
	const members = new Map<string, WorkOSOrganizationMembershipRecord>([
		[
			"org-a:owner",
			{ id: "om-a", organizationId: "org-a", userId: "owner", role: "admin", status: "active" },
		],
		[
			"org-b:member",
			{ id: "om-b", organizationId: "org-b", userId: "member", role: "member", status: "active" },
		],
	]);
	return { users, members };
}

function adapter(directory = createDirectory(), mapWorkspaceAssignments?: Mapper) {
	return {
		directory,
		identity: createWorkOSIdentityAdapter({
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

const adminMapper: Mapper = ({ tenantId, subject }) => [
	{
		subject,
		role: "workspace_admin",
		scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
	},
];

function resolveOwner(identity: ReturnType<typeof adapter>["identity"], tenantId = "org-a") {
	return identity.resolvePrincipal({ tenantId, subject: { type: "user", id: "owner" } });
}

function membershipClient(data: unknown[], requests: unknown[] = []): MembershipClient {
	return {
		userManagement: {
			async listOrganizationMemberships(input: unknown) {
				requests.push(input);
				return { data };
			},
			async getUser() {
				throw new Error("not used");
			},
		},
	} as unknown as MembershipClient;
}

describe("WorkOS SDK directory reader", () => {
	test("projects one exact WorkOS v11 membership response with its role slug and status", async () => {
		const requests: unknown[] = [];
		const directory = createWorkOSDirectoryReader({
			userManagement: {
				async listOrganizationMemberships(input: unknown) {
					requests.push(input);
					return {
						data: [
							{
								object: "organization_membership",
								id: "om-a",
								organizationId: "org-a",
								userId: "owner",
								status: "active",
								role: { slug: "admin" },
								directoryManaged: false,
							},
						],
					};
				},
				async getUser(userId: string) {
					return {
						object: "user",
						id: userId,
						email: "owner@example.com",
						emailVerified: true,
						name: "Owner",
					};
				},
			},
		} as unknown as MembershipClient);
		const member = await directory.getOrganizationMembership({
			organizationId: "org-a",
			userId: "owner",
		});
		expect(requests).toEqual([
			{ organizationId: "org-a", userId: "owner", statuses: ["active"], limit: 2 },
		]);
		expect(member).toEqual({
			id: "om-a",
			organizationId: "org-a",
			userId: "owner",
			role: "admin",
			status: "active",
		});
		expect(Object.isFrozen(member)).toBe(true);
		const user = await directory.getUser({ userId: "owner" });
		expect(user).toEqual({ id: "owner", email: "owner@example.com", emailVerified: true });
		expect(Object.isFrozen(user)).toBe(true);
	});

	test("a non-object WorkOS user record yields an ineligible principal, not a lookup error", async () => {
		const unreadable = Object.defineProperty({}, "id", {
			get() {
				throw new Error("unreadable");
			},
		});
		for (const record of [null, "owner", 42, unreadable]) {
			const directory = createWorkOSDirectoryReader({
				userManagement: {
					async listOrganizationMemberships() {
						return {
							data: [
								{
									id: "om-a",
									organizationId: "org-a",
									userId: "owner",
									status: "active",
									role: { slug: "admin" },
								},
							],
						};
					},
					async getUser() {
						return record;
					},
				},
			} as unknown as MembershipClient);
			await expect(directory.getUser({ userId: "owner" })).resolves.toBeUndefined();
			const principal = await createWorkOSIdentityAdapter({ directory }).resolvePrincipal({
				tenantId: "org-a",
				subject: { type: "user", id: "owner" },
			});
			expect(principal.eligible).toBe(false);
		}
	});

	test("does not accept a normalizeEmail option, since email invitations always fail closed", () => {
		const directory = createWorkOSDirectoryReader({} as unknown as MembershipClient);
		// @ts-expect-error normalizeEmail was removed: no email is ever invitation authority here.
		createWorkOSIdentityAdapter({ directory, normalizeEmail: (email: string) => email });
	});

	test("normalizes WorkOS 404s to absence but propagates other failures", async () => {
		const notFound = Object.assign(new Error("not found"), { status: 404 });
		const failure = Object.assign(new Error("unavailable"), { status: 503 });
		const failingWith = (error: Error) =>
			createWorkOSDirectoryReader({
				userManagement: {
					async listOrganizationMemberships() {
						throw error;
					},
					async getUser() {
						throw error;
					},
				},
			} as unknown as MembershipClient);
		const missing = failingWith(notFound);
		expect(
			await missing.getOrganizationMembership({ organizationId: "org-a", userId: "owner" }),
		).toBeUndefined();
		expect(await missing.getUser({ userId: "owner" })).toBeUndefined();
		const failing = failingWith(failure);
		await expect(
			failing.getOrganizationMembership({ organizationId: "org-a", userId: "owner" }),
		).rejects.toBe(failure);
		await expect(failing.getUser({ userId: "owner" })).rejects.toBe(failure);
	});

	test("the SDK reader reads each membership field once and never follows an array iterator", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0, status: 0, slug: 0 };
		const counted = <T extends object>(target: T, keys: readonly (keyof typeof reads)[]) =>
			new Proxy(target, {
				get(object, property, receiver) {
					if (typeof property === "string" && (keys as readonly string[]).includes(property)) {
						const key = property as keyof typeof reads;
						reads[key] += 1;
						if (reads[key] > 1) return key === "status" ? "inactive" : "changed";
					}
					return Reflect.get(object, property, receiver);
				},
			});
		const record = counted(
			{
				id: "om-a",
				organizationId: "org-a",
				userId: "owner",
				status: "active",
				role: counted({ slug: "admin" }, ["slug"]),
			},
			["id", "organizationId", "userId", "role", "status"],
		);
		const data = [record];
		// An iterator must not be able to substitute a different membership.
		Object.defineProperty(data, Symbol.iterator, {
			value: function* () {
				yield { ...record, organizationId: "org-b" };
			},
		});
		const reader = createWorkOSDirectoryReader(membershipClient(data));
		expect(
			await reader.getOrganizationMembership({ organizationId: "org-a", userId: "owner" }),
		).toEqual({
			id: "om-a",
			organizationId: "org-a",
			userId: "owner",
			role: "admin",
			status: "active",
		});
		expect(reads).toEqual({ id: 1, organizationId: 1, userId: 1, role: 1, status: 1, slug: 1 });
		for (const malformed of [{ length: 1, 0: record }, [null], ["om-a"]]) {
			const directory = createWorkOSDirectoryReader(
				membershipClient(malformed as unknown as unknown[]),
			);
			expect(
				await directory.getOrganizationMembership({ organizationId: "org-a", userId: "owner" }),
			).toBeUndefined();
		}
	});

	test("fails closed for absent, mismatched, or ambiguous membership results", async () => {
		const exact = {
			id: "om-a",
			organizationId: "org-a",
			userId: "owner",
			status: "active",
			role: { slug: "admin" },
		};
		for (const data of [
			[],
			[undefined],
			[{ ...exact, organizationId: "org-b" }],
			[{ ...exact, userId: "other" }],
			[exact, { ...exact, id: "om-duplicate" }],
		]) {
			const directory = createWorkOSDirectoryReader(membershipClient(data));
			expect(
				await directory.getOrganizationMembership({ organizationId: "org-a", userId: "owner" }),
			).toBeUndefined();
		}
	});

	test("a membership without a role slug never becomes eligible", async () => {
		const reader = createWorkOSDirectoryReader(
			membershipClient([
				{ id: "om-a", organizationId: "org-a", userId: "owner", status: "active" },
			]),
		);
		const identity = createWorkOSIdentityAdapter({
			directory: {
				getOrganizationMembership: (input) => reader.getOrganizationMembership(input),
				async getUser() {
					return { id: "owner", email: "owner@example.com", emailVerified: true };
				},
			},
		});
		expect((await resolveOwner(identity)).eligible).toBe(false);
	});
});

describe("WorkOS sharing identity adapter", () => {
	test("uses the explicit organization and never has a session-organization fallback", async () => {
		expect((await resolveOwner(adapter().identity, "org-b")).eligible).toBe(false);
	});

	test("treats only active memberships as members", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory);
		expect((await resolveOwner(identity)).eligible).toBe(true);
		for (const status of ["pending", "inactive", "ACTIVE", "", undefined]) {
			directory.members.set("org-a:owner", {
				id: "om-a",
				organizationId: "org-a",
				userId: "owner",
				role: "admin",
				status: status as WorkOSOrganizationMembershipRecord["status"],
			});
			expect((await resolveOwner(identity)).eligible).toBe(false);
		}
	});

	test("an inactive membership cannot accept a subject-bound invitation", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory);
		const principal = await resolveOwner(identity);
		const owner = directory.members.get("org-a:owner");
		if (!owner) throw new Error("fixture");
		directory.members.set("org-a:owner", { ...owner, status: "inactive" });
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "org-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
	});

	test("rejects mismatched organization or user identifiers on the returned record", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory);
		for (const mismatch of [{ organizationId: "org-b" }, { userId: "member" }]) {
			directory.members.set("org-a:owner", {
				id: "om-a",
				organizationId: "org-a",
				userId: "owner",
				role: "admin",
				status: "active",
				...mismatch,
			});
			expect((await resolveOwner(identity)).eligible).toBe(false);
		}
	});

	test("fails closed for empty or oversized membership IDs and roles", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory);
		for (const member of [
			{ id: "", role: "admin" },
			{ id: "x".repeat(129), role: "admin" },
			{ id: "om-a", role: "" },
			{ id: "om-a", role: "x".repeat(129) },
		]) {
			directory.members.set("org-a:owner", {
				organizationId: "org-a",
				userId: "owner",
				status: "active",
				...member,
			});
			expect((await resolveOwner(identity)).eligible).toBe(false);
		}
	});

	test("fails closed for non-object and throwing membership records", async () => {
		for (const record of [
			null,
			"om-a",
			Object.defineProperty({}, "id", {
				get() {
					throw new Error("cache unavailable");
				},
				enumerable: true,
			}),
		]) {
			const identity = createWorkOSIdentityAdapter({
				directory: {
					async getOrganizationMembership() {
						return record as unknown as WorkOSOrganizationMembershipRecord;
					},
					async getUser() {
						return { id: "owner", email: "owner@example.com", emailVerified: true };
					},
				},
			});
			expect((await resolveOwner(identity)).eligible).toBe(false);
		}
	});

	test("reads each membership field once, including status", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0, status: 0 };
		const values = {
			id: "om-a",
			organizationId: "org-a",
			userId: "owner",
			role: "member",
			status: "active",
		};
		const member = new Proxy(values, {
			get(target, property, receiver) {
				if (typeof property === "string" && property in reads) {
					const key = property as keyof typeof reads;
					reads[key] += 1;
					// A cache-backed record might answer a second read differently.
					if (reads[key] > 1) return key === "status" ? "inactive" : "changed";
				}
				return Reflect.get(target, property, receiver);
			},
		}) as WorkOSOrganizationMembershipRecord;
		const identity = createWorkOSIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					return member;
				},
				async getUser() {
					return { id: "owner", email: "owner@example.com", emailVerified: true };
				},
			},
			mapWorkspaceAssignments: ({ tenantId, subject, member }) => [
				{
					subject,
					role: member.role === "member" ? "workspace_member" : "workspace_admin",
					scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
				},
			],
		});
		const principal = await resolveOwner(identity);
		expect(reads).toEqual({ id: 1, organizationId: 1, userId: 1, role: 1, status: 1 });
		expect(principal.eligible).toBe(true);
		expect(principal.assignments[0]?.role).toBe("workspace_member");
		expect(principal.authorizationFacts?.[0]?.values).toEqual({ memberId: "om-a", role: "member" });
	});

	test("passes both organizationId and userId on every membership lookup", async () => {
		const directory = createDirectory();
		const lookups: unknown[] = [];
		const identity = createWorkOSIdentityAdapter({
			directory: {
				async getOrganizationMembership(input) {
					lookups.push(input);
					return directory.members.get(`${input.organizationId}:${input.userId}`);
				},
				async getUser({ userId }) {
					return directory.users.get(userId);
				},
			},
		});
		const principal = await resolveOwner(identity);
		await identity.matchesInvitationRecipient({
			tenantId: "org-a",
			principal,
			recipient: { type: "subject", subject: { type: "user", id: "owner" } },
		});
		expect(lookups).toEqual([
			{ organizationId: "org-a", userId: "owner" },
			{ organizationId: "org-a", userId: "owner" },
		]);
		expect(lookups.every((input) => Object.isFrozen(input))).toBe(true);
	});

	test("rejects wrong subject types without directory lookups", async () => {
		const calls = { memberships: 0, users: 0 };
		const identity = createWorkOSIdentityAdapter({
			directory: {
				async getOrganizationMembership() {
					calls.memberships += 1;
					return undefined;
				},
				async getUser() {
					calls.users += 1;
					return undefined;
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "org-a",
			subject: { type: "service", id: "owner" },
		});
		expect(principal.eligible).toBe(false);
		expect(calls).toEqual({ memberships: 0, users: 0 });
	});

	test("removed members become ineligible immediately", async () => {
		const { directory, identity } = adapter();
		expect((await resolveOwner(identity)).eligible).toBe(true);
		directory.members.delete("org-a:owner");
		expect((await resolveOwner(identity)).eligible).toBe(false);
	});

	test("a user record with a non-string email fails closed instead of reaching attributes", async () => {
		const { directory, identity } = adapter();
		for (const email of [undefined, null, 7, { address: "owner@example.com" }]) {
			directory.users.set("owner", {
				id: "owner",
				email: email as unknown as string,
				emailVerified: true,
			});
			const principal = await resolveOwner(identity);
			expect(principal.eligible).toBe(false);
			expect(principal.attributes).toBeUndefined();
		}
		// Through the SDK reader the malformed user is projected unvalidated, then fails closed in the
		// adapter's snapshot rather than surfacing as a lookup error.
		const sdkReader = createWorkOSDirectoryReader({
			userManagement: {
				async listOrganizationMemberships() {
					return {
						data: [
							{
								id: "om-a",
								organizationId: "org-a",
								userId: "owner",
								status: "active",
								role: { slug: "admin" },
							},
						],
					};
				},
				async getUser() {
					return { id: "owner", email: null, emailVerified: true };
				},
			},
		} as unknown as MembershipClient);
		const viaSdk = await resolveOwner(createWorkOSIdentityAdapter({ directory: sdkReader }));
		expect(viaSdk.eligible).toBe(false);
	});

	test("requires the WorkOS user to still exist with the requested ID", async () => {
		const { directory, identity } = adapter();
		directory.users.set("owner", { id: "other", email: "owner@example.com", emailVerified: true });
		expect((await resolveOwner(identity)).eligible).toBe(false);
		directory.users.delete("owner");
		expect((await resolveOwner(identity)).eligible).toBe(false);
	});

	test("exposes email and emailVerified as frozen principal attributes, not on the subject", async () => {
		const { directory, identity } = adapter();
		const principal = await resolveOwner(identity);
		expect(principal.attributes).toEqual({ email: "Owner@Example.com", emailVerified: true });
		expect(Object.isFrozen(principal.attributes)).toBe(true);
		expect(principal.subject).toEqual({ type: "user", id: "owner" });
		directory.users.set("owner", {
			id: "owner",
			email: "owner@example.com",
			emailVerified: "yes" as unknown as boolean,
		});
		expect((await resolveOwner(identity)).attributes).toEqual({
			email: "owner@example.com",
			emailVerified: false,
		});
	});

	test("emits no Rolebook assignments unless mapping is explicit", async () => {
		const principal = await resolveOwner(adapter().identity);
		expect(principal.assignments).toEqual([]);
		expect(principal.authorizationFacts).toBeUndefined();
	});

	test("maps the WorkOS role slug only through the mapper and carries a transactional fact", async () => {
		let mapped: unknown;
		const principal = await resolveOwner(
			adapter(undefined, (input) => {
				mapped = input.member;
				return adminMapper(input);
			}).identity,
		);
		expect(mapped).toEqual({ id: "om-a", organizationId: "org-a", userId: "owner", role: "admin" });
		expect(Object.isFrozen(mapped)).toBe(true);
		expect(principal.assignments).toHaveLength(1);
		expect(principal.authorizationFacts).toEqual([
			{
				type: WORKOS_ORGANIZATION_MEMBER_AUTHORIZATION_FACT,
				tenantId: "org-a",
				subject: { type: "user", id: "owner" },
				values: { memberId: "om-a", role: "admin" },
			},
		]);
	});

	test("observes a current WorkOS role change in both mapping and the transaction fact", async () => {
		const directory = createDirectory();
		const { identity } = adapter(directory, ({ tenantId, subject, member }) => [
			{
				subject,
				role: member.role === "admin" ? "workspace_admin" : "workspace_member",
				scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
			},
		]);
		expect((await resolveOwner(identity)).assignments[0]?.role).toBe("workspace_admin");
		directory.members.set("org-a:owner", {
			id: "om-a",
			organizationId: "org-a",
			userId: "owner",
			role: "member",
			status: "active",
		});
		const after = await resolveOwner(identity);
		expect(after.assignments[0]?.role).toBe("workspace_member");
		expect(after.authorizationFacts?.[0]?.values.role).toBe("member");
	});

	test("rejects mappings for another tenant or subject", async () => {
		await expect(
			resolveOwner(
				adapter(undefined, ({ subject }) => [
					{
						subject,
						role: "workspace_admin",
						scope: { resource: { type: "workspace", id: "org-b" }, appliesTo: "self" },
					},
				]).identity,
			),
		).rejects.toThrow("explicit tenant");
		await expect(
			resolveOwner(
				adapter(undefined, ({ tenantId }) => [
					{
						subject: { type: "user", id: "member" },
						role: "workspace_admin",
						scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
					},
				]).identity,
			),
		).rejects.toThrow("canonical subject");
	});

	test("accepts a subject-bound invitation for the current active member", async () => {
		const { directory, identity } = adapter();
		const principal = await resolveOwner(identity);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "org-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(true);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "org-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "member" } },
			}),
		).toBe(false);
		directory.members.delete("org-a:owner");
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "org-a",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
	});

	test("email-bound invitations fail closed even for a verified matching address", async () => {
		const { identity } = adapter();
		const principal = await resolveOwner(identity);
		expect(principal.attributes?.emailVerified).toBe(true);
		for (const email of ["Owner@Example.com", " owner@example.COM "]) {
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "org-a",
					principal,
					recipient: { type: "email", email },
				}),
			).toBe(false);
		}
	});

	test("rejects a principal resolved for another tenant", async () => {
		const { directory, identity } = adapter();
		directory.members.set("org-b:owner", {
			id: "om-owner-b",
			organizationId: "org-b",
			userId: "owner",
			role: "member",
			status: "active",
		});
		const principal = await resolveOwner(identity);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "org-b",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
	});

	test("member-removal cleanup receives an immutable canonical event", async () => {
		let received: unknown;
		const handler = createWorkOSMemberRemovedHandler({
			onMemberRemoved(event) {
				received = event;
			},
		});
		await handler({ organizationId: "org-a", userId: "owner" });
		expect(received).toEqual({ organizationId: "org-a", userId: "owner" });
		expect(Object.isFrozen(received)).toBe(true);
		await expect(handler({ organizationId: "", userId: "owner" })).rejects.toThrow("WorkOS");
	});
});

function groupReader(records: unknown, calls: unknown[] = []) {
	return {
		async listDirectoryGroups(input: { readonly organizationId: string; readonly userId: string }) {
			calls.push(input);
			return records as readonly WorkOSDirectoryGroupRecord[];
		},
	};
}

function group(
	id: string,
	name = `Group ${id}`,
	organizationId: string | null = "org-a",
	directoryId = "directory_1",
) {
	return { id, name, organizationId, directoryId };
}

function sdkGroup(id: string) {
	return {
		id,
		idpId: `idp-${id}`,
		directoryId: "directory_1",
		organizationId: "org-a",
		name: `Group ${id}`,
	};
}

function sdkGroups(from: number, to: number) {
	return Array.from({ length: to - from }, (_, index) => sdkGroup(`g${from + index}`));
}

function pagedGroupClient(pages: ReadonlyArray<{ data: unknown; after: unknown }>) {
	const requests: unknown[] = [];
	const reader = createWorkOSDirectoryGroupReader({
		directorySync: {
			async listGroups(input: unknown) {
				const page = pages[requests.length];
				requests.push(input);
				if (!page) throw new Error("unexpected page request");
				return { data: page.data, listMetadata: { before: null, after: page.after } };
			},
		},
	} as unknown as GroupClient);
	return { requests, reader };
}

describe("WorkOS Directory Sync groups", () => {
	test("treats a page without a listMetadata object as malformed, not as the last page", async () => {
		for (const listMetadata of [undefined, null, "after"]) {
			const reader = createWorkOSDirectoryGroupReader({
				directorySync: {
					async listGroups() {
						return { data: [sdkGroup("g1")], listMetadata };
					},
				},
			} as unknown as GroupClient);
			await expect(
				listUserDirectoryGroups({
					directory: reader,
					organizationId: "org-a",
					userId: "directory_user_1",
				}),
			).rejects.toThrow("listMetadata");
		}
	});

	test("snapshots each page's records as they arrive, before the next page is requested", async () => {
		const first = sdkGroup("g1");
		let calls = 0;
		const reader = createWorkOSDirectoryGroupReader({
			directorySync: {
				async listGroups() {
					calls += 1;
					if (calls === 1) return { data: [first], listMetadata: { after: "cursor-1" } };
					// A live client object mutated while the next page is fetched.
					first.organizationId = "org-b";
					first.name = "Renamed";
					return { data: [sdkGroup("g2")], listMetadata: { after: null } };
				},
			},
		} as unknown as GroupClient);
		await expect(
			listUserDirectoryGroups({
				directory: reader,
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).resolves.toEqual([
			{ id: "g1", name: "Group g1" },
			{ id: "g2", name: "Group g2" },
		]);
	});

	test("returns a frozen, deduplicated list scoped to the explicit organization", async () => {
		const calls: unknown[] = [];
		const groups = await listUserDirectoryGroups({
			directory: groupReader(
				[group("g1", "Engineering"), group("g2", "Design"), group("g1", "Engineering")],
				calls,
			),
			organizationId: "org-a",
			userId: "directory_user_1",
		});
		expect(groups).toEqual([
			{ id: "g1", name: "Engineering" },
			{ id: "g2", name: "Design" },
		]);
		expect(Object.isFrozen(groups)).toBe(true);
		expect(groups.every((entry) => Object.isFrozen(entry))).toBe(true);
		expect(calls).toEqual([{ organizationId: "org-a", userId: "directory_user_1" }]);
		expect(Object.isFrozen(calls[0])).toBe(true);
	});

	test("fails closed when any record belongs to another or no organization", async () => {
		for (const outsider of [group("g2", "Other", "org-b"), group("g3", "Unattached", null)]) {
			await expect(
				listUserDirectoryGroups({
					directory: groupReader([group("g1"), outsider]),
					organizationId: "org-a",
					userId: "directory_user_1",
				}),
			).rejects.toThrow("explicit organization");
		}
	});

	test("enforces the group bound before reading any record", async () => {
		const exact = Array.from({ length: MAX_DIRECTORY_GROUPS }, (_, index) => group(`g${index}`));
		expect(
			await listUserDirectoryGroups({
				directory: groupReader(exact),
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).toHaveLength(MAX_DIRECTORY_GROUPS);
		await expect(
			listUserDirectoryGroups({
				directory: groupReader([...exact, group("overflow")]),
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).rejects.toThrow(`at most ${MAX_DIRECTORY_GROUPS}`);
	});

	test("rejects malformed records, conflicting duplicates, and non-array listings", async () => {
		const throwing = Object.defineProperty({}, "id", {
			get() {
				throw new Error("cache unavailable");
			},
			enumerable: true,
		});
		const iteratorOnly = {
			*[Symbol.iterator]() {
				yield group("g1");
			},
		};
		for (const [records, message] of [
			[[null], "objects"],
			[[throwing], "readable"],
			[[group("")], "bounded id and name"],
			[[group("x".repeat(129))], "bounded id and name"],
			[[group("g1", "")], "bounded id and name"],
			[[group("g1", "x".repeat(MAX_DIRECTORY_GROUP_NAME_LENGTH + 1))], "bounded id and name"],
			[[{ ...group("g1"), name: 7 }], "bounded id and name"],
			[[group("g1", "A"), group("g1", "B")], "disagree"],
			[iteratorOnly, "arrays"],
			[[group("g1"), group("g2", "Group g2", "org-a", "directory_2")], "one directory"],
			[[{ id: "g1", name: "Group g1", organizationId: "org-a" }], "one directory"],
		] as const) {
			await expect(
				listUserDirectoryGroups({
					directory: groupReader(records),
					organizationId: "org-a",
					userId: "directory_user_1",
				}),
			).rejects.toThrow(message);
		}
	});

	test("reads each group field once", async () => {
		const reads = { id: 0, name: 0, organizationId: 0 };
		const record = new Proxy(group("g1", "Engineering"), {
			get(target, property, receiver) {
				if (typeof property === "string" && property in reads) {
					const key = property as keyof typeof reads;
					reads[key] += 1;
					if (reads[key] > 1) return key === "organizationId" ? "org-b" : "changed";
				}
				return Reflect.get(target, property, receiver);
			},
		});
		expect(
			await listUserDirectoryGroups({
				directory: groupReader([record]),
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).toEqual([{ id: "g1", name: "Engineering" }]);
		expect(reads).toEqual({ id: 1, name: 1, organizationId: 1 });
	});

	test("rejects unbounded identifiers without calling the reader", async () => {
		const calls: unknown[] = [];
		for (const input of [
			{ organizationId: "", userId: "directory_user_1" },
			{ organizationId: "org-a", userId: "x".repeat(129) },
		]) {
			await expect(
				listUserDirectoryGroups({ directory: groupReader([], calls), ...input }),
			).rejects.toThrow("bounded organizationId and userId");
		}
		expect(calls).toEqual([]);
	});

	test("the SDK group reader never requests more than the WorkOS page maximum", async () => {
		expect(WORKOS_MAX_PAGE_SIZE).toBe(100);
		const { requests, reader } = pagedGroupClient([
			{ data: [sdkGroup("g1")], after: "cursor-1" },
			{ data: [sdkGroup("g2")], after: null },
		]);
		expect(
			await listUserDirectoryGroups({
				directory: reader,
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).toEqual([
			{ id: "g1", name: "Group g1" },
			{ id: "g2", name: "Group g2" },
		]);
		expect(requests).toEqual([
			{ user: "directory_user_1", limit: 100 },
			{ user: "directory_user_1", limit: 100, after: "cursor-1" },
		]);
		expect(
			requests.every((request) => (request as { limit: number }).limit <= WORKOS_MAX_PAGE_SIZE),
		).toBe(true);
	});

	test("the SDK group reader accepts exactly 100 groups with no continuation", async () => {
		const { requests, reader } = pagedGroupClient([{ data: sdkGroups(0, 100), after: null }]);
		const groups = await listUserDirectoryGroups({
			directory: reader,
			organizationId: "org-a",
			userId: "directory_user_1",
		});
		expect(groups).toHaveLength(MAX_DIRECTORY_GROUPS);
		expect(requests).toHaveLength(1);
	});

	test("the SDK group reader follows a cursor on a full page and accepts an empty last page", async () => {
		const { requests, reader } = pagedGroupClient([
			{ data: sdkGroups(0, 100), after: "cursor-1" },
			{ data: [], after: null },
		]);
		expect(
			await listUserDirectoryGroups({
				directory: reader,
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).toHaveLength(100);
		expect(requests).toHaveLength(2);
	});

	test("the SDK group reader combines additional pages within the bound", async () => {
		const { requests, reader } = pagedGroupClient([
			{ data: sdkGroups(0, 40), after: "cursor-1" },
			{ data: sdkGroups(40, 80), after: "cursor-2" },
			{ data: sdkGroups(80, 100), after: undefined },
		]);
		const groups = await listUserDirectoryGroups({
			directory: reader,
			organizationId: "org-a",
			userId: "directory_user_1",
		});
		expect(groups.map((entry) => entry.id)).toEqual(sdkGroups(0, 100).map((entry) => entry.id));
		expect(requests).toHaveLength(3);
	});

	test("the SDK group reader fails closed when membership exceeds 100 groups on a later page", async () => {
		const { requests, reader } = pagedGroupClient([
			{ data: sdkGroups(0, 100), after: "cursor-1" },
			{ data: sdkGroups(100, 101), after: "cursor-2" },
			{ data: sdkGroups(101, 150), after: null },
		]);
		await expect(
			listUserDirectoryGroups({
				directory: reader,
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).rejects.toThrow(`at most ${MAX_DIRECTORY_GROUPS}`);
		// Requests stop once the bound is exceeded.
		expect(requests).toHaveLength(2);
	});

	test("the SDK group reader rejects malformed pages and continuations", async () => {
		for (const pages of [
			[{ data: sdkGroups(0, 101), after: null }],
			[{ data: "not-an-array", after: null }],
			[{ data: [], after: "cursor-1" }],
			[{ data: [sdkGroup("g1")], after: "" }],
			[{ data: [sdkGroup("g1")], after: 7 }],
			[
				{ data: [sdkGroup("g1")], after: "cursor-1" },
				{ data: [sdkGroup("g2")], after: "cursor-1" },
			],
		]) {
			await expect(
				listUserDirectoryGroups({
					directory: pagedGroupClient(pages).reader,
					organizationId: "org-a",
					userId: "directory_user_1",
				}),
			).rejects.toThrow();
		}
	});

	test("ROLEBOOK-102: the SDK group reader fails closed on an unknown directory user and propagates other failures", async () => {
		const failingWith = (error: Error) =>
			createWorkOSDirectoryGroupReader({
				directorySync: {
					async listGroups() {
						throw error;
					},
				},
			} as unknown as GroupClient);
		// A first-page 404 is never "no groups": group-carried denies would silently vanish.
		const unknownUser = Object.assign(new Error("not found"), { status: 404 });
		const unknown = await listUserDirectoryGroups({
			directory: failingWith(unknownUser),
			organizationId: "org-a",
			userId: "directory_user_1",
		}).catch((error: unknown) => error);
		expect(unknown).toBeInstanceOf(DirectoryUserNotFoundError);
		expect(unknown).toMatchObject({
			name: "DirectoryUserNotFoundError",
			code: "DIRECTORY_USER_NOT_FOUND",
			message: "Directory Sync user not found",
			cause: unknownUser,
		});
		const notFound = Object.assign(new Error("gone"), { status: 404 });
		let calls = 0;
		const vanishing = createWorkOSDirectoryGroupReader({
			directorySync: {
				async listGroups() {
					calls += 1;
					if (calls > 1) throw notFound;
					return { data: [sdkGroup("g1")], listMetadata: { after: "cursor-1" } };
				},
			},
		} as unknown as GroupClient);
		await expect(
			listUserDirectoryGroups({
				directory: vanishing,
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).rejects.toBe(notFound);
		const failure = Object.assign(new Error("unavailable"), { status: 503 });
		await expect(
			listUserDirectoryGroups({
				directory: failingWith(failure),
				organizationId: "org-a",
				userId: "directory_user_1",
			}),
		).rejects.toBe(failure);
	});
});
