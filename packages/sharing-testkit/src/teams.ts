import type {
	AccessiblePage,
	ResourceSharing,
	SharingAdapter,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import { equal, truthy } from "./support.js";

type Awaitable<T> = T | Promise<T>;
type ResourceRef = { readonly type: string; readonly id: string };

/**
 * The canonical policy a teams fixture must build sharing with. Member role labels map to these
 * project roles: `viewer` reads; `editor` reads and updates; `manager` reads, updates, and manages
 * members and invitations; `blocked` denies `update` outright. The owner role allows every action.
 * Configured actions: `read`, `update`, `manage_members`, `manage_invitations`, and
 * `transfer_ownership`, each mapped to the same-named `project:` permission.
 */
export const sharingTeamsContractRoles = Object.freeze([
	"viewer",
	"editor",
	"manager",
	"blocked",
] as const);
export type SharingTeamsContractRole = (typeof sharingTeamsContractRoles)[number];

export const sharingTeamsContractTenants = Object.freeze({
	primary: "tenant_a",
	secondary: "tenant_b",
});

/** Individuals, all eligible in `tenant_a` only, and teams. */
export const sharingTeamsContractSubjects = Object.freeze({
	owner: Object.freeze({ type: "user", id: "team_owner" }),
	alice: Object.freeze({ type: "user", id: "alice" }),
	bob: Object.freeze({ type: "user", id: "bob" }),
	carol: Object.freeze({ type: "user", id: "carol" }),
});

/** `design` and `marketing` exist in `tenant_a`; `research` exists only in `tenant_b`. */
export const sharingTeamsContractTeams = Object.freeze({
	design: Object.freeze({ type: "team", id: "design" }),
	marketing: Object.freeze({ type: "team", id: "marketing" }),
	research: Object.freeze({ type: "team", id: "research" }),
});

/**
 * A fixture with team-aware identity (for example `withTeams()` from `@rolebook/teams`) and storage
 * whose eligibility and authorization-fact fences understand teams. Initially every team is empty
 * and every resource is owned by `owner` in `tenant_a`.
 */
export interface SharingTeamsContractFixture {
	readonly sharing: ResourceSharing<SharingResourceConfigurations>;
	readonly adapter: SharingAdapter;
	/** Create a `project` owned by `owner` in `tenant_a`, with direct memberships. */
	seed(
		id: string,
		memberships?: readonly { readonly subject: ResourceRef; readonly role: string }[],
	): Awaitable<void>;
	addTeamMember(team: ResourceRef, user: ResourceRef, tenantId?: string): Awaitable<void>;
	removeTeamMember(team: ResourceRef, user: ResourceRef): Awaitable<void>;
	/** Delete the team and its memberships, as the identity provider would. */
	deleteTeam(team: ResourceRef): Awaitable<void>;
}

export interface SharingTeamsContractFactory {
	create(): Awaitable<SharingTeamsContractFixture>;
}

interface TeamsCase {
	readonly name: string;
	run(factory: SharingTeamsContractFactory): Promise<void>;
}

const { primary: tenantA } = sharingTeamsContractTenants;
const { owner, alice, bob, carol } = sharingTeamsContractSubjects;
const { design, marketing, research } = sharingTeamsContractTeams;
const brandAssets = Object.freeze({ type: "project", id: "brand_assets" });

function as(fixture: SharingTeamsContractFixture, actor: ResourceRef, tenantId = tenantA) {
	return fixture.sharing.forTenant({ tenantId, actor });
}

async function can(
	fixture: SharingTeamsContractFixture,
	actor: ResourceRef,
	action: string,
	resource: ResourceRef = brandAssets,
): Promise<boolean> {
	return (await as(fixture, actor).authorize({ resource, action })).allowed;
}

async function grant(
	fixture: SharingTeamsContractFixture,
	subject: ResourceRef,
	role: SharingTeamsContractRole,
	key: string,
	resource: ResourceRef = brandAssets,
	actor: ResourceRef = owner,
) {
	return as(fixture, actor).execute({
		kind: "grantRole",
		resource,
		subject,
		role: role as never,
		idempotencyKey: key,
	});
}

async function listAll(
	fixture: SharingTeamsContractFixture,
	actor: ResourceRef,
	action: string,
	limit: number,
): Promise<readonly string[]> {
	const ids: string[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 10_000; calls += 1) {
		const page: AccessiblePage = await as(fixture, actor).listAccessible({
			type: "project",
			action,
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		truthy(page.resources.length <= limit, "a listing page must respect its limit");
		ids.push(...page.resources.map((entry) => entry.resource.id));
		if (page.exhausted) return ids;
		truthy(page.nextCursor !== undefined, "a non-exhausted page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listing did not exhaust");
}

const inheritsTeamAccess: TeamsCase = {
	name: "teams: every current member inherits a team grant, attributed to the team",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(design, bob);
		equal((await grant(fixture, design, "editor", "design-editor")).ok, true, "grant to team");
		for (const member of [alice, bob]) {
			const decision = await as(fixture, member).authorize({
				resource: brandAssets,
				action: "update",
			});
			equal(decision.allowed, true, `${member.id} inherits the team's editor role`);
			equal(decision.decision?.matched?.via?.type, design.type, "decision names the team type");
			equal(decision.decision?.matched?.via?.id, design.id, "decision names the team");
		}
		equal(await can(fixture, carol, "read"), false, "a non-member inherits nothing");
		equal(
			(await listAll(fixture, alice, "update", 10)).join(","),
			brandAssets.id,
			"listing includes team-granted resources",
		);
	},
};

const removalRevokesTeamAccess: TeamsCase = {
	name: "teams: leaving a team revokes team-derived access immediately while a direct grant survives",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id, [{ subject: alice, role: "viewer" }]);
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(design, bob);
		await grant(fixture, design, "editor", "design-editor");
		equal(await can(fixture, alice, "update"), true, "alice edits through the team");
		await fixture.removeTeamMember(design, alice);
		equal(await can(fixture, alice, "update"), false, "team access ends with team membership");
		const direct = await as(fixture, alice).authorize({ resource: brandAssets, action: "read" });
		equal(direct.allowed, true, "the direct grant still applies");
		equal(direct.decision?.matched?.via, undefined, "the direct grant is not attributed to a team");
		equal(await can(fixture, bob, "update"), true, "other members keep team access");
		equal(
			(await listAll(fixture, alice, "update", 10)).length,
			0,
			"listing drops team-derived access",
		);
	},
};

const deletedTeamGrantsNothing: TeamsCase = {
	name: "teams: a deleted team grants nothing and cannot be granted again",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.seed("other_asset");
		await fixture.addTeamMember(design, bob);
		await grant(fixture, design, "editor", "design-editor");
		await fixture.deleteTeam(design);
		equal(await can(fixture, bob, "read"), false, "a deleted team's grant no longer applies");
		equal(
			(await grant(fixture, design, "viewer", "regrant", { type: "project", id: "other_asset" }))
				.code,
			"NOT_TENANT_MEMBER",
			"a deleted team is not an eligible grant target",
		);
	},
};

