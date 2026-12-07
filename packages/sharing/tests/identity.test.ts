import { describe, expect, test } from "bun:test";
import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import {
	createWorkspaceIdentityAdapter,
	createWorkspaceMemberRemovedHandler,
	type InvitationRecipient,
	MAX_OPAQUE_ID_LENGTH,
	type TenantPrincipal,
	validOpaqueId,
	type WorkspaceIdentityAdapterOptions,
	type WorkspaceMemberRecord,
} from "../src/index.js";

const FACT = "rolebook.test.workspace-member.v1";
const owner = { type: "user", id: "owner" } as const;

interface DirectoryUser {
	readonly id: string;
	readonly email: string;
	readonly verified: boolean;
}

type Mapper = NonNullable<
	WorkspaceIdentityAdapterOptions<DirectoryUser>["mapWorkspaceAssignments"]
>;

function createDirectory() {
	const members = new Map<string, unknown>([
		[
			"workspace-a:owner",
			{ id: "member-a", organizationId: "workspace-a", userId: "owner", role: "admin" },
		],
	]);
	const users = new Map<string, unknown>([
		["owner", { id: "owner", email: "Owner@Example.com", verified: true }],
	]);
	const lookups = { members: [] as unknown[], users: [] as unknown[] };
	return { members, users, lookups };
}

type Directory = ReturnType<typeof createDirectory>;

function identityFor(
	directory: Directory,
	overrides: Partial<WorkspaceIdentityAdapterOptions<DirectoryUser>> = {},
) {
	return createWorkspaceIdentityAdapter<DirectoryUser>({
		authorizationFactType: FACT,
		async getMember(input) {
			directory.lookups.members.push(input);
			return directory.members.get(`${input.organizationId}:${input.userId}`) as
				| WorkspaceMemberRecord
				| undefined;
		},
		async getUser(input) {
			directory.lookups.users.push(input);
			return directory.users.get(input.userId) as DirectoryUser | undefined;
		},
		snapshotUser({ id, email, verified }) {
			return { id, email, verified };
		},
		verifiedEmail(user) {
			return user.verified ? user.email : undefined;
		},
		...overrides,
	});
}

function workspaceAssignment(
	tenantId: string,
	subject: ResourceRef,
	appliesTo: "self" | "descendants" = "self",
): RoleAssignment {
	return {
		subject,
		role: "workspace_admin",
		scope: { resource: { type: "workspace", id: tenantId }, appliesTo },
	};
}

function readCounting<T extends object>(target: T, reads: Record<string, number>): T {
	return new Proxy(target, {
		get(object, property, receiver) {
			if (typeof property === "string" && property in reads) {
				reads[property] = (reads[property] ?? 0) + 1;
				if ((reads[property] ?? 0) > 1) return "changed";
			}
			return Reflect.get(object, property, receiver);
		},
	});
}

