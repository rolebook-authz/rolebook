import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner: ResourceRef = { type: "user", id: "owner" };
const viewer: ResourceRef = { type: "user", id: "viewer" };
const outsider: ResourceRef = { type: "user", id: "outsider" };
const blocked: ResourceRef = { type: "user", id: "blocked" };
const teammate: ResourceRef = { type: "user", id: "teammate" };
const team: ResourceRef = { type: "team", id: "outsiders" };
const blockers: ResourceRef = { type: "team", id: "blockers" };
const blockedTeammate: ResourceRef = { type: "user", id: "blocked-teammate" };
const readers: ResourceRef = { type: "team", id: "readers" };
const reader: ResourceRef = { type: "user", id: "reader" };
const known = [
	owner,
	viewer,
	outsider,
	blocked,
	teammate,
	team,
	blockers,
	blockedTeammate,
	readers,
	reader,
];
const secret = { type: "doc", id: "secret-doc" } as const;
const missing = { type: "doc", id: "no-such-doc" } as const;

const policy = definePolicy({
	resources: {
		doc: {
			actions: ["view", "edit", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		doc_owner: { scope: "doc", rules: [{ effect: "allow", permission: "doc:*" }] },
		doc_viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:view" }] },
		doc_blocked: { scope: "doc", rules: [{ effect: "deny", permission: "doc:*" }] },
		doc_member_manager: {
			scope: "doc",
			rules: [{ effect: "allow", permission: "doc:manage_members" }],
		},
	},
});

/** `outsiderRoles` are assigned to the outsider on the private resource by the identity adapter. */
function fixture(outsiderRoles: readonly string[] = []) {
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ tenantId: requested, subject }) {
			const match = known.find((ref) => ref.type === subject.type && ref.id === subject.id);
			return {
				eligible: requested === tenantId && match !== undefined,
				subject: match ?? subject,
				tenantScope: { type: "workspace", id: requested },
				...(match === team || match === blockers || match === readers ? { group: true } : {}),
				...(match === reader ? { groups: [readers] } : {}),
				...(match === teammate ? { groups: [team] } : {}),
				...(match === blockedTeammate ? { groups: [blockers] } : {}),
				assignments:
					match === outsider
						? outsiderRoles.map((role) => ({
								subject: outsider,
								role,
								scope: { resource: secret, appliesTo: "self" as const },
							}))
						: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapter = createMemorySharingAdapter();
	adapter.seed({
		tenantId,
		resourceId: secret.id,
		resource: trustedResource(secret, [], {}),
		owner,
		memberships: [
			{ subject: viewer, role: "viewer" },
			{ subject: blocked, role: "blocked" },
			{ subject: blockers, role: "blocked" },
			{ subject: readers, role: "viewer" },
		],
	});
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				doc: {
					memberRoles: { viewer: "doc_viewer", blocked: "doc_blocked" },
					ownershipRole: "doc_owner",
					actions: { view: "doc:view", edit: "doc:edit" },
					management: {
						members: "doc:manage_members",
						invitations: "doc:manage_invitations",
						ownership: "doc:transfer_ownership",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	});
	let keys = 0;
	return (actor: ResourceRef) => {
		const tenant = sharing.forTenant({ tenantId, actor });
		return {
			authorize: (resource: typeof secret | typeof missing, action: "view" | "edit") =>
				tenant.authorize({ resource, action }),
			execute: (command: Parameters<typeof tenant.execute>[0]) => tenant.execute(command),
			grant: (resource: typeof secret | typeof missing, subject: ResourceRef) =>
				tenant.execute({
					kind: "grantRole",
					resource,
					subject,
					role: "viewer",
					idempotencyKey: `grant-${++keys}`,
				}),
			transfer: (resource: typeof secret | typeof missing, to: ResourceRef) =>
				tenant.execute({
					kind: "transferOwnership",
					resource,
					to,
					idempotencyKey: `transfer-${++keys}`,
				}),
		};
	};
}

/** Every command kind, aimed at one resource, as a caller probing IDs would send it. */
const probes = (resource: typeof secret | typeof missing, key: string) =>
	[
		{ kind: "grantRole", resource, subject: viewer, role: "viewer", idempotencyKey: key },
		{ kind: "changeRole", resource, subject: viewer, role: "viewer", idempotencyKey: key },
		{ kind: "revokeMember", resource, subject: viewer, idempotencyKey: key },
		{ kind: "revokeMember", resource, subject: team, idempotencyKey: key },
		{ kind: "transferOwnership", resource, to: viewer, idempotencyKey: key },
		{
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: viewer },
			role: "viewer",
			expiresAt: new Date(Date.now() + 60_000),
			idempotencyKey: key,
		},
		{ kind: "acceptInvitation", resource, token: "invitation.secret", idempotencyKey: key },
		{ kind: "revokeInvitation", resource, invitationId: "invitation", idempotencyKey: key },
	] as const;

describe("existence disclosure", () => {
	test("a tenant member with no access cannot tell a private resource from a missing one", async () => {
		const as = fixture();
		// The owner's key is recorded on the private resource, so a probe that reuses it would see a
		// conflict there if idempotency records answered before authorization.
		expect(
			await as(owner).execute({
				kind: "grantRole",
				resource: secret,
				subject: outsider,
				role: "viewer",
				idempotencyKey: "shared-key",
			}),
		).toMatchObject({ ok: true });
		expect(
			await as(owner).execute({
				kind: "revokeMember",
				resource: secret,
				subject: outsider,
				idempotencyKey: "owner-revokes",
			}),
		).toMatchObject({ ok: true });
		for (const actor of [outsider, teammate]) {
			const stranger = as(actor);
			expect(await stranger.authorize(secret, "view")).toEqual(
				await stranger.authorize(missing, "view"),
			);
			for (const key of ["fresh-key", "shared-key"]) {
				const onSecret = probes(secret, key);
				const onMissing = probes(missing, key);
				for (const [index, command] of onSecret.entries()) {
					const answer = await stranger.execute(command as never);
					expect(answer.ok).toBe(false);
					expect(answer).toEqual(await stranger.execute(onMissing[index] as never));
				}
			}
		}
	});

	test("a caller who holds some access keeps the more useful FORBIDDEN", async () => {
		const as = fixture();
		const reader = as(viewer);
		expect(await reader.authorize(secret, "view")).toMatchObject({ allowed: true });
		expect(await reader.authorize(secret, "edit")).toMatchObject({
			allowed: false,
			code: "FORBIDDEN",
			decision: { code: "NOT_GRANTED" },
		});
		expect(await reader.grant(secret, outsider)).toEqual({ ok: false, code: "FORBIDDEN" });
		expect(await reader.transfer(secret, viewer)).toEqual({ ok: false, code: "FORBIDDEN" });
		// The same caller still cannot probe IDs it holds nothing on.
		expect(await reader.authorize(missing, "edit")).toEqual({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("a member the resource is shared with keeps FORBIDDEN, even under a deny", async () => {
		const denied = fixture()(blocked);
		expect(await denied.authorize(secret, "view")).toMatchObject({
			allowed: false,
			code: "FORBIDDEN",
			decision: { code: "EXPLICIT_DENY" },
		});
		expect(await denied.grant(secret, viewer)).toEqual({ ok: false, code: "FORBIDDEN" });
		expect(await denied.authorize(missing, "view")).toEqual({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("a deny the identity adapter assigns a stranger still hides existence", async () => {
		const denied = fixture(["doc_blocked"])(outsider);
		for (const resource of [secret, missing]) {
			expect(await denied.authorize(resource, "view")).toEqual({
				allowed: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});

	test("a stranger whose own assignment is faulty learns nothing either", async () => {
		const faulty = fixture(["doc_renamed_away"])(outsider);
		expect(await faulty.authorize(secret, "view")).toEqual({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(await faulty.grant(secret, viewer)).toEqual(await faulty.grant(missing, viewer));
	});

	test("a relationship through a group or a held permission keeps FORBIDDEN", async () => {
		const as = fixture();
		// Related only through a group whose role denies everything.
		const groupBlocked = as(blockedTeammate);
		expect(await groupBlocked.authorize(secret, "view")).toMatchObject({
			allowed: false,
			code: "FORBIDDEN",
			decision: { code: "EXPLICIT_DENY" },
		});
		expect(await groupBlocked.grant(secret, viewer)).toEqual({ ok: false, code: "FORBIDDEN" });
		// Reusing a key another command recorded, while un-sharing one's own group without the right
		// to, is no replay: it is denied, so it reveals nothing about the key either.
		expect(
			await as(owner).execute({
				kind: "grantRole",
				resource: secret,
				subject: outsider,
				role: "viewer",
				idempotencyKey: "recorded-key",
			}),
		).toMatchObject({ ok: true });
		expect(
			await as(reader).execute({
				kind: "revokeMember",
				resource: secret,
				subject: readers,
				idempotencyKey: "recorded-key",
			}),
		).toEqual({ ok: false, code: "FORBIDDEN" });
		// Not a member, but the identity adapter grants an action or a management permission here.
		for (const role of ["doc_viewer", "doc_member_manager"]) {
			const holder = fixture([role])(outsider);
			expect(await holder.transfer(secret, viewer)).toEqual({ ok: false, code: "FORBIDDEN" });
			expect(await holder.transfer(missing, viewer)).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});

	test("an actor's own committed command still replays after it lost every relationship", async () => {
		// Documented exception: the key is bound to the actor, who learned the resource existed by
		// making the change, so the replay discloses nothing new and keeps retries idempotent.
		const as = fixture();
		const transfer = {
			kind: "transferOwnership",
			resource: secret,
			to: viewer,
			idempotencyKey: "owner-hands-over",
		} as const;
		expect(await as(owner).execute(transfer)).toMatchObject({ ok: true, code: "APPLIED" });
		expect(await as(owner).authorize(secret, "view")).toEqual({
			allowed: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(await as(owner).execute(transfer)).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		// Any other key from the former owner is answered as for a missing resource.
		expect(await as(owner).execute({ ...transfer, idempotencyKey: "owner-tries-again" })).toEqual(
			await as(owner).execute({
				...transfer,
				resource: missing,
				idempotencyKey: "owner-tries-again",
			}),
		);
		// The replay is bound to the actor: anyone else sending the identical command under the same key,
		// as a client deriving keys predictably would, gets the answer for any other attempt.
		for (const actor of [outsider, teammate]) {
			expect(await as(actor).execute(transfer)).toEqual(
				await as(actor).execute({ ...transfer, resource: missing }),
			);
		}
		expect(await as(blocked).execute(transfer)).toEqual({ ok: false, code: "FORBIDDEN" });
	});
});
