import { definePolicy, type RoleAssignment } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFixture,
	type SharingAdapterContractSubject,
	sharingAdapterContractSubjects,
} from "../fixtures.js";
import { revisionedFixtureIdentity } from "../page-observer.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	owner,
	rejectsWithInvalidCursor,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/*
 * ROLEBOOK-33 `listAccess()` over a storage adapter. These cases build their own sharing instance
 * over the fixture's adapter and clock, with the policy below, so one seeded world exercises
 * ownership, direct memberships, a team membership, identity-adapter assignments, a deny that
 * removes every action, expiry, and a second tenant on every adapter. Every answer is judged
 * against `permissions()` on the same instance.
 */

const team = Object.freeze({ type: "team", id: "access_team" });

const policy = definePolicy({
	// No parent: the contract fixtures' resources carry no ancestors.
	resources: { project: { actions: ["read", "comment", "manage"] } },
	roles: {
		access_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		access_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		// Only a non-read action.
		access_commenter: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:comment" }],
		},
		// A deny that removes every action.
		access_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
	},
});

const actionLabels = Object.freeze(["read", "comment", "manage"] as const);

function assignment(
	subject: SharingAdapterContractSubject,
	role: string,
	resourceId: string,
): RoleAssignment {
	return Object.freeze({
		subject: Object.freeze({ type: subject.type, id: subject.id }),
		role,
		scope: Object.freeze({
			resource: Object.freeze({ type: "project", id: resourceId }),
			appliesTo: "self" as const,
		}),
	});
}

/** Assignments the identity adapter reports, by subject ID, in `tenant_a`. */
const assignments: Readonly<Record<string, readonly RoleAssignment[]>> = Object.freeze({
	viewer: Object.freeze([assignment(viewer, "access_viewer", "access_assigned")]),
	editor: Object.freeze([assignment(editor, "access_blocked", "access_denied")]),
});

const eligibleIds: ReadonlySet<string> = new Set([owner.id, editor.id, viewer.id, invitee.id]);

/** The listAccess contracts' invitation rule: a subject recipient matches exactly that subject. */
export async function matchesSubjectRecipient(
	input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
): Promise<boolean> {
	return (
		input.recipient.type === "subject" &&
		input.recipient.subject.type === input.principal.subject.type &&
		input.recipient.subject.id === input.principal.subject.id
	);
}

/** A sharing instance over the fixture's adapter and clock with this file's policy. */
function accessSharing(
	test: SharingAdapterContractFixture,
	listingCursorKey: string,
): ResourceSharing<SharingResourceConfigurations> {
	return createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "access_viewer", editor: "access_commenter" },
					ownershipRole: "access_owner",
					actions: { read: "project:read", comment: "project:comment", manage: "project:manage" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter: test.adapter,
				},
			},
		}),
		// The case's identity never changes, so one revision is its whole evidence for strict pages.
		identity: revisionedFixtureIdentity((input): TenantPrincipal => {
			const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
			return Object.freeze({
				eligible:
					input.tenantId === tenantA && subject.type === "user" && eligibleIds.has(subject.id),
				subject,
				tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
				assignments: assignments[subject.id] ?? Object.freeze([]),
				...(subject.id === viewer.id ? { groups: Object.freeze([team]) } : {}),
			});
		}, matchesSubjectRecipient),
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock: { now: () => test.now() },
		listingCursorKey,
	});
}

/** Every resource ID the world seeds, plus one that does not exist. */
const tenantAIds = Object.freeze([
	"access_viewer_res",
	"access_commenter_res",
	"access_team_res",
	"access_expiring",
	"access_denied",
	"access_editor_res",
	"access_assigned",
	"access_private",
]);
/** Seeded only for the expiry transition, after every live comparison. */
const EXPIRING_SOON_ID = "access_expiring_soon";
const probedIds = Object.freeze([
	...tenantAIds,
	EXPIRING_SOON_ID,
	"access_other_tenant",
	"access_missing",
]);

/**
 * `access_expiring` stays live for the whole case: an hour ahead of BOTH the fixture clock and real
 * time. A backend whose strict pages judge expiry by its database clock (PostgreSQL, SQLite) reads
 * real time while `permissions()` reads the fixture clock, so no long comparison may straddle an
 * expiry. The expiry transition is proven separately, on `access_expiring_soon`.
 */
const LIVE_FOR_CASE_MS = 3_600_000;
/** How far ahead of both clocks `access_expiring_soon` expires; only real time must pass it. */
const EXPIRING_SOON_MS = 1_000;

async function seedWorld(test: SharingAdapterContractFixture): Promise<Date> {
	const later = new Date(Math.max(test.now().getTime(), Date.now()) + LIVE_FOR_CASE_MS);
	await test.seed("access_viewer_res", [{ subject: viewer, role: "viewer" }]);
	await test.seed("access_commenter_res", [{ subject: viewer, role: "editor" }]);
	await test.seed("access_team_res", [{ subject: team, role: "editor" }]);
	await test.seed("access_expiring", [{ subject: viewer, role: "viewer", expiresAt: later }]);
	await test.seed("access_denied", [{ subject: editor, role: "viewer" }]);
	await test.seed("access_editor_res", [{ subject: editor, role: "editor" }]);
	await test.seed("access_assigned");
	await test.seed("access_private");
	await test.seedInTenant?.(tenantB, "access_other_tenant");
	return later;
}