const denyWinsAcrossPrincipals: TeamsCase = {
	name: "teams: deny wins over direct and team grants in every order",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(marketing, alice);
		const layouts: readonly (readonly [ResourceRef, SharingTeamsContractRole][])[] = [
			[
				[alice, "editor"],
				[design, "blocked"],
			],
			[
				[design, "blocked"],
				[alice, "editor"],
			],
			[
				[design, "editor"],
				[alice, "blocked"],
			],
			[
				[alice, "blocked"],
				[design, "editor"],
			],
			[
				[design, "editor"],
				[marketing, "blocked"],
			],
			[
				[marketing, "blocked"],
				[design, "editor"],
			],
		];
		for (const [index, layout] of layouts.entries()) {
			const resource = { type: "project", id: `deny_order_${index}` } as const;
			await fixture.seed(resource.id);
			for (const [step, [subject, role]] of layout.entries())
				equal(
					(await grant(fixture, subject, role, `deny-${index}-${step}`, resource)).ok,
					true,
					`layout ${index} grant ${step}`,
				);
			const decision = await as(fixture, alice).authorize({ resource, action: "update" });
			equal(decision.allowed, false, `layout ${index} must deny update`);
			equal(decision.decision?.code, "EXPLICIT_DENY", `layout ${index} denies explicitly`);
		}
		equal(
			(await listAll(fixture, alice, "update", 2)).length,
			0,
			"listing never returns a resource a team denies",
		);
	},
};

