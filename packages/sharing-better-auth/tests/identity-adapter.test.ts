import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	type Subject,
	trustedResource,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type TenantPrincipal,
} from "../../sharing/src/index.js";
import {
	BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
	type BetterAuthMemberRecord,
	type BetterAuthUserRecord,
	createBetterAuthIdentityAdapter,
	createBetterAuthMemberRemovedHandler,
} from "../src/index.js";

const users = new Map<string, BetterAuthUserRecord>([
	["owner", { id: "owner", email: "Owner@Example.com", emailVerified: true }],
	["member", { id: "member", email: "member@example.com" }],
]);
const members = new Map<string, BetterAuthMemberRecord>([
	[
		"workspace-a:owner",
		{ id: "ma", organizationId: "workspace-a", userId: "owner", role: "owner" },
	],
	[
		"workspace-b:member",
		{ id: "mb", organizationId: "workspace-b", userId: "member", role: "member" },
	],
]);

type Mapper = NonNullable<
	Parameters<typeof createBetterAuthIdentityAdapter>[0]["mapWorkspaceAssignments"]
>;

function adapter(mapWorkspaceAssignments?: Mapper) {
	return createBetterAuthIdentityAdapter({
		directory: {
			async getOrganizationMember({ organizationId, userId }) {
				return members.get(`${organizationId}:${userId}`);
			},
			async getUser({ userId }) {
				return users.get(userId);
			},
		},
		...(mapWorkspaceAssignments ? { mapWorkspaceAssignments } : {}),
	});
}

