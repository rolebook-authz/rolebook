import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { captureSharingCommand, commandFingerprintPayload } from "../src/commands.js";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemorySharingAdapter,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const editor = { type: "user", id: "editor" } as const;
const reader = { type: "user", id: "reader" } as const;
const project = { type: "project", id: "project-a" } as const;
const ownerContext = Object.freeze({ tenantId, actor: owner });

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function setup(withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter) {
	const memory = createMemorySharingAdapter();
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project),
		owner,
		memberships: [{ subject: reader, role: "viewer" }],
	});
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter: withAdapter?.(memory) ?? memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		mutationWait: async () => undefined,
	});
	const tenant = sharing.forTenant(ownerContext);
	const revision = async () => {
		const described = await tenant.describeAccess({ resource: project });
		if (!described.ok) throw new Error("not readable");
		return described.access.sharingRevision;
	};
	const memberIds = async () => {
		const described = await tenant.describeAccess({ resource: project });
		return described.ok ? described.access.members.map((member) => member.subject.id).sort() : [];
	};
	return { sharing, tenant, revision, memberIds };
}

function grant(subject: { type: string; id: string }, key: string, expected?: unknown) {
	const base = {
		kind: "grantRole" as const,
		resource: project,
		subject,
		role: "viewer" as const,
		idempotencyKey: key,
	};
	return expected === undefined ? base : { ...base, expectedSharingRevision: expected as string };
}

describe("capture", () => {
	test("keeps a valid precondition and refuses a malformed one rather than dropping it", () => {
		const captured = captureSharingCommand(grant(viewer, "k", "7"));
		expect(captured.ok && captured.command.expectedSharingRevision).toBe("7");
		const absent = captureSharingCommand(grant(viewer, "k"));
		expect(absent.ok && Object.hasOwn(absent.command, "expectedSharingRevision")).toBe(false);
		for (const malformed of [null, "", 7, "x".repeat(129), { toString: () => "7" }])
			expect(captureSharingCommand(grant(viewer, "k", malformed))).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
	});

	test("is not part of the idempotency identity", () => {
		const plain = captureSharingCommand(grant(viewer, "k"));
		const conditional = captureSharingCommand(grant(viewer, "k", "7"));
		if (!plain.ok || !conditional.ok) throw new Error("capture failed");
		expect(commandFingerprintPayload(ownerContext, conditional.command)).toBe(
			commandFingerprintPayload(ownerContext, plain.command),
		);
	});
});

describe("execution", () => {
	test("applies at the expected revision and refuses a moved one, for every member command", async () => {
		const { tenant, revision, memberIds } = setup();
		const r1 = await revision();
		expect(await tenant.execute(grant(viewer, "g", r1))).toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		// r1 is stale now.
		for (const command of [
			grant(editor, "g-stale", r1),
			{
				kind: "changeRole" as const,
				resource: project,
				subject: reader,
				role: "viewer" as const,
				idempotencyKey: "c-stale",
				expectedSharingRevision: r1,
			},
			{
				kind: "revokeMember" as const,
				resource: project,
				subject: reader,
				idempotencyKey: "r-stale",
				expectedSharingRevision: r1,
			},
		])
			expect({ kind: command.kind, result: await tenant.execute(command) }).toEqual({
				kind: command.kind,
				result: { ok: false, code: "SHARING_REVISION_CHANGED" },
			});
		expect(await memberIds()).toEqual(["reader", "viewer"]);
		expect(
			await tenant.execute({
				kind: "revokeMember",
				resource: project,
				subject: reader,
				idempotencyKey: "r-current",
				expectedSharingRevision: await revision(),
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(await memberIds()).toEqual(["viewer"]);
	});

	test("a write that loses the race in the commit is refused, not retried into a newer revision", async () => {
		let race: (() => Promise<unknown>) | undefined;
		let applies = 0;
		const { tenant, revision, memberIds } = setup((memory) => ({
			...memory,
			applyMutation: async (request) => {
				applies += 1;
				const intervene = race;
				race = undefined;
				await intervene?.();
				return memory.applyMutation(request);
			},
		}));
		const read = await revision();
		race = () => tenant.execute(grant(editor, "intervening"));
		expect(await tenant.execute(grant(viewer, "raced", read))).toEqual({
			ok: false,
			code: "SHARING_REVISION_CHANGED",
		});
		// One conflicted commit at `read`, the intervening one, and no further attempt.
		expect(applies).toBe(2);
		expect(await memberIds()).toEqual(["editor", "reader"]);
	});

	test("a committed command replays after its revision moved; another command under its key conflicts", async () => {
		const { tenant, revision } = setup();
		const read = await revision();
		const first = await tenant.execute(grant(viewer, "once", read));
		if (!first.ok) throw new Error("not applied");
		await tenant.execute(grant(editor, "later"));
		expect(await tenant.execute(grant(viewer, "once", read))).toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			sharingRevision: first.sharingRevision,
		});
		expect(await tenant.execute(grant({ type: "user", id: "other" }, "once", read))).toEqual({
			ok: false,
			code: "CONFLICT",
		});
	});

	test("authorization is decided first, so a refused actor learns nothing about the revision", async () => {
		const { sharing, revision, memberIds } = setup();
		const current = await revision();
		const asReader = sharing.forTenant({ tenantId, actor: reader });
		const plain = await asReader.execute(grant(viewer, "reader-plain"));
		expect(plain.ok).toBe(false);
		for (const expected of [current, "999"])
			expect(await asReader.execute(grant(viewer, `reader-${expected}`, expected))).toEqual(plain);
		const foreign = sharing.forTenant({ tenantId: "workspace-b", actor: owner });
		for (const expected of [current, "999"])
			expect(await foreign.execute(grant(viewer, `foreign-${expected}`, expected))).toEqual({
				ok: false,
				code: "NOT_TENANT_MEMBER",
			});
		expect(await memberIds()).toEqual(["reader"]);
	});
});