const tenantIsolation: TeamsCase = {
	name: "teams: a team from another tenant grants nothing",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(research, alice, sharingTeamsContractTenants.secondary);
		equal(
			(await grant(fixture, research, "editor", "foreign-team")).code,
			"NOT_TENANT_MEMBER",
			"a foreign team is not an eligible grant target",
		);
		// The storage fence, not only the identity preflight, must refuse the foreign team.
		const state = await fixture.adapter.readAccess({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			requiredEligibleSubjects: [],
		});
		truthy(state, "the resource is readable");
		const applied = await fixture.adapter.applyMutation({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			expectedResourceVersion: state.resourceVersion,
			expectedSharingRevision: state.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, research],
			requiredAuthorizationFacts: [],
			mutation: { kind: "grantRole", subject: research, role: "editor" },
			audit: {
				id: "foreign-team-audit",
				tenantId: tenantA,
				resourceType: "project",
				resourceId: brandAssets.id,
				actor: owner,
				action: "member.granted",
				subject: research,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				idempotencyKey: "foreign-team-direct",
			},
			idempotencyKey: "foreign-team-direct",
			idempotencyFingerprint: "foreign-team-direct",
		});
		equal(applied.status, "invalid", "the storage fence rejects a foreign team");
		equal(await can(fixture, alice, "read"), false, "alice gains nothing from a foreign team");
	},
};

const teamsNeverOwn: TeamsCase = {
	name: "teams: a team can never become an owner, through the module or the adapter",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(design, alice);
		await grant(fixture, design, "manager", "design-manager");
		equal(
			(
				await as(fixture, alice).execute({
					kind: "transferOwnership",
					resource: brandAssets,
					to: design as never,
					idempotencyKey: "team-member-takeover",
				})
			).code,
			"FORBIDDEN",
			"a team manager cannot use the owner-transfer endpoint",
		);
		equal(
			(
				await as(fixture, owner).execute({
					kind: "transferOwnership",
					resource: brandAssets,
					to: design as never,
					idempotencyKey: "owner-to-team",
				})
			).code,
			"GROUP_CANNOT_OWN",
			"the owner cannot transfer ownership to a team",
		);
		// Two steps: hand ownership to an individual, who then tries to hand it to a team.
		const toAlice = await as(fixture, owner).execute({
			kind: "transferOwnership",
			resource: brandAssets,
			to: alice,
			idempotencyKey: "owner-to-alice",
		});
		equal(toAlice.ok, true, "ownership can move to an individual");
		equal(
			(
				await as(fixture, alice).execute({
					kind: "transferOwnership",
					resource: brandAssets,
					to: design as never,
					idempotencyKey: "alice-to-team",
				})
			).code,
			"GROUP_CANNOT_OWN",
			"the new owner cannot transfer ownership to a team",
		);
		const state = await fixture.adapter.readAccess({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			requiredEligibleSubjects: [],
		});
		truthy(state, "the resource remains readable");
		const direct = await fixture.adapter.applyMutation({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			expectedResourceVersion: state.resourceVersion,
			expectedSharingRevision: state.sharingRevision,
			actor: alice,
			requiredEligibleSubjects: [alice, design],
			requiredAuthorizationFacts: [],
			mutation: { kind: "transferOwnership", to: design },
			audit: {
				id: "adapter-team-owner",
				tenantId: tenantA,
				resourceType: "project",
				resourceId: brandAssets.id,
				actor: alice,
				action: "ownership.transferred",
				subject: design,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				idempotencyKey: "adapter-team-owner",
			},
			idempotencyKey: "adapter-team-owner",
			idempotencyFingerprint: "adapter-team-owner",
		});
		equal(
			direct.status === "invalid" ? direct.reason : direct.status,
			"group_owner",
			"the adapter rejects a team owner",
		);
		const after = await fixture.adapter.readAccess({
			tenantId: tenantA,
			resourceId: brandAssets.id,
			requiredEligibleSubjects: [],
		});
		equal(after?.ownership.subject.id, alice.id, "ownership is unchanged");
	},
};