/** A JSON form with object keys sorted, so two structurally equal entries compare equal. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, current: unknown) =>
		current && typeof current === "object" && !Array.isArray(current)
			? Object.fromEntries(
					Object.keys(current)
						.sort()
						.map((key) => [key, (current as Record<string, unknown>)[key]]),
				)
			: current,
	);
}

type Tenant = ReturnType<ResourceSharing<SharingResourceConfigurations>["forTenant"]>;

async function traverse(tenant: Tenant, limit: number) {
	const entries: Awaited<ReturnType<Tenant["listAccess"]>>["resources"][number][] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 100; calls += 1) {
		const page = await tenant.listAccess({
			type: "project",
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		truthy(page.resources.length <= limit, "a listAccess page must respect its limit");
		entries.push(...page.resources);
		if (page.exhausted) {
			equal(page.nextCursor, undefined, "an exhausted page carries no cursor");
			return entries;
		}
		truthy(page.nextCursor, "a non-exhausted listAccess page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listAccess did not exhaust");
}

/** The resources permissions() answers ok: true for, in canonical form, keyed by ID. */
async function evaluated(tenant: Tenant): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	for (const id of probedIds) {
		const result = await tenant.permissions({ resource: { type: "project", id } });
		if (result.ok) found.set(id, canonical(result.permissions));
	}
	return found;
}

async function agreesWithPermissions(tenant: Tenant, label: string): Promise<readonly string[]> {
	const expected = await evaluated(tenant);
	let listed: readonly string[] = [];
	for (const limit of [1, 100]) {
		const entries = await traverse(tenant, limit);
		const ids = entries.map((entry) => entry.resource.id);
		equal(new Set(ids).size, ids.length, `${label} limit ${limit} lists each resource once`);
		equal(
			[...ids].sort().join(","),
			[...expected.keys()].sort().join(","),
			`${label} limit ${limit} lists exactly what permissions() evaluates`,
		);
		for (const entry of entries) {
			equal(
				Object.keys(entry.allowed).join(","),
				actionLabels.join(","),
				`${label} reports every configured action`,
			);
			equal(
				canonical(entry),
				expected.get(entry.resource.id),
				`${label} ${entry.resource.id} equals its permissions() entry`,
			);
		}
		listed = ids;
	}
	return listed;
}

export const listsWhatPermissionsEvaluates: ContractCaseDefinition = {
	name: "listAccess lists exactly the resources permissions() evaluates, each entry equal to it",
	async run(factory) {
		const test = await fixture(factory);
		const expiresAt = await seedWorld(test);
		const sharing = accessSharing(test, generateListingCursorKey());
		const as = (actor: SharingAdapterContractSubject, tenantId: string = tenantA) =>
			sharing.forTenant({ tenantId, actor });
		const sorted = (ids: readonly string[]) => [...ids].sort().join(",");

		equal(
			sorted(await agreesWithPermissions(as(owner), "owner")),
			sorted(tenantAIds),
			"the owner lists every resource it owns in its tenant and none of another tenant",
		);
		equal(
			sorted(await agreesWithPermissions(as(viewer), "viewer")),
			sorted([
				"access_viewer_res",
				"access_commenter_res",
				"access_team_res",
				"access_expiring",
				"access_assigned",
			]),
			"direct, comment-only, team, expiring and assigned access are listed",
		);
		equal(
			sorted(await agreesWithPermissions(as(editor), "editor")),
			"access_editor_res",
			"a deny that removes every action hides the resource",
		);
		equal(
			(await agreesWithPermissions(as(invitee), "invitee")).length,
			0,
			"an eligible actor with no access lists nothing",
		);

		// A pending invitation grants nothing; once accepted, its membership is listed.
		const issued = await as(owner).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "access_private" },
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(test.now().getTime() + 86_400_000),
			idempotencyKey: "list-access-invite",
		});
		truthy(issued.ok && issued.invitation, "the invitation must be issued");
		equal(
			(await agreesWithPermissions(as(invitee), "invitee with a pending invitation")).length,
			0,
			"a pending invitation is not access",
		);
		const accepted = await as(invitee).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "access_private" },
			token: issued.invitation.token,
			idempotencyKey: "list-access-accept",
		});
		truthy(accepted.ok, "the invitation must be accepted");
		equal(
			sorted(await agreesWithPermissions(as(invitee), "invitee after accepting")),
			"access_private",
			"an accepted invitation's membership is listed",
		);

		// A comment-only resource is listed with every action reported, and is not readable.
		const commenter = (await traverse(as(viewer), 100)).find(
			(entry) => entry.resource.id === "access_commenter_res",
		);
		truthy(commenter, "the comment-only resource must be listed");
		equal(commenter.allowed.read, false, "the comment-only resource is not readable");
		equal(commenter.allowed.comment, true, "the comment-only resource allows comment");
		equal(commenter.decisions.read?.allowed, false, "its read decision is reported");
		const readable = await as(viewer).listAccessible({
			type: "project",
			action: "read",
			limit: 100,
		});
		truthy(
			!readable.resources.some(({ resource }) => resource.id === "access_commenter_res"),
			"listAccessible(read) does not list the comment-only resource",
		);

		// The expiry transition, isolated from every comparison above: a membership a little ahead of
		// both clocks, then both clocks past it (the fixture clock set, real time waited out for a
		// database clock), then one comparison. `access_expiring` is still live on both clocks.
		const soon = new Date(Math.max(test.now().getTime(), Date.now()) + EXPIRING_SOON_MS);
		truthy(soon < expiresAt, "the transition happens while access_expiring is live");
		await test.seed(EXPIRING_SOON_ID, [{ subject: viewer, role: "viewer", expiresAt: soon }]);
		// Live before the transition, so the "no longer listed" assertion cannot pass vacuously.
		equal(
			(
				await as(viewer).authorize({
					resource: { type: "project", id: EXPIRING_SOON_ID },
					action: "read",
				})
			).allowed,
			true,
			"authorize allows through the membership before it expires",
		);
		test.setNow(new Date(soon.getTime() + 1_000));
		const remaining = soon.getTime() - Date.now();
		if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining + 50));
		const afterExpiry = await agreesWithPermissions(as(viewer), "viewer after expiry");
		equal(
			afterExpiry.includes(EXPIRING_SOON_ID),
			false,
			"an expired membership is no longer listed",
		);
		equal(
			afterExpiry.includes("access_expiring"),
			true,
			"a still-live expiring membership stays listed",
		);

		for (const [actor, tenantId, message] of [
			[sharingAdapterContractSubjects.outsider, tenantA, "an ineligible actor"],
			[owner, tenantB, "an actor ineligible in another tenant"],
		] as const) {
			const page = await as(actor, tenantId).listAccess({ type: "project", limit: 10 });
			equal(page.resources.length, 0, `${message} lists nothing`);
			equal(page.exhausted, true, `${message} gets an exhausted page`);
			equal(page.nextCursor, undefined, `${message} gets no cursor`);
		}
	},
};

