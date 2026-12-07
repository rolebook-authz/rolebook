import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	AuditHistoryError,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemorySharingAdapter,
	type ResourceSharing,
	type SharingAdapter,
	type SharingClock,
	type SharingInvitation,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const auditor = { type: "user", id: "auditor" } as const;
const manager = { type: "user", id: "manager" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const invitee = { type: "user", id: "invitee" } as const;
const design = { type: "team", id: "design" } as const;
const project = { type: "project", id: "project-a" } as const;
const HOUR = 60 * 60 * 1_000;
const start = new Date("2025-01-01T00:00:00.000Z");

class Clock implements SharingClock {
	value = new Date(start);

	now(): Date {
		return new Date(this.value);
	}
}

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
			...(input.subject.type === "team" ? { group: true } : {}),
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

/**
 * `inspect` is its own action: the auditor may inspect but manage nothing, the manager may manage
 * members (and so, by the default, would inspect) but not invitations.
 */
const policy = definePolicy({
	resources: { project: { actions: ["read", "inspect", "manage_members", "manage_invitations"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_auditor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:inspect" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function setup(
	options: {
		readonly inspect?: "project:inspect" | "project:read";
		readonly withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter;
		readonly sharingClock?: SharingClock;
	} = {},
) {
	const clock = new Clock();
	const memory = createMemorySharingAdapter({ clock });
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project),
		owner,
		memberships: [
			{ subject: auditor, role: "auditor" },
			{ subject: manager, role: "manager" },
			{ subject: viewer, role: "viewer" },
			{ subject: design, role: "viewer" },
		],
	});
	const adapter = options.withAdapter?.(memory) ?? memory;
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: {
					auditor: "project_auditor",
					manager: "project_manager",
					viewer: "project_viewer",
				},
				ownershipRole: "project_owner",
				actions: { read: "project:read" },
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:manage_members",
					...(options.inspect ? { inspect: options.inspect } : {}),
				},
				adapter,
			},
		},
	});
	const sharing = createSharing({
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock: options.sharingClock ?? clock,
	});
	const describeAs = (actor: { readonly type: string; readonly id: string }, input?: unknown) =>
		sharing
			.forTenant({ tenantId, actor })
			.describeAccess(
				(input === undefined ? { resource: project } : input) as { resource: typeof project },
			);
	return { clock, definition, memory, sharing, describeAs };
}

const denied = { ok: false, code: "NOT_FOUND_OR_DENIED" } as const;

describe("describeAccess and the management.inspect permission", () => {
	test("defaults inspect to the members permission", async () => {
		const { definition, describeAs } = setup();
		expect(String(definition.resources.project?.management.inspect)).toBe("project:manage_members");
		const described = await describeAs(manager);
		if (!described.ok) throw new Error("the members manager must inspect by default");
		expect(described.access.invitations).toBeUndefined();
		expect(Object.hasOwn(described.access, "invitations")).toBe(false);
		await expect(describeAs(auditor)).resolves.toEqual(denied);
		await expect(describeAs(viewer)).resolves.toEqual(denied);
	});

	test("lets a member holding a separate inspect permission read it without invitations", async () => {
		const { describeAs, sharing } = setup({ inspect: "project:inspect" });
		await sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR),
			membershipExpiresAt: new Date(start.getTime() + 2 * HOUR),
			idempotencyKey: "invite",
		});
		const described = await describeAs(auditor);
		if (!described.ok) throw new Error("the auditor must inspect through its own permission");
		expect(described.access.owner.subject).toEqual(owner);
		expect(
			described.access.members.map((member) => `${member.subject.type}:${member.role}`),
		).toEqual(["team:viewer", "user:auditor", "user:manager", "user:viewer"]);
		expect(Object.hasOwn(described.access, "invitations")).toBe(false);
		await expect(describeAs(manager)).resolves.toEqual(denied);
		const full = await describeAs(owner);
		if (!full.ok) throw new Error("the owner must inspect");
		expect(full.access.invitations).toHaveLength(1);
		expect(full.access.invitations?.[0]?.membershipExpiresAt).toEqual(
			new Date(start.getTime() + 2 * HOUR),
		);
		expect(Object.isFrozen(full.access)).toBe(true);
	});

	test("rejects an inspect permission the policy does not declare", () => {
		expect(() =>
			defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:manage_members",
							inspect: "project:audit" as never,
						},
						adapter: createMemorySharingAdapter(),
					},
				},
			}),
		).toThrow("Access inspection must name an action declared by the Rolebook policy");
	});

	test("answers a malformed request or an unconfigured type with the uniform denial", async () => {
		const { describeAs } = setup();
		for (const input of [
			null,
			{ resource: "project-a" },
			{ resource: { type: "folder", id: "x" } },
		])
			await expect(describeAs(owner, input)).resolves.toEqual(denied);
		await expect(describeAs(design)).resolves.toEqual(denied);
	});
});

