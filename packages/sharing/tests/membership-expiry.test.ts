import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import { captureSharingCommand, commandFingerprintPayload } from "../src/commands.js";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingClock,
	type SharingMembership,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const editor = { type: "user", id: "editor" } as const;
const project = { type: "project", id: "project-a" } as const;
const context = Object.freeze({ tenantId, actor: owner });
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
		};
	},
	async matchesInvitationRecipient(input) {
		return (
			input.recipient.type === "subject" &&
			input.recipient.subject.type === input.principal.subject.type &&
			input.recipient.subject.id === input.principal.subject.id
		);
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

/**
 * A sharing instance over the memory adapter. `withAdapter` wraps the adapter the module sees, to
 * reproduce storage that does not keep the expiry rules itself; `sharingClock` lets the module's
 * clock differ from the adapter's.
 */
function setup(
	options: {
		readonly withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter;
		readonly sharingClock?: SharingClock;
	} = {},
) {
	const clock = new Clock();
	const memory = createMemorySharingAdapter({ clock });
	memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	const adapter = options.withAdapter?.(memory) ?? memory;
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
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock: options.sharingClock ?? clock,
		mutationWait: async () => undefined,
	});
	return { clock, memory, sharing };
}

function membershipOf(
	memberships: readonly SharingMembership[] | undefined,
	subject: ResourceRef,
): SharingMembership | undefined {
	return memberships?.find(
		(membership) =>
			membership.subject.type === subject.type && membership.subject.id === subject.id,
	);
}