export const isolatesListAccessCursors: ContractCaseDefinition = {
	name: "listAccess cursors are sealed, bound, and never interchange with listAccessible cursors",
	async run(factory) {
		const test = await fixture(factory);
		await seedWorld(test);
		const sharing = accessSharing(test, generateListingCursorKey());
		const asOwner = sharing.forTenant({ tenantId: tenantA, actor: owner });
		const first = await asOwner.listAccess({ type: "project", limit: 1 });
		const cursor = first.nextCursor;
		truthy(cursor, "the first page must continue");
		for (const id of probedIds)
			truthy(!cursor.includes(id), `the cursor must not contain the resource ID ${id}`);
		const listing = (await asOwner.listAccessible({ type: "project", action: "read", limit: 1 }))
			.nextCursor;
		truthy(listing, "the listAccessible page must continue");

		for (const [run, message] of [
			[
				() =>
					sharing
						.forTenant({ tenantId: tenantA, actor: viewer })
						.listAccess({ type: "project", limit: 1, cursor }),
				"another actor's cursor",
			],
			[
				() =>
					sharing
						.forTenant({ tenantId: tenantB, actor: owner })
						.listAccess({ type: "project", limit: 1, cursor }),
				"another tenant's cursor",
			],
			[
				() => asOwner.listAccess({ type: "project", limit: 1, cursor: listing }),
				"a listAccessible cursor given to listAccess",
			],
			[
				() => asOwner.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
				"a listAccess cursor given to listAccessible",
			],
			[
				() =>
					asOwner.listAccess({
						type: "project",
						limit: 1,
						cursor: `${cursor.slice(0, 30)}${cursor[30] === "A" ? "B" : "A"}${cursor.slice(31)}`,
					}),
				"a tampered cursor",
			],
			[
				() => asOwner.listAccess({ type: "project", limit: 1, cursor: "access_viewer_res" }),
				"a raw resource ID",
			],
		] as const)
			await rejectsWithInvalidCursor(run, `listAccess must reject ${message}`);

		const second = await asOwner.listAccess({ type: "project", limit: 1, cursor });
		equal(second.resources.length, 1, "the cursor continues the traversal");
		truthy(
			second.resources[0]?.resource.id !== first.resources[0]?.resource.id,
			"the next page starts after the first",
		);

		for (const limit of [0, 101, 1.5]) {
			let caught: unknown;
			try {
				await asOwner.listAccess({ type: "project", limit });
			} catch (error) {
				caught = error;
			}
			equal(
				(caught as { readonly code?: unknown } | undefined)?.code,
				"INVALID_LIMIT",
				`limit ${limit} is rejected`,
			);
		}
		let unknownType: unknown;
		try {
			await asOwner.listAccess({ type: "workspace", limit: 1 });
		} catch (error) {
			unknownType = error;
		}
		equal(
			(unknownType as { readonly code?: unknown } | undefined)?.code,
			"UNKNOWN_RESOURCE_TYPE",
			"an unconfigured type is rejected",
		);
	},
};