describe("describeAccess fails closed on storage output it cannot trust", () => {
	/** Rewrite the full snapshot the module reads, as faulty storage might return it. */
	const corruptState =
		(rewrite: (state: Record<string, unknown>) => Record<string, unknown>) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async readAccess(input) {
				const state = await memory.readAccess(input);
				return state && (rewrite({ ...state }) as never);
			},
		});
	const extraMembership = (membership: Record<string, unknown>) =>
		corruptState((state) => ({
			...state,
			memberships: [
				...(state.memberships as readonly unknown[]),
				{ subject: invitee, role: "viewer", createdAt: start, createdBy: owner, ...membership },
			],
		}));

	test("refuses a membership or an owner that does not decode", async () => {
		for (const withAdapter of [
			extraMembership({ role: "ghost" }),
			extraMembership({ expiresAt: "2025-02-01" }),
			extraMembership({ createdAt: new Date(Number.NaN) }),
			extraMembership({ createdBy: { type: "user" } }),
			corruptState((state) => ({ ...state, ownership: { subject: owner } })),
		]) {
			await expect(setup({ withAdapter }).describeAs(owner)).resolves.toEqual(denied);
		}
	});

	test("leaves out a membership the adapter returned after its expiry", async () => {
		const { describeAs } = setup({
			withAdapter: extraMembership({ expiresAt: new Date(start.getTime() - 1) }),
		});
		const described = await describeAs(owner);
		if (!described.ok) throw new Error("the owner must inspect");
		expect(described.access.members.some((member) => member.subject.id === invitee.id)).toBe(false);
	});

	test("refuses to describe while the module clock is unusable", async () => {
		const { describeAs } = setup({ sharingClock: { now: () => new Date(Number.NaN) } });
		await expect(describeAs(owner)).resolves.toEqual(denied);
	});

	const pending: SharingInvitation = Object.freeze({
		id: "invitation-1",
		recipient: { type: "subject" as const, subject: invitee },
		role: "viewer",
		tokenDigest: "digest",
		expiresAt: new Date(start.getTime() + HOUR),
		createdAt: start,
		createdBy: owner,
	});
	const listing =
		(invitations: unknown) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			listPendingInvitations: async () => invitations as readonly SharingInvitation[],
		});

	test("refuses an invitation list or entry that does not decode", async () => {
		for (const invitations of [
			{ length: 0 },
			Array.from({ length: 257 }, (_, i) => ({ ...pending, id: String(i) })),
			[{ ...pending, id: "" }],
			[{ ...pending, recipient: { type: "phone" } }],
			[{ ...pending, role: "ghost" }],
			[{ ...pending, expiresAt: "soon" }],
			[{ ...pending, membershipExpiresAt: new Date(Number.NaN) }],
			[pending, Object.create(pending)],
		]) {
			await expect(setup({ withAdapter: listing(invitations) }).describeAs(owner)).resolves.toEqual(
				denied,
			);
		}
	});

	test("lists invitations of the incarnation it authorized, and denies when that one is gone", async () => {
		const seen: unknown[] = [];
		let recreate = false;
		const { describeAs, memory } = setup({
			withAdapter: (memory) => ({
				...memory,
				async listPendingInvitations(input) {
					seen.push(input.incarnationId);
					if (recreate) {
						// A deletion and re-creation between the authorizing read and this one.
						await memory.resourceDeleted({
							tenantId,
							resourceId: project.id,
							actor: owner,
							idempotencyKey: "race",
							occurredAt: start,
						});
						memory.seed({
							tenantId,
							resourceId: project.id,
							resource: trustedResource(project),
							owner,
						});
					}
					return memory.listPendingInvitations(input);
				},
			}),
		});
		const live = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect((await describeAs(owner)).ok).toBe(true);
		expect(seen).toEqual([live?.incarnationId]);
		recreate = true;
		await expect(describeAs(owner)).resolves.toEqual(denied);
		expect(seen[1]).toBe(live?.incarnationId);
	});

	test("refuses a snapshot whose incarnation identifier does not decode", async () => {
		for (const incarnationId of ["", 7, "i".repeat(129)]) {
			const { describeAs } = setup({
				withAdapter: corruptState((state) => ({ ...state, incarnationId })),
			});
			await expect(describeAs(owner)).resolves.toEqual(denied);
		}
		// An adapter from an earlier release names no incarnation; the live one is listed.
		const { describeAs } = setup({
			withAdapter: corruptState(({ incarnationId: _omitted, ...state }) => state),
		});
		expect((await describeAs(owner)).ok).toBe(true);
	});

	test("drops consumed, revoked, and expired invitations an adapter should not have returned", async () => {
		const second = { ...pending, id: "invitation-0" };
		const third = { ...pending, id: "invitation-2", createdAt: new Date(start.getTime() - 1) };
		const { describeAs } = setup({
			withAdapter: listing([
				pending,
				{ ...pending, id: "consumed", consumedAt: start, consumedBy: invitee },
				{ ...pending, id: "revoked", revokedAt: start, revokedBy: owner },
				{ ...pending, id: "expired", expiresAt: start },
				second,
				third,
			]),
		});
		const described = await describeAs(owner);
		if (!described.ok) throw new Error("the owner must inspect");
		expect(described.access.invitations?.map((invitation) => invitation.id)).toEqual([
			"invitation-2",
			"invitation-0",
			"invitation-1",
		]);
		for (const invitation of described.access.invitations ?? [])
			expect(Object.hasOwn(invitation, "tokenDigest")).toBe(false);
	});
});