describe("command capture of membership expiry fields", () => {
	const grant = { kind: "grantRole", resource: project, subject: viewer, role: "viewer" };
	const change = { ...grant, kind: "changeRole" };
	const invite = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "subject", subject: viewer },
		role: "viewer",
		expiresAt: new Date(start.getTime() + HOUR),
	};

	test("captures a Date as a primitive timestamp that later changes cannot reach", () => {
		const expiresAt = new Date(start.getTime() + HOUR);
		const membershipExpiresAt = new Date(start.getTime() + 2 * HOUR);
		const granted = captureSharingCommand({ ...grant, expiresAt, idempotencyKey: "g" });
		const invited = captureSharingCommand({ ...invite, membershipExpiresAt, idempotencyKey: "i" });
		expiresAt.setTime(0);
		membershipExpiresAt.setTime(0);
		expect(granted).toMatchObject({ ok: true, command: { expiresAt: start.getTime() + HOUR } });
		expect(invited).toMatchObject({
			ok: true,
			command: { membershipExpiresAt: start.getTime() + 2 * HOUR },
		});
	});

	test("keeps an absent expiry absent and a changeRole null as null", () => {
		const permanent = captureSharingCommand({ ...grant, idempotencyKey: "g" });
		const kept = captureSharingCommand({ ...change, idempotencyKey: "c" });
		const cleared = captureSharingCommand({ ...change, expiresAt: null, idempotencyKey: "c" });
		const open = captureSharingCommand({ ...invite, idempotencyKey: "i" });
		expect(permanent.ok && Object.hasOwn(permanent.command, "expiresAt")).toBe(false);
		expect(kept.ok && Object.hasOwn(kept.command, "expiresAt")).toBe(false);
		expect(cleared).toMatchObject({ ok: true, command: { expiresAt: null } });
		expect(open.ok && Object.hasOwn(open.command, "membershipExpiresAt")).toBe(false);
	});

	test("refuses a malformed expiry with MEMBERSHIP_EXPIRY_INVALID", () => {
		const malformed: readonly unknown[] = [
			"2025-01-02T00:00:00.000Z",
			start.getTime() + HOUR,
			{ getTime: () => start.getTime() + HOUR },
			new Date(Number.NaN),
		];
		for (const value of malformed) {
			for (const command of [
				{ ...grant, expiresAt: value },
				{ ...change, expiresAt: value },
				{ ...invite, membershipExpiresAt: value },
			]) {
				expect(captureSharingCommand({ ...command, idempotencyKey: "k" })).toEqual({
					ok: false,
					code: "MEMBERSHIP_EXPIRY_INVALID",
				});
			}
		}
		// `null` clears an expiry only on a role change; a grant or invitation has none to clear.
		for (const command of [
			{ ...grant, expiresAt: null },
			{ ...invite, membershipExpiresAt: null },
		]) {
			expect(captureSharingCommand({ ...command, idempotencyKey: "k" })).toEqual({
				ok: false,
				code: "MEMBERSHIP_EXPIRY_INVALID",
			});
		}
	});

	test("fingerprints every expiry state distinctly", () => {
		const fingerprint = (command: Record<string, unknown>) => {
			const captured = captureSharingCommand({ ...command, idempotencyKey: "k" });
			if (!captured.ok) throw new Error(`capture failed: ${captured.code}`);
			return commandFingerprintPayload(context, captured.command);
		};
		const soon = new Date(start.getTime() + HOUR);
		const later = new Date(start.getTime() + 2 * HOUR);
		const grants = [grant, { ...grant, expiresAt: soon }, { ...grant, expiresAt: later }];
		const changes = [change, { ...change, expiresAt: null }, { ...change, expiresAt: soon }];
		const invites = [invite, { ...invite, membershipExpiresAt: later }];
		for (const family of [grants, changes, invites]) {
			const payloads = family.map(fingerprint);
			expect(new Set(payloads).size).toBe(family.length);
		}
		// A permanent grant or invitation omits the field entirely, exactly as before expiries.
		expect(Object.hasOwn(JSON.parse(fingerprint(grant)).command, "expiresAt")).toBe(false);
		expect(Object.hasOwn(JSON.parse(fingerprint(change)).command, "expiresAt")).toBe(false);
		expect(Object.hasOwn(JSON.parse(fingerprint(invite)).command, "membershipExpiresAt")).toBe(
			false,
		);
		expect(JSON.parse(fingerprint({ ...grant, expiresAt: soon })).command.expiresAt).toBe(
			soon.getTime(),
		);
		expect(JSON.parse(fingerprint({ ...change, expiresAt: null })).command.expiresAt).toBeNull();
		expect(
			JSON.parse(fingerprint({ ...invite, membershipExpiresAt: later })).command
				.membershipExpiresAt,
		).toBe(later.getTime());
	});

	test("fingerprints a permanent grant and invitation exactly as before expiries existed", () => {
		const fingerprint = (command: Record<string, unknown>) => {
			const captured = captureSharingCommand({ ...command, idempotencyKey: "k" });
			if (!captured.ok) throw new Error(`capture failed: ${captured.code}`);
			return commandFingerprintPayload(context, captured.command);
		};
		const actor = { type: owner.type, id: owner.id };
		const resource = { type: project.type, id: project.id };
		// The pre-upgrade payloads, spelled out: no expiry key at all.
		expect(fingerprint(grant)).toBe(
			JSON.stringify({
				tenantId,
				actor,
				command: {
					kind: "grantRole",
					resource,
					subject: { type: viewer.type, id: viewer.id },
					role: "viewer",
				},
			}),
		);
		expect(fingerprint(invite)).toBe(
			JSON.stringify({
				tenantId,
				actor,
				command: {
					kind: "issueInvitation",
					resource,
					recipient: { type: "subject", subject: { type: viewer.type, id: viewer.id } },
					role: "viewer",
					expiresAt: invite.expiresAt.getTime(),
				},
			}),
		);
	});

	test("reports a reused idempotency key with a different expiry as a conflict", async () => {
		const { sharing } = setup();
		const ownerTenant = sharing.forTenant(context);
		const command = {
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR),
			idempotencyKey: "grant-once",
		} as const;
		await expect(ownerTenant.execute(command)).resolves.toMatchObject({ code: "APPLIED" });
		await expect(ownerTenant.execute(command)).resolves.toMatchObject({ code: "ALREADY_APPLIED" });
		await expect(
			ownerTenant.execute({ ...command, expiresAt: new Date(start.getTime() + 2 * HOUR) }),
		).resolves.toMatchObject({ code: "CONFLICT" });
	});

	test("answers a retried grant or role change whose expiry has since passed from its record", async () => {
		const { clock, memory, sharing } = setup();
		const ownerTenant = sharing.forTenant(context);
		const grant = {
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR),
			idempotencyKey: "short-grant",
		} as const;
		const change = {
			...grant,
			kind: "changeRole",
			expiresAt: new Date(start.getTime() + 2 * HOUR),
			idempotencyKey: "short-change",
		} as const;
		const applied = await ownerTenant.execute(grant);
		expect(applied).toMatchObject({ ok: true, code: "APPLIED" });
		const changed = await ownerTenant.execute(change);
		expect(changed).toMatchObject({ ok: true, code: "APPLIED" });
		const audits = memory.readAudit().length;

		// Both expiries are now in the past, so preparing either command again would refuse it.
		clock.value = new Date(start.getTime() + 3 * HOUR);
		await expect(ownerTenant.execute(grant)).resolves.toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			sharingRevision: applied.ok ? applied.sharingRevision : "",
		});
		await expect(ownerTenant.execute(change)).resolves.toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			sharingRevision: changed.ok ? changed.sharingRevision : "",
		});
		// A reused key with another expiry conflicts; an unused key is refused on its expiry.
		await expect(
			ownerTenant.execute({ ...grant, expiresAt: new Date(start.getTime() + 2 * HOUR) }),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		await expect(ownerTenant.execute({ ...grant, idempotencyKey: "fresh" })).resolves.toEqual({
			ok: false,
			code: "MEMBERSHIP_EXPIRY_INVALID",
		});
		expect(memory.readAudit()).toHaveLength(audits);
	});

	test("refuses a malformed expiry through execute before any callback", async () => {
		const { memory, sharing } = setup();
		await expect(
			sharing.forTenant(context).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "viewer",
				expiresAt: "tomorrow" as never,
				idempotencyKey: "malformed",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBERSHIP_EXPIRY_INVALID" });
		expect(memory.readAudit().filter((event) => event.action !== "resource.initialized")).toEqual(
			[],
		);
	});
});