const noSelfPromotionThroughTeam: TeamsCase = {
	name: "teams: an actor cannot grant, change, or invite their own team, nor revoke its deny unless the owner",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(marketing, owner);
		equal(
			(await grant(fixture, marketing, "editor", "own-team")).code,
			"SELF_PROMOTION",
			"granting one's own team is self-promotion",
		);
		equal(
			(
				await as(fixture, owner).execute({
					kind: "issueInvitation",
					resource: brandAssets,
					recipient: { type: "subject", subject: marketing },
					role: "editor" as never,
					expiresAt: new Date(Date.now() + 60_000),
					idempotencyKey: "own-team-invite",
				})
			).code,
			"SELF_PROMOTION",
			"inviting one's own team is self-promotion",
		);
		await fixture.addTeamMember(design, alice);
		await grant(fixture, design, "manager", "design-manager");
		equal(
			(
				await as(fixture, alice).execute({
					kind: "changeRole",
					resource: brandAssets,
					subject: design,
					role: "viewer" as never,
					idempotencyKey: "alice-demotes-own-team",
				})
			).code,
			"SELF_PROMOTION",
			"a member cannot change their own team's role",
		);
		// Un-sharing from one's own team only reduces access, unless the team's role is a deny. The
		// owner may still lift that deny: it must never lock the owner out of their own resource.
		await fixture.seed("owner_team_asset", [{ subject: marketing, role: "editor" }]);
		await fixture.seed("owner_blocked_asset", [{ subject: marketing, role: "blocked" }]);
		const revoke = (id: string) =>
			as(fixture, owner).execute({
				kind: "revokeMember",
				resource: { type: "project", id },
				subject: marketing,
				idempotencyKey: `owner-unshares-${id}`,
			});
		equal((await revoke("owner_team_asset")).ok, true, "an owner can un-share from their own team");
		equal(
			(await revoke("owner_blocked_asset")).ok,
			true,
			"the owner can remove a deny their own team carries",
		);
		await fixture.addTeamMember(marketing, bob);
		await fixture.seed("member_blocked_asset", [
			{ subject: bob, role: "manager" },
			{ subject: marketing, role: "blocked" },
		]);
		equal(
			(
				await as(fixture, bob).execute({
					kind: "revokeMember",
					resource: { type: "project", id: "member_blocked_asset" },
					subject: marketing,
					idempotencyKey: "bob-unblocks-own-team",
				})
			).code,
			"SELF_PROMOTION",
			"for anyone else, removing a deny one's own team carries is self-promotion",
		);
	},
};

const teamAuthorizesManagement: TeamsCase = {
	name: "teams: a team role authorizes management for current members only",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(design, alice);
		await grant(fixture, design, "manager", "design-manager");
		equal(
			(await grant(fixture, carol, "viewer", "alice-grants-carol", brandAssets, alice)).ok,
			true,
			"a team manager can grant",
		);
		await fixture.removeTeamMember(design, alice);
		equal(
			(await grant(fixture, bob, "viewer", "alice-grants-bob", brandAssets, alice)).code,
			"NOT_FOUND_OR_DENIED",
			"a former member loses management authority",
		);
	},
};

const teamInvitations: TeamsCase = {
	name: "teams: a team invitation is accepted on the team's behalf by a current member",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(design, bob);
		const issued = await as(fixture, owner).execute({
			kind: "issueInvitation",
			resource: brandAssets,
			recipient: { type: "subject", subject: design },
			role: "editor" as never,
			expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
			idempotencyKey: "invite-design",
		});
		truthy(issued.ok && issued.invitation, "a team can receive an invitation");
		const accept = (actor: ResourceRef, key: string) =>
			as(fixture, actor).execute({
				kind: "acceptInvitation",
				resource: brandAssets,
				token: issued.invitation?.token as string,
				idempotencyKey: key,
			});
		equal(
			(await accept(carol, "carol-accepts")).code,
			"INVITATION_RECIPIENT_MISMATCH",
			"a non-member cannot accept for the team",
		);
		equal((await accept(bob, "bob-accepts")).ok, true, "a member accepts for the team");
		const alicesView = await as(fixture, alice).authorize({
			resource: brandAssets,
			action: "update",
		});
		equal(alicesView.decision?.matched?.via?.id, design.id, "every member inherits the role");
		equal(await can(fixture, carol, "read"), false, "a non-member still has no access");
		// An invitation to a team that is then deleted can no longer be accepted.
		const marketingInvite = await as(fixture, owner).execute({
			kind: "issueInvitation",
			resource: brandAssets,
			recipient: { type: "subject", subject: marketing },
			role: "viewer" as never,
			expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
			idempotencyKey: "invite-marketing",
		});
		truthy(marketingInvite.ok && marketingInvite.invitation, "marketing can be invited");
		await fixture.addTeamMember(marketing, carol);
		await fixture.deleteTeam(marketing);
		const lateAccept = await as(fixture, carol).execute({
			kind: "acceptInvitation",
			resource: brandAssets,
			token: marketingInvite.invitation?.token as string,
			idempotencyKey: "carol-accepts-deleted-team",
		});
		equal(lateAccept.ok, false, "a deleted team's invitation cannot be accepted");
		equal(await can(fixture, carol, "read"), false, "nothing is granted through a deleted team");
	},
};