describe("the read result types", () => {
	test("keep a catalog-typed instance assignable to the general sharing type", () => {
		// Checked by the test type-check: the read results are parameterized by role and action
		// labels, so the new methods' return types do not make `TenantSharing` invariant.
		const general: ResourceSharing<SharingResourceConfigurations> = setup().sharing;
		expect(typeof general.forTenant).toBe("function");
	});
});

describe("AuditHistoryError", () => {
	test("is a RangeError with a stable code", () => {
		const error = new AuditHistoryError("INVALID_LIMIT", "limit must be an integer from 1 to 100");
		expect(error).toBeInstanceOf(RangeError);
		expect(error.name).toBe("AuditHistoryError");
		expect(error.code).toBe("INVALID_LIMIT");
	});
});

describe("createSharing previewCommand and listSubjectAccess", () => {
	test("previews a role change at the top level and refuses what execute refuses", async () => {
		const { sharing } = setup();
		expect(
			await sharing.previewCommand?.({
				tenantId,
				actor: owner,
				command: { kind: "changeRole", resource: project, subject: viewer, role: "manager" },
			}),
		).toEqual({
			ok: true,
			subject: viewer,
			before: { role: "viewer", allowed: { read: true } },
			after: { role: "manager", allowed: { read: true } },
			warnings: [],
		});
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		expect(
			await tenant.previewCommand?.({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR),
			}),
		).toEqual({
			ok: true,
			subject: null,
			before: { role: null, allowed: {} },
			after: { role: null, allowed: {} },
			warnings: ["NO_ACCESS_CHANGE"],
		});
		expect(await tenant.previewCommand?.("grantRole" as never)).toMatchObject({ ok: false });
		expect(
			await tenant.previewCommand?.({
				kind: "revokeMember",
				resource: { type: "folder", id: "f" } as never,
				subject: viewer,
			}),
		).toEqual(denied);
	});

	test("previews ownership transfer, expiring grants, and refusals that read the replay port", async () => {
		const { sharing } = setup();
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		expect(
			await tenant.previewCommand?.({
				kind: "transferOwnership",
				resource: project,
				to: viewer,
				formerOwnerRole: "manager",
			}),
		).toMatchObject({
			ok: true,
			before: { role: "viewer" },
			after: { role: "project_owner" },
			warnings: [],
		});
		expect(
			await tenant.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR),
			}),
		).toMatchObject({ ok: true, after: { role: "viewer", allowed: { read: true } } });
		const transfer = {
			kind: "transferOwnership",
			resource: project,
			to: manager,
			idempotencyKey: "t-1",
		} as const;
		const asViewer = sharing.forTenant({ tenantId, actor: viewer });
		const executed = await asViewer.execute(transfer);
		expect(executed.ok).toBe(false);
		expect(await asViewer.previewCommand?.({ ...transfer, idempotencyKey: "t-2" })).toEqual({
			ok: false,
			code: (executed as { code: string }).code,
		});
		expect(
			await tenant.previewCommand?.({
				kind: "acceptInvitation",
				resource: project,
				token: "x",
			} as never),
		).toEqual({ ok: false, code: "INVALID_COMMAND" });
	});

	test("lists a subject's access at the top level through the strict listing", async () => {
		const { sharing } = setup();
		// This identity offers no strict listing evidence, so the listing refuses rather than
		// answer a partial page.
		await expect(
			sharing.listSubjectAccess?.({
				tenantId,
				actor: owner,
				subject: viewer,
				type: "project",
				limit: 10,
			}) ?? Promise.resolve(),
		).rejects.toBeInstanceOf(AccessListingUnavailableError);
	});
});