describe("the module skips memberships that have expired", () => {
	/** An adapter that returns one extra membership for `viewer`, as storage without expiry would. */
	const withMembership =
		(membership: Partial<SharingMembership> & Record<string, unknown>) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async readAccess(input) {
				const state = await memory.readAccess(input);
				return (
					state && {
						...state,
						memberships: [
							...state.memberships,
							{
								subject: viewer,
								role: "viewer",
								createdAt: start,
								createdBy: owner,
								...membership,
							} as SharingMembership,
						],
					}
				);
			},
		});
	const readAs = (sharing: ReturnType<typeof setup>["sharing"]) =>
		sharing.forTenant({ tenantId, actor: viewer }).authorize({ resource: project, action: "read" });

	test("grants through a membership until its expiry and nothing at it", async () => {
		const { clock, sharing } = setup({
			withAdapter: withMembership({ expiresAt: new Date(start.getTime() + HOUR) }),
		});
		await expect(readAs(sharing)).resolves.toMatchObject({ allowed: true });
		clock.value = new Date(start.getTime() + HOUR);
		await expect(readAs(sharing)).resolves.toMatchObject({ allowed: false });
	});

	test("fails the binding closed on an expiry or clock reading that is not an instant", async () => {
		for (const expiresAt of ["2025-01-02", new Date(Number.NaN)]) {
			const { sharing } = setup({ withAdapter: withMembership({ expiresAt: expiresAt as Date }) });
			const decision = await readAs(sharing);
			expect(decision.allowed).toBe(false);
			expect(decision.decision).toBeUndefined();
		}
		const brokenClock = { now: () => new Date(Number.NaN) };
		const { sharing } = setup({
			withAdapter: withMembership({ expiresAt: new Date(start.getTime() + HOUR) }),
			sharingClock: brokenClock,
		});
		const decision = await readAs(sharing);
		expect(decision.allowed).toBe(false);
		expect(decision.decision).toBeUndefined();
	});

	test("reads the clock only for a membership that carries an expiry", async () => {
		let readings = 0;
		const counting = {
			now: () => {
				readings += 1;
				return new Date(start);
			},
		};
		const permanent = setup({ withAdapter: withMembership({}), sharingClock: counting });
		await expect(readAs(permanent.sharing)).resolves.toMatchObject({ allowed: true });
		expect(readings).toBe(0);
	});
});