async function rejects(operation: () => Promise<unknown>, message: string): Promise<void> {
	let caught: unknown;
	try {
		await operation();
	} catch (error) {
		caught = error;
	}
	truthy(caught instanceof RangeError, `${message}: expected a RangeError`);
}

const boundsPrincipalSets: TeamsCase = {
	name: "teams: adapters bound and validate the requesting principal set",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id, [{ subject: design, role: "viewer" }]);
		const tooMany = [
			alice,
			...Array.from({ length: 65 }, (_, index) => ({ type: "team", id: `bound_${index}` })),
		];
		const atBound = tooMany.slice(0, 65);
		const malformed = [alice, { type: "team", id: "" }];
		for (const principals of [tooMany, malformed, []])
			await rejects(
				() =>
					fixture.adapter.listCandidates({
						tenantId: tenantA,
						principals,
						includeAllTenantResources: false,
						resourceIds: [],
						limit: 10,
					}),
				`listCandidates must reject ${principals.length} principals`,
			);
		const page = await fixture.adapter.listCandidates({
			tenantId: tenantA,
			principals: [...atBound.slice(0, 64), design],
			includeAllTenantResources: false,
			resourceIds: [],
			limit: 10,
		});
		equal(
			page.candidates.map((candidate) => candidate.resourceId).join(","),
			brandAssets.id,
			"a set of exactly 1 + 64 principals is accepted",
		);
		for (const requestingPrincipals of [tooMany, malformed]) {
			equal(
				await fixture.adapter.readAccess({
					tenantId: tenantA,
					resourceId: brandAssets.id,
					requiredEligibleSubjects: [],
					requestingPrincipals,
				}),
				undefined,
				"a malformed projection reads nothing",
			);
			equal(
				(
					await fixture.adapter.readAccessBatch({
						tenantId: tenantA,
						resourceIds: [brandAssets.id],
						requiredEligibleSubjects: [],
						requestingPrincipals,
					})
				).length,
				0,
				"a malformed batch projection reads nothing",
			);
		}
	},
};

const paginatesAcrossPrincipals: TeamsCase = {
	name: "teams: listing returns each resource once across principals at limits 1, 2, and 100",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(marketing, alice);
		const expected: string[] = [];
		for (let index = 0; index < 12; index += 1) {
			const id = `asset_${String(index).padStart(2, "0")}`;
			const direct = index % 2 === 0;
			const viaDesign = index % 3 === 0;
			const viaMarketing = index % 4 === 0 || index === 11;
			await fixture.seed(id, direct ? [{ subject: alice, role: "viewer" }] : []);
			const resource = { type: "project", id };
			if (viaDesign) await grant(fixture, design, "viewer", `${id}-design`, resource);
			if (viaMarketing) await grant(fixture, marketing, "editor", `${id}-marketing`, resource);
			if (direct || viaDesign || viaMarketing) expected.push(id);
		}
		await fixture.seed("unrelated");
		// 100 is listAccessible's maximum page size.
		for (const limit of [1, 2, 100]) {
			const ids = await listAll(fixture, alice, "read", limit);
			equal(ids.join(","), expected.join(","), `limit ${limit} lists every resource once`);
		}
	},
};