describe("Better Auth sharing identity adapter", () => {
	test("never falls back to an active organization", async () => {
		const principal = await adapter().resolvePrincipal({
			tenantId: "workspace-b",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.eligible).toBe(false);
	});

	test("removed members become ineligible immediately", async () => {
		const identity = adapter();
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(true);
		members.delete("workspace-a:owner");
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(false);
		members.set("workspace-a:owner", {
			id: "ma",
			organizationId: "workspace-a",
			userId: "owner",
			role: "owner",
		});
	});

	test("fails closed for empty or oversized membership IDs and roles before mapping", async () => {
		for (const member of [
			{ id: "", role: "admin" },
			{ id: "x".repeat(129), role: "admin" },
			{ id: "member-a", role: "" },
			{ id: "member-a", role: "x".repeat(129) },
		]) {
			let mapperCalls = 0;
			const identity = createBetterAuthIdentityAdapter({
				directory: {
					async getOrganizationMember() {
						return { organizationId: "workspace-a", userId: "owner", ...member };
					},
					async getUser() {
						return { id: "owner", email: "owner@example.com" };
					},
				},
				mapWorkspaceAssignments() {
					mapperCalls++;
					return [];
				},
			});
			const principal = await identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			});
			expect(principal.eligible).toBe(false);
			expect(mapperCalls).toBe(0);
		}
	});

	test("accepts bounded provider role syntax", async () => {
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember() {
					return {
						id: "member-a",
						organizationId: "workspace-a",
						userId: "owner",
						role: "organization:admin",
					};
				},
				async getUser() {
					return { id: "owner", email: "owner@example.com" };
				},
			},
			mapWorkspaceAssignments({ member }) {
				expect(member.role).toBe("organization:admin");
				return [];
			},
		});
		expect(
			(
				await identity.resolvePrincipal({
					tenantId: "workspace-a",
					subject: { type: "user", id: "owner" },
				})
			).eligible,
		).toBe(true);
	});

	test("snapshots validated membership before a user lookup can reuse its cache entry", async () => {
		const member = {
			id: "member-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "organization:member",
		};
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember() {
					return member;
				},
				async getUser({ userId }) {
					member.id = "member-b";
					member.organizationId = "workspace-b";
					member.userId = "other-user";
					member.role = "organization:admin";
					return { id: userId, email: "owner@example.com" };
				},
			},
			mapWorkspaceAssignments({ member, subject, tenantId }) {
				return [
					{
						subject,
						role: member.role === "organization:admin" ? "workspace_admin" : "workspace_member",
						scope: {
							resource: { type: "workspace", id: tenantId },
							appliesTo: "self",
						},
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
				type: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
				values: { memberId: "member-a", role: "organization:member" },
			},
		]);
	});

	test("reads each membership field once and maps from the validated accessor snapshot", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0 };
		const values = {
			id: "member-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "organization:member",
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
		) as BetterAuthMemberRecord;
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember() {
					return member;
				},
				async getUser() {
					return { id: "owner", email: "owner@example.com" };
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
			role: "organization:member",
		});
	});

	test("emits no Rolebook assignments unless mapping is explicit", async () => {
		const principal = await adapter().resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.assignments).toEqual([]);
	});

	test("maps workspace roles only through the configured mapper", async () => {
		const principal = await adapter(({ tenantId, subject }) => [
			{
				subject,
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
			},
		]).resolvePrincipal({ tenantId: "workspace-a", subject: { type: "user", id: "owner" } });
		expect(principal.assignments).toHaveLength(1);
		expect(principal.authorizationFacts).toEqual([
			{
				type: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
				values: { memberId: "ma", role: "owner" },
			},
		]);
	});

	test("passes a bare canonical subject to workspace role mappers", async () => {
		let mapperSubject: ResourceRef | undefined;
		let mapperMember: BetterAuthMemberRecord | undefined;
		const principal = await adapter(({ tenantId, subject, member }) => {
			mapperSubject = subject;
			mapperMember = member;
			expect((subject as Subject).attributes).toBeUndefined();
			return [
				{
					subject,
					role: "workspace_admin",
					scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
				},
			];
		}).resolvePrincipal({ tenantId: "workspace-a", subject: { type: "user", id: "owner" } });
		expect(mapperSubject).toEqual({ type: "user", id: "owner" });
		expect(Object.keys(mapperSubject ?? {})).toEqual(["type", "id"]);
		expect(Object.keys(mapperMember ?? {}).sort()).toEqual([
			"id",
			"organizationId",
			"role",
			"userId",
		]);
		expect(principal.subject.attributes).toBeUndefined();
		expect(principal.attributes).toMatchObject({
			email: "Owner@Example.com",
			emailVerified: true,
		});
	});

	test("retained mapper output cannot change a resolved assignment or its nested scope", async () => {
		const mapped = {
			subject: { type: "user", id: "owner" },
			role: "workspace_viewer",
			scope: {
				resource: { type: "workspace", id: "workspace-a" },
				appliesTo: "self" as "self" | "descendants",
			},
		};
		const principal = await adapter(() => [mapped]).resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		mapped.role = "workspace_admin";
		mapped.subject.id = "member";
		mapped.scope.resource.id = "workspace-b";
		mapped.scope.appliesTo = "descendants";
		expect(principal.assignments).toEqual([
			{
				subject: { type: "user", id: "owner" },
				role: "workspace_viewer",
				scope: { resource: { type: "workspace", id: "workspace-a" }, appliesTo: "self" },
			},
		]);
	});

	test("a mapper alias cannot promote an in-flight sharing mutation while its original role fact passes", async () => {
		const tenantId = "workspace-a";
		const actor = { type: "user", id: "actor" };
		let retained: { role: string } | undefined;
		let fenceCalls = 0;
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember({ organizationId, userId }) {
					return { id: "member-actor", organizationId, userId, role: "member" };
				},
				async getUser({ userId }) {
					return { id: userId, email: "actor@example.com", emailVerified: true };
				},
			},
			mapWorkspaceAssignments({ subject, tenantId }) {
				const assignment = {
					subject,
					role: "workspace_viewer",
					scope: {
						resource: { type: "workspace", id: tenantId },
						appliesTo: "descendants" as const,
					},
				};
				retained = assignment;
				return [assignment];
			},
		});
		const memory = createMemorySharingAdapter({
			revalidateAuthorizationFacts({ facts }) {
				fenceCalls++;
				return facts.every((fact) => fact.values.role === "member");
			},
		});
		memory.seed({
			tenantId,
			resourceId: "project-1",
			resource: trustedResource({ type: "project", id: "project-1" }, [
				{ type: "workspace", id: tenantId },
			]),
			owner: { type: "user", id: "resource-owner" },
			memberships: [{ subject: { type: "user", id: "target" }, role: "viewer" }],
		});
		const storage = {
			...memory,
			async readAccess(input: Parameters<typeof memory.readAccess>[0]) {
				if (!retained) throw new Error("Expected a resolved mapper assignment");
				retained.role = "workspace_manager";
				return memory.readAccess(input);
			},
		};
		const policy = definePolicy({
			resources: {
				workspace: { actions: ["read"] },
				project: { parent: "workspace", actions: ["read", "manage"] },
			},
			roles: {
				owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
				viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
				workspace_viewer: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
				workspace_manager: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "project:*" }],
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { viewer: "viewer" },
						ownershipRole: "owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: storage,
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_12ASmRK9bSIQs-qqw06qw7TGXXU3_jy8B60sitMLdDI2c0bTG",
			),
		});
		await expect(
			sharing.forTenant({ tenantId, actor }).execute({
				kind: "revokeMember",
				resource: { type: "project", id: "project-1" },
				subject: { type: "user", id: "target" },
				idempotencyKey: "retained-assignment",
			}),
		).resolves.toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(fenceCalls).toBe(0);
		// Seeding records resource.initialized; the refused revocation records nothing.
		expect(memory.readAudit().map((event) => event.action)).toEqual(["resource.initialized"]);
		await expect(
			memory.readAccess({ tenantId, resourceId: "project-1", requiredEligibleSubjects: [] }),
		).resolves.toMatchObject({
			memberships: [{ subject: { type: "user", id: "target" }, role: "viewer" }],
		});
	});

	test("never authorizes from unfenced profile metadata, including when there are no mapped assignments", async () => {
		const policy = definePolicy({
			resources: { workspace: { actions: ["manage"] } },
			roles: {
				manager: {
					scope: "workspace",
					rules: [
						{
							effect: "allow",
							permission: "workspace:manage",
							where: { fact: "subject.emailVerified", operator: "equals", value: true },
						},
					],
				},
			},
		});
		for (const mapped of [false, true]) {
			const assignment: RoleAssignment<"manager"> = {
				subject: { type: "user", id: "owner" },
				role: "manager",
				scope: { resource: { type: "workspace", id: "workspace-a" }, appliesTo: "self" },
			};
			const identity = adapter(mapped ? () => [assignment] : undefined);
			const principal = await identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			});
			expect(principal.attributes?.emailVerified).toBe(true);
			// An application-owned resource role may still supply the assignment when the
			// identity adapter emits none. Neither path may use profile metadata as authority.
			users.set("owner", { id: "owner", email: "Owner@Example.com", emailVerified: false });
			try {
				const decision = createAuthorizer(policy)
					.bind({ subject: principal.subject, assignments: [assignment] })
					.check({
						permission: "workspace:manage",
						resource: trustedResource({ type: "workspace", id: "workspace-a" }),
					});
				expect(decision.allowed).toBe(false);
				expect(principal.subject).toEqual({ type: "user", id: "owner" });
			} finally {
				users.set("owner", { id: "owner", email: "Owner@Example.com", emailVerified: true });
			}
		}
	});

	test("rejects workspace assignment mappings for another tenant", async () => {
		const identity = adapter(({ subject }) => [
			{
				subject,
				role: "workspace_admin",
				scope: {
					resource: { type: "workspace", id: "workspace-b" },
					appliesTo: "descendants",
				},
			},
		]);
		expect(
			identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			}),
		).rejects.toThrow("explicit tenant");
	});

	test("rejects malformed mapped roles, subjects, and scopes with a clear error", async () => {
		const valid: RoleAssignment = {
			subject: { type: "user", id: "owner" },
			role: "workspace_admin",
			scope: { resource: { type: "workspace", id: "workspace-a" }, appliesTo: "self" },
		};
		const resolve = (mapper: Mapper) =>
			adapter(mapper).resolvePrincipal({
				tenantId: "workspace-a",
				subject: { type: "user", id: "owner" },
			});
		for (const assignment of [
			null,
			{ ...valid, role: "" },
			{ ...valid, role: "x".repeat(129) },
			{ ...valid, subject: { type: "user", id: "member" } },
			{ ...valid, subject: { type: "service", id: "owner" } },
			{ ...valid, scope: { ...valid.scope, resource: { type: "project", id: "workspace-a" } } },
			{ ...valid, scope: { ...valid.scope, appliesTo: "everything" } },
		]) {
			await expect(resolve(() => [assignment as RoleAssignment])).rejects.toThrow(
				"Workspace assignment mappings must target the canonical subject and explicit tenant",
			);
		}
		await expect(resolve((() => ({})) as unknown as Mapper)).rejects.toThrow(
			"Workspace assignment mappings must return an array of assignments",
		);
		const descendants = await resolve(() => [
			{ ...valid, scope: { ...valid.scope, appliesTo: "descendants" } },
		]);
		expect(descendants.assignments[0]?.scope.appliesTo).toBe("descendants");
	});

	test("matches subject and normalized email recipients only inside the explicit tenant", async () => {
		const identity = adapter();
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
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-b",
				principal,
				recipient: { type: "subject", subject: { type: "user", id: "owner" } },
			}),
		).toBe(false);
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
		) as BetterAuthMemberRecord;
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember() {
					return member;
				},
				async getUser() {
					return { id: "owner", email: "owner@example.com", emailVerified: true };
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

	test("requires a verified Better Auth email for email-bound invitations", async () => {
		const identity = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-b",
			subject: { type: "user", id: "member" },
		});
		expect(principal.eligible).toBe(true);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-b",
				principal,
				recipient: { type: "email", email: "member@example.com" },
			}),
		).toBe(false);
	});

	test("observes email verification changes on a fresh recipient check", async () => {
		const identity = adapter();
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(true);
		users.set("owner", { id: "owner", email: "Owner@Example.com", emailVerified: false });
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(false);
		users.set("owner", { id: "owner", email: "Owner@Example.com", emailVerified: true });
	});

	test("matches invitations only for a canonical principal from the explicit tenant", async () => {
		let lookups = 0;
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember({ organizationId, userId }) {
					lookups++;
					return members.get(`${organizationId}:${userId}`);
				},
				async getUser({ userId }) {
					lookups++;
					return users.get(userId);
				},
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "user", id: "owner" },
		});
		expect(principal.eligible).toBe(true);
		lookups = 0;
		const forged = (changes: Partial<TenantPrincipal>): TenantPrincipal => ({
			...principal,
			...changes,
		});
		for (const [tenantId, candidate] of [
			["", principal],
			["workspace-b", principal],
			["workspace-a", forged({ eligible: false })],
			["workspace-a", forged({ subject: { type: "service", id: "owner" } })],
			["workspace-a", forged({ subject: { type: "user", id: "x".repeat(129) } })],
			["workspace-a", forged({ tenantScope: { type: "project", id: "workspace-a" } })],
		] as const) {
			for (const recipient of [
				{ type: "subject", subject: { type: "user", id: "owner" } },
				{ type: "email", email: "owner@example.com" },
			] as const) {
				expect(
					await identity.matchesInvitationRecipient({ tenantId, principal: candidate, recipient }),
				).toBe(false);
			}
		}
		expect(lookups).toBe(0);
	});

	test("fails closed when the Better Auth user is absent or belongs to another ID", async () => {
		for (const user of [undefined, { id: "other", email: "owner@example.com" }]) {
			const identity = createBetterAuthIdentityAdapter({
				directory: {
					async getOrganizationMember({ organizationId, userId }) {
						return members.get(`${organizationId}:${userId}`);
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
			expect(principal.eligible).toBe(false);
		}
	});

	test("reads each user field once for attributes and email matching", async () => {
		const reads = { id: 0, email: 0, emailVerified: 0 };
		const user = new Proxy(
			{ id: "owner", email: "owner@example.com", emailVerified: true },
			{
				get(target, property, receiver) {
					if (typeof property === "string" && property in reads) {
						const key = property as keyof typeof reads;
						reads[key]++;
						if (reads[key] > 1) return key === "emailVerified" ? false : "changed";
					}
					return Reflect.get(target, property, receiver);
				},
			},
		) as BetterAuthUserRecord;
		const identity = createBetterAuthIdentityAdapter({
			directory: {
				async getOrganizationMember({ organizationId, userId }) {
					return members.get(`${organizationId}:${userId}`);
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
		expect(reads).toEqual({ id: 1, email: 1, emailVerified: 1 });
		expect(principal.subject).toEqual({ type: "user", id: "owner" });
		expect(principal.attributes).toEqual({
			email: "owner@example.com",
			emailVerified: true,
			workspaceRole: "owner",
		});
		Object.keys(reads).forEach((key) => {
			reads[key as keyof typeof reads] = 0;
		});
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(true);
		expect(reads).toEqual({ id: 1, email: 1, emailVerified: 1 });
	});
});

describe("Better Auth member-removal handler", () => {
	test("forwards an immutable canonical event from the organization hook", async () => {
		const received: unknown[] = [];
		const handler = createBetterAuthMemberRemovedHandler({
			async onMemberRemoved(event) {
				await Promise.resolve();
				received.push(event);
			},
		});
		await handler({
			organization: { id: "workspace-a" },
			member: { userId: "owner" },
		});
		expect(received).toEqual([{ organizationId: "workspace-a", userId: "owner" }]);
		expect(Object.isFrozen(received[0])).toBe(true);
	});

	test("rejects unbounded organization or user IDs before cleanup", async () => {
		let calls = 0;
		const handler = createBetterAuthMemberRemovedHandler({
			onMemberRemoved() {
				calls++;
			},
		});
		for (const event of [
			{ organization: { id: "" }, member: { userId: "owner" } },
			{ organization: { id: "workspace-a" }, member: { userId: "x".repeat(129) } },
		]) {
			await expect(handler(event)).rejects.toThrow(
				"Better Auth member-removal events require bounded organizationId and userId",
			);
		}
		expect(calls).toBe(0);
	});

	test("propagates cleanup failures to the hook caller", async () => {
		const failure = new Error("cleanup unavailable");
		const handler = createBetterAuthMemberRemovedHandler({
			async onMemberRemoved() {
				throw failure;
			},
		});
		await expect(
			handler({ organization: { id: "workspace-a" }, member: { userId: "owner" } }),
		).rejects.toBe(failure);
	});
});