describe("membership expiry through the memory adapter", () => {
	test("stores a grant's expiry and lets an expired member be granted again", async () => {
		const { clock, memory, sharing } = setup();
		const ownerTenant = sharing.forTenant(context);
		const expiresAt = new Date(start.getTime() + HOUR);
		await ownerTenant.execute({
			kind: "grantRole",
			resource: project,
			subject: editor,
			role: "viewer",
			expiresAt,
			idempotencyKey: "grant-expiring",
		});
		const read = () =>
			memory.readAccess({ tenantId, resourceId: project.id, requiredEligibleSubjects: [owner] });
		expect(membershipOf((await read())?.memberships, editor)?.expiresAt).toEqual(expiresAt);
		await expect(
			ownerTenant.execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-live",
			}),
		).resolves.toMatchObject({ code: "MEMBER_ALREADY_EXISTS" });
		clock.value = expiresAt;
		expect(membershipOf((await read())?.memberships, editor)).toBeUndefined();
		await expect(
			ownerTenant.execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-again",
			}),
		).resolves.toMatchObject({ code: "APPLIED" });
		expect(membershipOf((await read())?.memberships, editor)?.expiresAt).toBeUndefined();
	});

	test("refuses every expiry read and mutation while the adapter clock is not finite", async () => {
		let now = Number.NaN;
		const memory = createMemorySharingAdapter({ clock: { now: () => new Date(now) } });
		const expiresAt = new Date(start.getTime() + HOUR);
		// Seeding without an explicit instant reads the clock too.
		expect(() =>
			memory.seed({
				tenantId,
				resourceId: "unseeded",
				resource: trustedResource({ ...project, id: "unseeded" }),
				owner,
			}),
		).toThrow(new RangeError("Sharing clock returned a non-finite time"));
		memory.seed({
			tenantId,
			resourceId: project.id,
			resource: trustedResource(project),
			owner,
			createdAt: start,
			memberships: [{ subject: viewer, role: "viewer", expiresAt }],
		});
		const read = { tenantId, resourceId: project.id, requiredEligibleSubjects: [owner] };
		await expect(memory.readAccess(read)).rejects.toThrow(
			new RangeError("Sharing clock returned a non-finite time"),
		);
		await expect(memory.readAccessBatch({ ...read, resourceIds: [project.id] })).rejects.toThrow(
			RangeError,
		);
		await expect(
			memory.applyMutation({
				tenantId,
				resourceId: project.id,
				expectedResourceVersion: "1",
				expectedSharingRevision: "1",
				actor: owner,
				requiredEligibleSubjects: [],
				mutation: { kind: "grantRole", subject: viewer, role: "editor" },
				audit: {
					id: "audit-1",
					tenantId,
					resourceType: project.type,
					resourceId: project.id,
					actor: owner,
					action: "member.granted",
					subject: viewer,
					occurredAt: start,
					idempotencyKey: "grant",
				},
				idempotencyKey: "grant",
				idempotencyFingerprint: "grant",
			}),
		).rejects.toThrow(new RangeError("Sharing clock returned a non-finite time"));
		// Nothing was dropped or replaced: with a usable clock the membership is still there.
		now = start.getTime();
		const state = await memory.readAccess(read);
		expect(state?.sharingRevision).toBe("1");
		expect(membershipOf(state?.memberships, viewer)).toMatchObject({ role: "viewer", expiresAt });
	});

	test("keeps an issued invitation's membership expiry on the stored invitation", async () => {
		const { memory, sharing } = setup();
		const membershipExpiresAt = new Date(start.getTime() + 3 * HOUR);
		const issued = await sharing.forTenant(context).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: viewer },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR),
			membershipExpiresAt,
			idempotencyKey: "invite",
		});
		if (!issued.ok || !issued.invitation) throw new Error("the owner must issue the invitation");
		const stored = await memory.readInvitation({
			tenantId,
			resourceId: project.id,
			invitationId: issued.invitation.id,
		});
		expect(stored?.membershipExpiresAt).toEqual(membershipExpiresAt);
		expect(stored?.membershipExpiresAt).not.toBe(membershipExpiresAt);
	});
});