const groupDenyRequiresOwnership: TeamsCase = {
	name: "teams: only the owner may give a team a role that carries a deny",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.seed(brandAssets.id);
		await fixture.addTeamMember(design, alice);
		await fixture.addTeamMember(marketing, bob);
		await grant(fixture, design, "manager", "design-manager");
		const revision = async () => {
			const state = await fixture.adapter.readAccess({
				tenantId: tenantA,
				resourceId: brandAssets.id,
				requiredEligibleSubjects: [],
			});
			truthy(state, "the resource is readable");
			return state.sharingRevision;
		};
		const before = await revision();
		// alice manages through design and does not belong to marketing, so neither self-promotion
		// nor the delegation ceiling stands in the way: the manager covers every allow of the
		// canonical policy and `blocked` carries none. Only the deny reaching a whole team does.
		equal(
			(await grant(fixture, marketing, "blocked", "alice-blocks-marketing", brandAssets, alice))
				.code,
			"FORBIDDEN",
			"a manager cannot grant a team a role that carries a deny",
		);
		equal(
			(
				await as(fixture, alice).execute({
					kind: "issueInvitation",
					resource: brandAssets,
					recipient: { type: "subject", subject: marketing },
					role: "blocked" as never,
					expiresAt: new Date(Date.now() + 60_000),
					idempotencyKey: "alice-invites-marketing-blocked",
				})
			).code,
			"FORBIDDEN",
			"a manager cannot invite a team to a role that carries a deny",
		);
		equal(await revision(), before, "refused deny grants change nothing");
		equal(
			(await grant(fixture, marketing, "editor", "alice-grants-marketing", brandAssets, alice)).ok,
			true,
			"a manager can still grant a team an allow-only role it covers",
		);
		equal(await can(fixture, bob, "update"), true, "marketing edits through the manager's grant");
		const changed = await revision();
		equal(
			(
				await as(fixture, alice).execute({
					kind: "changeRole",
					resource: brandAssets,
					subject: marketing,
					role: "blocked" as never,
					idempotencyKey: "alice-blocks-marketing-by-change",
				})
			).code,
			"FORBIDDEN",
			"a manager cannot change a team to a role that carries a deny",
		);
		equal(await revision(), changed, "the refused change leaves the team's role in place");
		equal(await can(fixture, bob, "update"), true, "the team keeps editing after the refusal");
		equal(
			(
				await as(fixture, owner).execute({
					kind: "changeRole",
					resource: brandAssets,
					subject: marketing,
					role: "blocked" as never,
					idempotencyKey: "owner-blocks-marketing",
				})
			).ok,
			true,
			"the owner can attach the deny",
		);
		const denied = await as(fixture, bob).authorize({ resource: brandAssets, action: "update" });
		equal(denied.allowed, false, "the owner's deny reaches every team member");
		equal(denied.decision?.code, "EXPLICIT_DENY", "the deny is explicit");
	},
};

const listingMatchesAuthorization: TeamsCase = {
	name: "teams: listing by member role, through teams and denies, equals authorize() for every resource",
	async run(factory) {
		const fixture = await factory.create();
		await fixture.addTeamMember(design, alice);
		const directRoles = ["viewer", "editor", "manager", "blocked", undefined] as const;
		const teamRoles = ["editor", "blocked", undefined] as const;
		const ids: string[] = [];
		for (let index = 0; index < 15; index += 1) {
			const id = `listed_${String(index).padStart(2, "0")}`;
			ids.push(id);
			const direct = directRoles[index % 5];
			await fixture.seed(id, direct === undefined ? [] : [{ subject: alice, role: direct }]);
			const team = teamRoles[index % 3];
			if (team !== undefined)
				await grant(fixture, design, team, `${id}-design`, { type: "project", id });
		}
		for (const action of ["read", "update", "manage_members"]) {
			const expected: string[] = [];
			for (const id of ids)
				if (await can(fixture, alice, action, { type: "project", id })) expected.push(id);
			for (const limit of [1, 2, 100]) {
				const listed = await listAll(fixture, alice, action, limit);
				equal(listed.join(","), expected.join(","), `${action} at limit ${limit}`);
			}
		}
		// Fixed expectations. Direct role by index % 5: viewer, editor, manager, blocked, none.
		// Team (design) role by index % 3: editor, blocked, none. A blocked role on either path
		// denies update.
		const update = await listAll(fixture, alice, "update", 100);
		equal(update.includes("listed_00"), true, "a team editor grants update");
		equal(update.includes("listed_06"), true, "direct and team editors can update");
		equal(update.includes("listed_03"), false, "a direct blocked role denies a team editor");
		equal(update.includes("listed_04"), false, "a team blocked role denies update");
	},
};

const teamCases: readonly TeamsCase[] = [
	inheritsTeamAccess,
	removalRevokesTeamAccess,
	deletedTeamGrantsNothing,
	denyWinsAcrossPrincipals,
	tenantIsolation,
	teamsNeverOwn,
	noSelfPromotionThroughTeam,
	teamAuthorizesManagement,
	teamInvitations,
	paginatesAcrossPrincipals,
	boundsPrincipalSets,
	groupDenyRequiresOwnership,
	listingMatchesAuthorization,
];

/**
 * Portable team rules for a sharing adapter and team-aware identity. Each case creates a fresh
 * fixture; register the cases with your own test runner.
 */
export function sharingTeamsContract(
	factory: SharingTeamsContractFactory,
): readonly { readonly name: string; run(): Promise<void> }[] {
	return Object.freeze(
		teamCases.map((contractCase) =>
			Object.freeze({ name: contractCase.name, run: () => contractCase.run(factory) }),
		),
	);
}