describe("workspace identity adapter", () => {
	test("exports the bounded opaque-ID predicate used by first-party adapters", () => {
		expect(validOpaqueId("x".repeat(MAX_OPAQUE_ID_LENGTH))).toBe(true);
		expect(validOpaqueId("x".repeat(MAX_OPAQUE_ID_LENGTH + 1))).toBe(false);
		expect(validOpaqueId("")).toBe(false);
		expect(validOpaqueId(7)).toBe(false);
	});

	test("rejects unbounded configured identifiers at construction", () => {
		const directory = createDirectory();
		expect(() => identityFor(directory, { subjectType: "" })).toThrow(
			"subjectType must be a bounded non-empty identifier",
		);
		expect(() => identityFor(directory, { workspaceResourceType: "x".repeat(129) })).toThrow(
			"workspaceResourceType must be a bounded non-empty identifier",
		);
		expect(() => identityFor(directory, { authorizationFactType: "" })).toThrow(
			"authorizationFactType must be a bounded non-empty identifier",
		);
		expect(() => identityFor(directory, { principalAttributes: () => ({}) })).toThrow(
			"principalAttributes requires requireUser",
		);
	});

	test("rejects malformed requests without directory lookups", async () => {
		const directory = createDirectory();
		const identity = identityFor(directory);
		for (const request of [
			{ tenantId: "", subject: owner },
			{ tenantId: "x".repeat(129), subject: owner },
			{ tenantId: "workspace-a", subject: { type: "service", id: "owner" } },
			{ tenantId: "workspace-a", subject: { type: "user", id: "" } },
			{ tenantId: "workspace-a", subject: { type: "user", id: "x".repeat(129) } },
		]) {
			const principal = await identity.resolvePrincipal(request);
			expect(principal).toEqual({
				eligible: false,
				subject: request.subject,
				tenantScope: request.subject,
				assignments: [],
			});
			expect(Object.isFrozen(principal)).toBe(true);
			expect(Object.isFrozen(principal.subject)).toBe(true);
			expect(Object.isFrozen(principal.assignments)).toBe(true);
		}
		expect(directory.lookups).toEqual({ members: [], users: [] });
	});

	test("resolves a current member with one exact membership lookup and no user lookup", async () => {
		const directory = createDirectory();
		const principal = await identityFor(directory).resolvePrincipal({
			tenantId: "workspace-a",
			subject: owner,
		});
		expect(principal).toEqual({
			eligible: true,
			subject: owner,
			tenantScope: { type: "workspace", id: "workspace-a" },
			assignments: [],
		});
		expect(principal.authorizationFacts).toBeUndefined();
		expect(principal.attributes).toBeUndefined();
		expect(Object.isFrozen(principal)).toBe(true);
		expect(Object.isFrozen(principal.subject)).toBe(true);
		expect(Object.isFrozen(principal.tenantScope)).toBe(true);
		expect(directory.lookups.members).toEqual([{ organizationId: "workspace-a", userId: "owner" }]);
		expect(directory.lookups.members.every((input) => Object.isFrozen(input))).toBe(true);
		expect(directory.lookups.users).toEqual([]);
	});

	test("honours configured subject and workspace types", async () => {
		const directory = createDirectory();
		const identity = identityFor(directory, {
			subjectType: "account",
			workspaceResourceType: "organization",
			mapWorkspaceAssignments: ({ tenantId, subject }) => [
				{
					subject,
					role: "org_admin",
					scope: { resource: { type: "organization", id: tenantId }, appliesTo: "self" },
				},
			],
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: { type: "account", id: "owner" },
		});
		expect(principal.eligible).toBe(true);
		expect(principal.subject).toEqual({ type: "account", id: "owner" });
		expect(principal.tenantScope).toEqual({ type: "organization", id: "workspace-a" });
		expect(principal.assignments).toHaveLength(1);
		expect(
			(await identity.resolvePrincipal({ tenantId: "workspace-a", subject: owner })).eligible,
		).toBe(false);
	});

	test("fails closed for absent, malformed, or mismatched membership before mapping", async () => {
		const throwing = Object.defineProperty({}, "id", {
			get() {
				throw new Error("directory cache evicted");
			},
		});
		const valid = { id: "member-a", organizationId: "workspace-a", userId: "owner", role: "admin" };
		for (const member of [
			undefined,
			null,
			"member-a",
			throwing,
			{ ...valid, organizationId: "workspace-b" },
			{ ...valid, userId: "other" },
			{ ...valid, id: "" },
			{ ...valid, id: "x".repeat(129) },
			{ ...valid, role: "" },
			{ ...valid, role: "x".repeat(129) },
		]) {
			const directory = createDirectory();
			directory.members.set("workspace-a:owner", member);
			let mapperCalls = 0;
			const principal = await identityFor(directory, {
				mapWorkspaceAssignments() {
					mapperCalls++;
					return [];
				},
			}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
			expect(principal.eligible).toBe(false);
			expect(mapperCalls).toBe(0);
		}
	});

	test("reads each membership field once for validation, mapping, and the fact", async () => {
		const reads = { id: 0, organizationId: 0, userId: 0, role: 0 };
		const directory = createDirectory();
		directory.members.set(
			"workspace-a:owner",
			readCounting(
				{ id: "member-a", organizationId: "workspace-a", userId: "owner", role: "admin" },
				reads,
			),
		);
		let mapperMember: WorkspaceMemberRecord | undefined;
		const principal = await identityFor(directory, {
			mapWorkspaceAssignments({ tenantId, subject, member }) {
				mapperMember = member;
				return [workspaceAssignment(tenantId, subject)];
			},
		}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		expect(reads).toEqual({ id: 1, organizationId: 1, userId: 1, role: 1 });
		expect(mapperMember).toEqual({
			id: "member-a",
			organizationId: "workspace-a",
			userId: "owner",
			role: "admin",
		});
		expect(Object.isFrozen(mapperMember)).toBe(true);
		expect(principal.authorizationFacts?.[0]?.values).toEqual({
			memberId: "member-a",
			role: "admin",
		});
	});

	test("emits a transaction fact exactly when mapped assignments exist", async () => {
		const directory = createDirectory();
		for (const mapper of [() => [], (() => undefined) as unknown as Mapper] satisfies Mapper[]) {
			const principal = await identityFor(directory, {
				mapWorkspaceAssignments: mapper,
			}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
			expect(principal.assignments).toEqual([]);
			expect(principal.authorizationFacts).toBeUndefined();
		}
		const principal = await identityFor(directory, {
			mapWorkspaceAssignments: ({ tenantId, subject }) => [
				workspaceAssignment(tenantId, subject, "descendants"),
			],
		}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		expect(principal.assignments).toEqual([
			workspaceAssignment("workspace-a", owner, "descendants"),
		]);
		expect(principal.authorizationFacts).toEqual([
			{
				type: FACT,
				tenantId: "workspace-a",
				subject: owner,
				values: { memberId: "member-a", role: "admin" },
			},
		]);
		const [assignment] = principal.assignments;
		const [fact] = principal.authorizationFacts ?? [];
		for (const value of [
			principal.assignments,
			assignment,
			assignment?.subject,
			assignment?.scope,
			assignment?.scope.resource,
			principal.authorizationFacts,
			fact,
			fact?.subject,
			fact?.values,
		])
			expect(Object.isFrozen(value)).toBe(true);
	});

	test("rejects malformed mapped assignments with a clear configuration error", async () => {
		const directory = createDirectory();
		const resolve = (mapper: Mapper) =>
			identityFor(directory, { mapWorkspaceAssignments: mapper }).resolvePrincipal({
				tenantId: "workspace-a",
				subject: owner,
			});
		await expect(resolve((() => ({ length: 0 })) as unknown as Mapper)).rejects.toThrow(
			"Workspace assignment mappings must return an array of assignments",
		);

		const valid = workspaceAssignment("workspace-a", owner);
		for (const assignment of [
			null,
			{ ...valid, role: "" },
			{ ...valid, role: "x".repeat(129) },
			{ ...valid, subject: { type: "user", id: "other" } },
			{ ...valid, subject: { type: "service", id: "owner" } },
			{ ...valid, scope: { ...valid.scope, resource: { type: "project", id: "workspace-a" } } },
			{ ...valid, scope: { ...valid.scope, resource: { type: "workspace", id: "workspace-b" } } },
			{ ...valid, scope: { ...valid.scope, appliesTo: "everything" } },
		]) {
			await expect(resolve(() => [assignment as RoleAssignment])).rejects.toThrow(
				"Workspace assignment mappings must target the canonical subject and explicit tenant",
			);
		}
	});

	test("copies each nested assignment object once, so accessors cannot stitch a subject", async () => {
		const alternating = <T>(first: T, second: T) => {
			let reads = 0;
			return () => (reads++ % 2 === 0 ? first : second);
		};
		const subject = alternating<ResourceRef>(
			{ type: "user", id: "other" },
			{ type: "service", id: "owner" },
		);
		const resource = alternating<ResourceRef>(
			{ type: "workspace", id: "workspace-b" },
			{ type: "project", id: "workspace-a" },
		);
		for (const assignment of [
			{
				get subject() {
					return subject();
				},
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: "workspace-a" }, appliesTo: "self" },
			},
			{
				subject: owner,
				role: "workspace_admin",
				scope: {
					get resource() {
						return resource();
					},
					appliesTo: "self",
				},
			},
		]) {
			// Stitching the first read's type to the second read's id would name the principal
			// (user/owner) or its tenant (workspace/workspace-a); a single read names neither.
			await expect(
				identityFor(createDirectory(), {
					mapWorkspaceAssignments: () => [assignment as RoleAssignment],
				}).resolvePrincipal({ tenantId: "workspace-a", subject: owner }),
			).rejects.toThrow("canonical subject and explicit tenant");
		}
	});

	test("validates a copy of each mapped assignment, not the mapper's object", async () => {
		const directory = createDirectory();
		const reads = { id: 0 };
		const retained = {
			subject: { type: "user", id: "owner" },
			role: "workspace_viewer",
			scope: {
				resource: readCounting({ type: "workspace", id: "workspace-a" }, reads),
				appliesTo: "self" as "self" | "descendants",
			},
		};
		const principal = await identityFor(directory, {
			mapWorkspaceAssignments: () => [retained],
		}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		expect(reads.id).toBe(1);
		retained.role = "workspace_admin";
		retained.subject.id = "other";
		retained.scope.appliesTo = "descendants";
		expect(principal.assignments).toEqual([
			{
				subject: owner,
				role: "workspace_viewer",
				scope: { resource: { type: "workspace", id: "workspace-a" }, appliesTo: "self" },
			},
		]);
	});

	test("loads and snapshots the user only when requireUser is set", async () => {
		for (const requireUser of [true, 1 as unknown as boolean]) {
			const directory = createDirectory();
			const principal = await identityFor(directory, { requireUser }).resolvePrincipal({
				tenantId: "workspace-a",
				subject: owner,
			});
			expect(principal.eligible).toBe(true);
			expect(principal.attributes).toBeUndefined();
			expect(directory.lookups.users).toEqual([{ userId: "owner" }]);
			expect(directory.lookups.users.every((input) => Object.isFrozen(input))).toBe(true);
		}
		const directory = createDirectory();
		directory.users.delete("owner");
		const principal = await identityFor(directory, { requireUser: false }).resolvePrincipal({
			tenantId: "workspace-a",
			subject: owner,
		});
		expect(principal.eligible).toBe(true);
		expect(directory.lookups.users).toEqual([]);
	});

	test("passes the required user snapshot to principal attributes", async () => {
		const directory = createDirectory();
		let attributeUser: DirectoryUser | undefined;
		const returned: Record<string, unknown> = {};
		const identity = identityFor(directory, {
			requireUser: true,
			principalAttributes({ user, member }) {
				attributeUser = user;
				returned.email = user.email;
				returned.workspaceRole = member.role;
				return returned;
			},
		});
		const principal = await identity.resolvePrincipal({
			tenantId: "workspace-a",
			subject: owner,
		});
		returned.email = "attacker@example.com";
		expect(principal.eligible).toBe(true);
		expect(principal.attributes).toEqual({ email: "Owner@Example.com", workspaceRole: "admin" });
		expect(Object.isFrozen(principal.attributes)).toBe(true);
		expect(Object.isFrozen(attributeUser)).toBe(true);
		expect(principal.subject).toEqual(owner);
		expect(directory.lookups.users).toEqual([{ userId: "owner" }]);
	});

	test("propagates a principal-attributes defect instead of reporting a denial", async () => {
		const failure = new Error("attribute projection bug");
		const identity = identityFor(createDirectory(), {
			requireUser: true,
			principalAttributes() {
				throw failure;
			},
		});
		await expect(
			identity.resolvePrincipal({ tenantId: "workspace-a", subject: owner }),
		).rejects.toBe(failure);
	});

	test("fails closed for an absent, malformed, or mismatched required user", async () => {
		const live = { id: "owner", email: "owner@example.com", verified: true };
		const cases: Array<{
			readonly user: unknown;
			readonly snapshotUser?: (user: DirectoryUser) => DirectoryUser | undefined;
		}> = [
			{ user: undefined },
			{ user: "owner" },
			{ user: { id: "other", email: "owner@example.com", verified: true } },
			{
				user: { id: "owner", email: "owner@example.com", verified: true },
				snapshotUser() {
					throw new Error("directory cache evicted");
				},
			},
			{
				user: { id: "owner", email: "owner@example.com", verified: true },
				snapshotUser: () => undefined,
			},
			// Returning the input skips the copy and would freeze the directory's live record.
			{ user: live, snapshotUser: (user) => user },
		];
		for (const { user, snapshotUser } of cases) {
			const directory = createDirectory();
			directory.users.set("owner", user);
			let attributeCalls = 0;
			const principal = await identityFor(directory, {
				...(snapshotUser ? { snapshotUser } : {}),
				requireUser: true,
				principalAttributes() {
					attributeCalls++;
					return {};
				},
			}).resolvePrincipal({ tenantId: "workspace-a", subject: owner });
			expect(principal.eligible).toBe(false);
			expect(attributeCalls).toBe(0);
		}
		expect(Object.isFrozen(live)).toBe(false);
	});
});

describe("workspace invitation recipient matching", () => {
	async function resolved(directory = createDirectory()) {
		const identity = identityFor(directory);
		const principal = await identity.resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		directory.lookups.members.length = 0;
		directory.lookups.users.length = 0;
		return { directory, identity, principal };
	}

	test("matches subject recipients for the current canonical member", async () => {
		const { directory, identity, principal } = await resolved();
		const match = (recipient: InvitationRecipient) =>
			identity.matchesInvitationRecipient({ tenantId: "workspace-a", principal, recipient });
		expect(await match({ type: "subject", subject: owner })).toBe(true);
		expect(await match({ type: "subject", subject: { type: "user", id: "other" } })).toBe(false);
		expect(await match({ type: "subject", subject: { type: "service", id: "owner" } })).toBe(false);
		expect(await match({ type: "unknown" } as unknown as InvitationRecipient)).toBe(false);
		expect(directory.lookups.users).toEqual([]);
		directory.members.delete("workspace-a:owner");
		expect(await match({ type: "subject", subject: owner })).toBe(false);
	});

	test("rejects non-canonical principals without directory lookups", async () => {
		const { directory, identity, principal } = await resolved();
		const forged = (changes: Partial<TenantPrincipal>): TenantPrincipal => ({
			...principal,
			...changes,
		});
		for (const [tenantId, candidate] of [
			["", principal],
			["workspace-b", principal],
			["workspace-a", forged({ eligible: false })],
			["workspace-a", forged({ eligible: 1 as unknown as boolean })],
			["workspace-a", forged({ subject: { type: "service", id: "owner" } })],
			["workspace-a", forged({ subject: { type: "user", id: "" } })],
			["workspace-a", forged({ tenantScope: { type: "project", id: "workspace-a" } })],
			["workspace-a", forged({ tenantScope: { type: "workspace", id: "workspace-b" } })],
		] as const) {
			expect(
				await identity.matchesInvitationRecipient({
					tenantId,
					principal: candidate,
					recipient: { type: "subject", subject: owner },
				}),
			).toBe(false);
		}
		expect(directory.lookups).toEqual({ members: [], users: [] });
	});

	test("matches email recipients against the current verified email", async () => {
		const { directory, identity, principal } = await resolved();
		const match = (email: string) =>
			identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email },
			});
		expect(await match(" owner@example.COM ")).toBe(true);
		expect(directory.lookups.users).toEqual([{ userId: "owner" }]);

		directory.lookups.users.length = 0;
		expect(await match("")).toBe(false);
		expect(await match(`${"x".repeat(309)}@example.com`)).toBe(false);
		expect(directory.lookups.users).toEqual([]);

		directory.users.set("owner", { id: "owner", email: "owner@example.com", verified: false });
		expect(await match("owner@example.com")).toBe(false);
		directory.users.delete("owner");
		expect(await match("owner@example.com")).toBe(false);
		directory.users.set("owner", { id: "other", email: "owner@example.com", verified: true });
		expect(await match("owner@example.com")).toBe(false);
	});

	test("never matches an unbounded provider email or bypasses a custom normalizer", async () => {
		const directory = createDirectory();
		for (const verifiedEmail of ["", "x".repeat(321)]) {
			// The normalizer would equate any pair, so only the provider-email bound can refuse it.
			const identity = identityFor(directory, {
				verifiedEmail: () => verifiedEmail,
				normalizeEmail: () => "same",
			});
			const principal = await identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: owner,
			});
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "workspace-a",
					principal,
					recipient: { type: "email", email: "owner@example.com" },
				}),
			).toBe(false);
		}
		const exact = identityFor(directory, { normalizeEmail: (email) => email });
		const principal = await exact.resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		const match = (email: string) =>
			exact.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email },
			});
		expect(await match("owner@example.com")).toBe(false);
		expect(await match("Owner@Example.com")).toBe(true);
	});

	test("fails closed when a custom normalizer returns no usable email", async () => {
		const directory = createDirectory();
		const unusable: readonly unknown[] = [undefined, null, "", "x".repeat(321), 42, {}];
		for (const result of unusable) {
			// Both sides normalize to the same unusable value, which must never count as a match.
			const identity = identityFor(directory, {
				normalizeEmail: () => result as string,
			});
			const principal = await identity.resolvePrincipal({
				tenantId: "workspace-a",
				subject: owner,
			});
			expect(
				await identity.matchesInvitationRecipient({
					tenantId: "workspace-a",
					principal,
					recipient: { type: "email", email: "someone-else@example.com" },
				}),
			).toBe(false);
		}
		// Only the recipient side unusable: still no match.
		const oneSided = identityFor(directory, {
			normalizeEmail: (email) => (email.startsWith("bad") ? "" : email.toLowerCase()),
		});
		const principal = await oneSided.resolvePrincipal({
			tenantId: "workspace-a",
			subject: owner,
		});
		expect(
			await oneSided.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "bad@example.com" },
			}),
		).toBe(false);
		expect(
			await oneSided.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "OWNER@example.com" },
			}),
		).toBe(true);
	});

	test("treats a throwing verified-email projection as no verified email", async () => {
		const identity = identityFor(createDirectory(), {
			verifiedEmail() {
				throw new Error("malformed email list");
			},
		});
		const principal = await identity.resolvePrincipal({ tenantId: "workspace-a", subject: owner });
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(false);
	});

	test("reads each user field once before matching an email recipient", async () => {
		const reads = { id: 0, email: 0, verified: 0 };
		const { directory, identity, principal } = await resolved();
		directory.users.set(
			"owner",
			readCounting({ id: "owner", email: "owner@example.com", verified: true }, reads),
		);
		expect(
			await identity.matchesInvitationRecipient({
				tenantId: "workspace-a",
				principal,
				recipient: { type: "email", email: "owner@example.com" },
			}),
		).toBe(true);
		expect(reads).toEqual({ id: 1, email: 1, verified: 1 });
	});
});

describe("workspace member-removal handler", () => {
	test("forwards an immutable canonical event after the callback settles", async () => {
		const received: unknown[] = [];
		const handler = createWorkspaceMemberRemovedHandler({
			provider: "Test provider",
			async onMemberRemoved(event) {
				await Promise.resolve();
				received.push(event);
			},
		});
		await handler({ organizationId: "workspace-a", userId: "owner" });
		expect(received).toEqual([{ organizationId: "workspace-a", userId: "owner" }]);
		expect(Object.isFrozen(received[0])).toBe(true);
	});

	test("rejects unbounded identifiers before invoking cleanup", async () => {
		let calls = 0;
		const handler = createWorkspaceMemberRemovedHandler({
			provider: "Test provider",
			onMemberRemoved() {
				calls++;
			},
		});
		for (const event of [
			{ organizationId: "", userId: "owner" },
			{ organizationId: "workspace-a", userId: "x".repeat(129) },
			{ organizationId: 7, userId: "owner" },
		]) {
			await expect(handler(event as { organizationId: string; userId: string })).rejects.toThrow(
				"Test provider member-removal events require bounded organizationId and userId",
			);
		}
		expect(calls).toBe(0);
	});
});
