import { describe, expect, test } from "bun:test";
import {
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	trustedResource,
} from "@rolebook/core";
import {
	type ApplyMutationRequest,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	MAX_GROUP_PRINCIPALS,
	type SharingAdapter,
	sameRef,
	type TenantIdentityAdapter,
} from "../src/index.js";
import {
	attachGraphSnapshotDecision,
	markUnqualifiedGraphSnapshot,
	type MembershipReadTarget,
	membershipReadTarget,
} from "../src/internal/transaction-runtime.js";

const tenantId = "tenant_a";
const workspace = { type: "workspace", id: tenantId } as const;
const project = { type: "project", id: "launch" } as const;
const user = (id: string): ResourceRef => Object.freeze({ type: "user", id });
const team = (id: string): ResourceRef => Object.freeze({ type: "team", id });
const owner = user("owner");
const key = (ref: ResourceRef) => `${ref.type}:${ref.id}`;
const authoredBySubject = {
	all: [{ fact: "resource.authorId", operator: "equals", value: { fact: "subject.id" } }],
} as const;
const draftOnly = {
	all: [{ fact: "resource.status", operator: "equals", value: "draft" }],
} as const;
const unlocked = { fact: "resource.status", operator: "notEquals", value: "locked" } as const;
const locked = { fact: "resource.status", operator: "equals", value: "locked" } as const;

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: [
				"read",
				"write",
				"delete",
				"manage_members",
				"manage_invitations",
				"transfer_ownership",
			],
		},
		document: { parent: "project", actions: ["read", "comment"] },
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			inherits: ["project_viewer"],
			rules: [{ effect: "allow", permission: "project:write" }],
		},
		project_inviter: {
			scope: "project",
			inherits: ["project_viewer"],
			rules: [{ effect: "allow", permission: "project:manage_invitations" }],
		},
		project_coordinator: {
			scope: "project",
			inherits: ["project_inviter"],
			rules: [{ effect: "allow", permission: "project:manage_members" }],
		},
		project_admin: {
			scope: "project",
			inherits: ["project_editor", "project_coordinator"],
			rules: [{ effect: "allow", permission: "project:delete" }],
		},
		project_full: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_unlocked_editor: {
			scope: "project",
			inherits: ["project_coordinator"],
			rules: [{ effect: "allow", permission: "project:write", where: unlocked }],
		},
		project_guarded_editor: {
			scope: "project",
			inherits: ["project_editor", "project_coordinator"],
			rules: [{ effect: "deny", permission: "project:write", where: locked }],
		},
		project_suspended: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:delete" }],
		},
		project_suspended_viewer: {
			scope: "project",
			inherits: ["project_suspended", "project_viewer"],
			rules: [],
		},
		project_title_editor: {
			scope: "project",
			inherits: ["project_coordinator"],
			rules: [{ effect: "allow", permission: "project:write", fields: ["title"] }],
		},
		project_blocked: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "deny", permission: "project:write" },
				{ effect: "deny", permission: "project:manage_members" },
				{ effect: "deny", permission: "project:transfer_ownership" },
			],
		},
		project_write_frozen: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:write" }],
		},
		project_doc_reader: {
			scope: "project",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		project_doc_coordinator: {
			scope: "project",
			inherits: ["project_coordinator", "project_doc_reader"],
			rules: [],
		},
		project_own_doc_reader: {
			scope: "project",
			rules: [{ effect: "allow", permission: "document:read", where: authoredBySubject }],
		},
		// Its own copy of the reader's condition, so coverage compares the rules structurally.
		project_own_doc_coordinator: {
			scope: "project",
			inherits: ["project_coordinator"],
			rules: [{ effect: "allow", permission: "document:read", where: authoredBySubject }],
		},
		project_draft_doc_coordinator: {
			scope: "project",
			inherits: ["project_coordinator"],
			rules: [{ effect: "allow", permission: "document:read", where: draftOnly }],
		},
		project_doc_all: { scope: "project", rules: [{ effect: "allow", permission: "document:*" }] },
		project_doc_all_coordinator: {
			scope: "project",
			inherits: ["project_coordinator", "project_doc_all"],
			rules: [],
		},
		workspace_doc_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		project_doc_hidden: {
			scope: "project",
			rules: [
				{
					effect: "deny",
					permission: "document:read",
					where: { fact: "resource.secret", operator: "equals", value: true },
				},
			],
		},
	},
});

const memberRoles = {
	viewer: "project_viewer",
	editor: "project_editor",
	inviter: "project_inviter",
	coordinator: "project_coordinator",
	admin: "project_admin",
	full: "project_full",
	unlocked_editor: "project_unlocked_editor",
	guarded_editor: "project_guarded_editor",
	suspended: "project_suspended",
	suspended_viewer: "project_suspended_viewer",
	title_editor: "project_title_editor",
	blocked: "project_blocked",
	write_frozen: "project_write_frozen",
	doc_reader: "project_doc_reader",
	doc_coordinator: "project_doc_coordinator",
	own_doc_reader: "project_own_doc_reader",
	own_doc_coordinator: "project_own_doc_coordinator",
	draft_doc_coordinator: "project_draft_doc_coordinator",
	doc_all: "project_doc_all",
	doc_all_coordinator: "project_doc_all_coordinator",
	doc_hidden: "project_doc_hidden",
} as const;
type Role = keyof typeof memberRoles;

/**
 * Everyone is eligible unless listed in `ineligible`; a team resolves as a group target. Group
 * membership is read from `groups` on every request and attested by one fact per group, which the
 * memory adapter's fence checks against the same map, as `@rolebook/teams` does. Mapped workspace
 * `assignments` travel with one subject fact, which the fence accepts.
 */
function setup(
	options: {
		readonly memberships?: readonly {
			readonly subject: ResourceRef;
			readonly role: string;
			readonly expiresAt?: Date;
			readonly expiryRemainderMicros?: number;
		}[];
		readonly groups?: Readonly<Record<string, readonly ResourceRef[]>>;
		readonly storageClock?: { now(): Date };
		readonly factEnds?: Readonly<Record<string, number>>;
		readonly assignmentEnds?: Readonly<Record<string, readonly (number | null)[]>>;
		readonly assignments?: Readonly<Record<string, readonly RoleAssignment[]>>;
		readonly adapter?: (memory: ReturnType<typeof createMemorySharingAdapter>) => SharingAdapter;
	} = {},
) {
	const ineligible = new Set<string>();
	const groups = new Map<string, readonly ResourceRef[]>(Object.entries(options.groups ?? {}));
	const groupsOf = (subject: ResourceRef) => groups.get(key(subject)) ?? [];
	const memory = createMemorySharingAdapter({
		...(options.storageClock && { clock: options.storageClock }),
		fenceEligibleSubjects: ({ subjects }) =>
			subjects.every((subject) => !ineligible.has(key(subject))),
		readEligibleSubjects: ({ subjects }) => ({
			eligible: subjects.every((subject) => !ineligible.has(key(subject))),
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: ({ facts }) =>
			facts.every(
				({ type, subject, group }) =>
					type === "test.subject" ||
					groupsOf(subject).some((candidate) => group !== undefined && sameRef(candidate, group)),
			),
	});
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project, [workspace], { status: "draft" }),
		owner,
		memberships: options.memberships ?? [],
	});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ subject }) {
			const memberOf = groupsOf(subject);
			const assignments = options.assignments?.[key(subject)] ?? [];
			const facts = [
				...memberOf.map((group) => ({
					type: "test.group-member",
					tenantId,
					subject,
					values: {},
					...(options.factEnds &&
						Object.hasOwn(options.factEnds, key(group)) && {
							expiresAt: options.factEnds[key(group)] as number,
						}),
					group,
				})),
				...(assignments.length === 0 && !Object.hasOwn(options.factEnds ?? {}, key(subject))
					? []
					: [
							{
								type: "test.subject",
								tenantId,
								subject,
								values: {},
								...(options.factEnds &&
									Object.hasOwn(options.factEnds, key(subject)) && {
										expiresAt: options.factEnds[key(subject)] as number,
									}),
							},
						]),
			];
			return {
				eligible: !ineligible.has(key(subject)),
				subject: { type: subject.type, id: subject.id },
				tenantScope: workspace,
				...(options.assignmentEnds?.[key(subject)] && {
					assignmentExpiries: options.assignmentEnds[key(subject)],
				}),
				assignments,
				...(subject.type === "team" ? { group: true } : {}),
				...(memberOf.length === 0 ? {} : { groups: memberOf }),
				...(facts.length === 0 ? {} : { authorizationFacts: facts }),
			};
		},
		async matchesInvitationRecipient({ principal, recipient }) {
			return (
				recipient.type === "subject" &&
				[principal.subject, ...(principal.groups ?? [])].some((ref) =>
					sameRef(ref, recipient.subject),
				)
			);
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles,
					ownershipRole: "project_owner",
					actions: { read: "project:read", write: "project:write", delete: "project:delete" },
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: options.adapter?.(memory) ?? memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_0rQ_GParQOCk4S_PvvN9R41OLOuxE1gSOYmtuGCkn6UUxjpMw",
		),
		mutationBackoffMs: () => 0,
	});
	let keys = 0;
	const nextKey = (prefix = "key") => {
		keys += 1;
		return `${prefix}-${keys}`;
	};
	const as = (actor: ResourceRef) => {
		const tenant = sharing.forTenant({ tenantId, actor });
		return {
			can: async (action: "read" | "write" | "delete") =>
				(await tenant.authorize({ resource: project, action })).allowed,
			grant: (subject: ResourceRef, role: Role, expiresAt?: Date, idempotencyKey = nextKey()) =>
				tenant.execute({
					kind: "grantRole",
					...(expiresAt && { expiresAt }),
					resource: project,
					subject,
					role,
					idempotencyKey,
				}),
			change: (subject: ResourceRef, role: Role, expiresAt?: Date | null) =>
				tenant.execute({
					kind: "changeRole",
					resource: project,
					subject,
					role,
					...(expiresAt === undefined ? {} : { expiresAt }),
					idempotencyKey: nextKey(),
				}),
			revoke: (subject: ResourceRef) =>
				tenant.execute({
					kind: "revokeMember",
					resource: project,
					subject,
					idempotencyKey: nextKey(),
				}),
			invite: (subject: ResourceRef, role: Role, membershipExpiresAt?: Date) =>
				tenant.execute({
					kind: "issueInvitation",
					...(membershipExpiresAt && { membershipExpiresAt }),
					resource: project,
					recipient: { type: "subject", subject },
					role,
					expiresAt: new Date(Date.now() + 60_000),
					idempotencyKey: nextKey(),
				}),
			revokeInvitation: (invitationId: string) =>
				tenant.execute({
					kind: "revokeInvitation",
					resource: project,
					invitationId,
					idempotencyKey: nextKey(),
				}),
			transfer: (to: ResourceRef) =>
				tenant.execute({
					kind: "transferOwnership",
					resource: project,
					to,
					idempotencyKey: nextKey(),
				}),
			accept: (
				token: string,
				idempotencyKey = nextKey("accept"),
				expectedSharingRevision?: string,
			) =>
				tenant.execute({
					kind: "acceptInvitation",
					resource: project,
					token,
					idempotencyKey,
					...(expectedSharingRevision === undefined ? {} : { expectedSharingRevision }),
				}),
		};
	};
	return { memory, ineligible, groups, as };
}

function tokenOf(result: {
	readonly ok: boolean;
	readonly invitation?: { readonly token: string };
}) {
	if (!result.ok || !result.invitation) throw new Error("expected an issued invitation");
	return result.invitation.token;
}

const forbidden = { ok: false, code: "FORBIDDEN" } as const;
const applied = { ok: true, code: "APPLIED" } as const;

describe("delegation ceiling", () => {
	test("a manager cannot grant, change, or invite to a role it does not hold", async () => {
		const coord = user("coord");
		const sock = user("sock");
		const fixture = setup({ memberships: [{ subject: coord, role: "coordinator" }] });
		const asCoord = fixture.as(coord);
		await expect(asCoord.grant(sock, "admin")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(sock).can("delete")).resolves.toBe(false);
		await expect(asCoord.grant(sock, "viewer")).resolves.toMatchObject(applied);
		await expect(asCoord.change(sock, "admin")).resolves.toMatchObject(forbidden);
		await expect(asCoord.change(sock, "coordinator")).resolves.toMatchObject(applied);
		// The second account now manages too, but still cannot raise the first one past either.
		await expect(fixture.as(sock).change(coord, "admin")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(coord).can("delete")).resolves.toBe(false);
		await expect(asCoord.invite(user("victim"), "admin")).resolves.toMatchObject(forbidden);
		await expect(asCoord.invite(user("victim"), "coordinator")).resolves.toMatchObject(applied);
	});

	test("a manager cannot demote or remove a member whose role it does not hold", async () => {
		const coord = user("coord");
		const admin = user("admin");
		const legacy = user("legacy");
		const fixture = setup({
			memberships: [
				{ subject: coord, role: "coordinator" },
				{ subject: admin, role: "admin" },
				{ subject: user("viewer"), role: "viewer" },
				// A stored label this configuration no longer maps can never be covered.
				{ subject: legacy, role: "retired" },
			],
		});
		await expect(fixture.as(coord).change(admin, "viewer")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(coord).revoke(admin)).resolves.toMatchObject(forbidden);
		await expect(fixture.as(coord).revoke(legacy)).resolves.toMatchObject(forbidden);
		await expect(fixture.as(coord).revoke(user("viewer"))).resolves.toMatchObject(applied);
		await expect(fixture.as(admin).change(coord, "viewer")).resolves.toMatchObject(applied);
		await expect(fixture.as(owner).revoke(legacy)).resolves.toMatchObject(applied);
	});

	test("the owner is exempt from the ceiling", async () => {
		const fixture = setup();
		await expect(fixture.as(owner).grant(user("a"), "full")).resolves.toMatchObject(applied);
		await expect(fixture.as(owner).grant(user("b"), "doc_all")).resolves.toMatchObject(applied);
		await expect(fixture.as(owner).invite(user("c"), "admin")).resolves.toMatchObject(applied);
	});

	test("wildcards and inherited roles expand to every action they allow", async () => {
		const admin = user("admin");
		const fixture = setup({ memberships: [{ subject: admin, role: "admin" }] });
		// project:* includes transfer_ownership, which an admin does not hold.
		await expect(fixture.as(admin).grant(user("a"), "full")).resolves.toMatchObject(forbidden);
		// The admin role inherits editor and coordinator, all of which the admin holds.
		await expect(fixture.as(admin).grant(user("b"), "admin")).resolves.toMatchObject(applied);
	});

	test("a field-restricted allow is covered only by a resource-wide allow", async () => {
		const titles = user("titles");
		const admin = user("admin");
		const fixture = setup({
			memberships: [
				{ subject: titles, role: "title_editor" },
				{ subject: admin, role: "admin" },
			],
		});
		await expect(fixture.as(titles).grant(user("a"), "title_editor")).resolves.toMatchObject(
			forbidden,
		);
		await expect(fixture.as(admin).grant(user("a"), "title_editor")).resolves.toMatchObject(
			applied,
		);
	});

	test("a deny that reaches the manager through a group lowers its ceiling", async () => {
		const admin = user("admin");
		const contractors = team("contractors");
		const fixture = setup({
			memberships: [{ subject: admin, role: "admin" }],
			groups: { [key(admin)]: [contractors] },
		});
		await expect(fixture.as(owner).grant(contractors, "write_frozen")).resolves.toMatchObject(
			applied,
		);
		await expect(fixture.as(admin).grant(user("a"), "editor")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(admin).grant(user("a"), "coordinator")).resolves.toMatchObject(applied);
	});

	test("descendant permissions need an equal or stronger rule held here, and held denies carried", async () => {
		const docs = user("docs");
		const own = user("own");
		const drafts = user("drafts");
		const all = user("all");
		const coord = user("coord");
		const auditors = team("auditors");
		const fixture = setup({
			memberships: [
				{ subject: docs, role: "doc_coordinator" },
				{ subject: own, role: "own_doc_coordinator" },
				{ subject: drafts, role: "draft_doc_coordinator" },
				{ subject: all, role: "doc_all_coordinator" },
				{ subject: coord, role: "coordinator" },
			],
		});
		const target = user("target");
		await expect(fixture.as(coord).grant(target, "doc_reader")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(own).grant(target, "doc_reader")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(docs).grant(target, "doc_all")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(drafts).grant(target, "own_doc_reader")).resolves.toMatchObject(
			forbidden,
		);
		await expect(fixture.as(own).grant(target, "own_doc_reader")).resolves.toMatchObject(applied);
		await expect(fixture.as(docs).change(target, "doc_reader")).resolves.toMatchObject(applied);
		await expect(fixture.as(docs).change(target, "own_doc_reader")).resolves.toMatchObject(applied);
		await expect(fixture.as(all).change(target, "doc_all")).resolves.toMatchObject(applied);
		// A held deny, even a conditional one from a group, blocks unless the role carries it too.
		fixture.groups.set(key(docs), [auditors]);
		await expect(fixture.as(owner).grant(auditors, "doc_hidden")).resolves.toMatchObject(applied);
		await expect(fixture.as(docs).grant(user("other"), "doc_reader")).resolves.toMatchObject(
			forbidden,
		);
		await expect(fixture.as(docs).grant(user("other"), "viewer")).resolves.toMatchObject(applied);
	});

	test("a conditional allow that holds now cannot be amplified into an unconditional grant", async () => {
		const unlockedEditor = user("unlocked_editor");
		const fixture = setup({ memberships: [{ subject: unlockedEditor, role: "unlocked_editor" }] });
		await expect(fixture.as(unlockedEditor).can("write")).resolves.toBe(true);
		await expect(fixture.as(unlockedEditor).grant(user("a"), "editor")).resolves.toMatchObject(
			forbidden,
		);
		await expect(
			fixture.as(unlockedEditor).grant(user("a"), "unlocked_editor"),
		).resolves.toMatchObject(applied);
	});

	test("a conditional deny the role carries identically still lets its holder grant it", async () => {
		const guarded = user("guarded");
		const fixture = setup({ memberships: [{ subject: guarded, role: "guarded_editor" }] });
		await expect(fixture.as(guarded).grant(user("a"), "guarded_editor")).resolves.toMatchObject(
			applied,
		);
		// A role without the deny would give the recipient write where the holder has none.
		await expect(fixture.as(guarded).grant(user("b"), "editor")).resolves.toMatchObject(forbidden);
	});

	test("a manager cannot lift a deny on a permission it does not hold", async () => {
		const coord = user("coord");
		const blocked = user("blocked");
		const leads = team("leads");
		const fixture = setup({
			// The owner keeps Blocked from deleting, though the Leads team could.
			memberships: [
				{ subject: coord, role: "coordinator" },
				{ subject: leads, role: "admin" },
				{ subject: blocked, role: "suspended" },
			],
			groups: { [key(blocked)]: [leads] },
		});
		await expect(fixture.as(blocked).can("delete")).resolves.toBe(false);
		await expect(fixture.as(coord).revoke(blocked)).resolves.toMatchObject(forbidden);
		await expect(fixture.as(coord).change(blocked, "viewer")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(blocked).can("delete")).resolves.toBe(false);
		// Carrying the deny identically into the new role lifts nothing.
		await expect(fixture.as(coord).change(blocked, "suspended_viewer")).resolves.toMatchObject(
			applied,
		);
		await expect(fixture.as(blocked).can("delete")).resolves.toBe(false);
	});

	test("ending a deny-carrying membership sooner is lifting its denies", async () => {
		const coord = user("coord");
		const admin = user("admin");
		const blocked = user("blocked");
		const leads = team("leads");
		const fixture = setup({
			memberships: [
				{ subject: coord, role: "coordinator" },
				{ subject: admin, role: "admin" },
				{ subject: leads, role: "admin" },
				{ subject: blocked, role: "suspended" },
			],
			groups: { [key(blocked)]: [leads] },
		});
		const soon = new Date(Date.now() + 60_000);
		const later = new Date(Date.now() + 120_000);
		// Same role, so nothing is lifted now, but the deny would lapse with the membership.
		await expect(fixture.as(coord).change(blocked, "suspended", soon)).resolves.toMatchObject(
			forbidden,
		);
		// Keeping the role without touching its end lifts nothing.
		await expect(fixture.as(coord).change(blocked, "suspended")).resolves.toMatchObject(applied);
		// A manager who holds what the deny blocks may set an end, and the weaker one may then only
		// keep it as long or make it permanent again, never bring it forward.
		await expect(fixture.as(admin).change(blocked, "suspended", later)).resolves.toMatchObject(
			applied,
		);
		await expect(fixture.as(coord).change(blocked, "suspended", soon)).resolves.toMatchObject(
			forbidden,
		);
		await expect(fixture.as(coord).change(blocked, "suspended", null)).resolves.toMatchObject(
			applied,
		);
		await expect(fixture.as(blocked).can("delete")).resolves.toBe(false);
	});

	test("a manager can lift a deny on a permission it holds unconditionally", async () => {
		const admin = user("admin");
		const blocked = user("blocked");
		const leads = team("leads");
		const fixture = setup({
			memberships: [
				{ subject: admin, role: "admin" },
				{ subject: leads, role: "admin" },
				{ subject: blocked, role: "suspended" },
			],
			groups: { [key(blocked)]: [leads] },
		});
		await expect(fixture.as(admin).revoke(blocked)).resolves.toMatchObject(applied);
		await expect(fixture.as(blocked).can("delete")).resolves.toBe(true);
	});

	test("a workspace assignment covers descendant permissions only where it applies", async () => {
		const reader = user("reader");
		const selfOnly = user("self_only");
		const mapped = (subject: ResourceRef, appliesTo: "self" | "descendants"): RoleAssignment[] => [
			{ subject, role: "workspace_doc_reader", scope: { resource: workspace, appliesTo } },
		];
		const fixture = setup({
			memberships: [
				{ subject: reader, role: "coordinator" },
				{ subject: selfOnly, role: "coordinator" },
			],
			assignments: {
				[key(reader)]: mapped(reader, "descendants"),
				[key(selfOnly)]: mapped(selfOnly, "self"),
			},
		});
		await expect(fixture.as(reader).grant(user("a"), "doc_reader")).resolves.toMatchObject(applied);
		await expect(fixture.as(selfOnly).grant(user("b"), "doc_reader")).resolves.toMatchObject(
			forbidden,
		);
	});

	test("changing or revoking reads the member's current role past the actor's projection", async () => {
		const projections: (readonly ResourceRef[] | undefined)[] = [];
		const coord = user("coord");
		const viewers = [user("v1"), user("v2")];
		const fixture = setup({
			memberships: [
				{ subject: coord, role: "coordinator" },
				...viewers.map((subject) => ({ subject, role: "viewer" })),
			],
			adapter: (memory) => ({
				...memory,
				readAccess: (input) => {
					projections.push(input.requestingPrincipals);
					return memory.readAccess(input);
				},
			}),
		});
		await expect(fixture.as(coord).revoke(user("v1"))).resolves.toMatchObject(applied);
		expect(projections.at(-1)).toEqual([coord, user("v1")]);
		// With every group slot in use, adding the member would exceed the adapter bound, so the
		// read is left unprojected rather than failing.
		fixture.groups.set(
			key(coord),
			Array.from({ length: MAX_GROUP_PRINCIPALS }, (_, index) => team(`t${index}`)),
		);
		await expect(fixture.as(coord).revoke(user("v2"))).resolves.toMatchObject(applied);
		expect(projections.at(-1)).toBeUndefined();
	});

	test("a graph snapshot that does not attest the changed member's row fails closed (ROLEBOOK-111)", async () => {
		const coord = user("coord");
		const viewers = [user("v1"), user("v2"), user("v3"), user("v4")];
		// What the adapter attests on its graph decision: `"none"` attaches no decision at all;
		// `"unqualified"` marks a graph-backed unprojected read whose actor was not qualified.
		let attest: (input: object) => MembershipReadTarget | undefined | "none" | "unqualified" =
			membershipReadTarget;
		const applies: string[] = [];
		const fixture = setup({
			memberships: [
				{ subject: coord, role: "coordinator" },
				...viewers.map((subject) => ({ subject, role: "viewer" })),
			],
			adapter: (memory) => ({
				...memory,
				readAccess: async (input) => {
					const state = await memory.readAccess(input);
					const inspected = attest(input);
					if (state) {
						if (inspected === "unqualified") markUnqualifiedGraphSnapshot(state);
						else if (inspected !== "none")
							attachGraphSnapshotDecision(state, {
								teamType: "team",
								groups: [],
								facts: [],
								...(inspected === undefined ? {} : { inspected }),
							});
					}
					return state;
				},
				applyMutation: (input) => {
					applies.push(input.mutation.kind);
					return memory.applyMutation(input);
				},
			}),
		});
		const unavailable = { code: "HIERARCHY_UNAVAILABLE", reason: "lineage_invalid" };
		const asCoord = fixture.as(coord);
		// A decision that dropped the read mark (a forwarding adapter that copied the input, or one
		// that predates it), attests another member, or returned an unqualified graph snapshot proves
		// nothing about the actor or member and fails closed before any effect.
		for (const lost of [() => undefined, () => user("v4"), () => "unqualified" as const]) {
			attest = lost;
			await expect(asCoord.change(user("v1"), "viewer")).rejects.toMatchObject(unavailable);
			await expect(asCoord.revoke(user("v1"))).rejects.toMatchObject(unavailable);
		}
		// Even a command without a target member fails closed on an unqualified graph snapshot.
		attest = () => "unqualified";
		await expect(asCoord.grant(user("new"), "viewer")).rejects.toMatchObject(unavailable);
		expect(applies).toEqual([]);
		// A command without a member does not need a member attestation when the actor is qualified.
		attest = membershipReadTarget;
		await expect(asCoord.grant(user("new"), "viewer")).resolves.toMatchObject(applied);
		// The exact member, every row unprojected, or no graph decision at all are complete reads.
		attest = membershipReadTarget;
		await expect(asCoord.change(user("v1"), "viewer")).resolves.toMatchObject(applied);
		await expect(asCoord.revoke(user("v1"))).resolves.toMatchObject(applied);
		attest = () => "all";
		await expect(asCoord.revoke(user("v2"))).resolves.toMatchObject(applied);
		attest = () => "none";
		await expect(asCoord.revoke(user("v3"))).resolves.toMatchObject(applied);
		expect(applies).toEqual([
			"grantRole",
			"changeRole",
			"revokeMember",
			"revokeMember",
			"revokeMember",
		]);
	});
});

describe("owner lockout", () => {
	test("only the owner may attach a role carrying a deny to a group", async () => {
		const mgr = user("mgr");
		const everyone = team("everyone");
		const pending = team("pending");
		const fixture = setup({
			memberships: [
				{ subject: mgr, role: "coordinator" },
				{ subject: pending, role: "viewer" },
			],
			groups: { [key(owner)]: [everyone] },
		});
		const asMgr = fixture.as(mgr);
		await expect(asMgr.grant(everyone, "blocked")).resolves.toMatchObject(forbidden);
		await expect(asMgr.change(pending, "blocked")).resolves.toMatchObject(forbidden);
		await expect(asMgr.invite(everyone, "blocked")).resolves.toMatchObject(forbidden);
		await expect(fixture.as(owner).can("write")).resolves.toBe(true);
		// An individual is not a group, and a group may receive allow-only roles.
		await expect(asMgr.grant(user("solo"), "blocked")).resolves.toMatchObject(applied);
		await expect(asMgr.invite(user("solo2"), "blocked")).resolves.toMatchObject(applied);
		await expect(asMgr.grant(everyone, "viewer")).resolves.toMatchObject(applied);
		await expect(fixture.as(owner).change(pending, "blocked")).resolves.toMatchObject(applied);
	});

	test("the owner can always lift a deny that reaches it through a group", async () => {
		const facts: (readonly unknown[] | undefined)[] = [];
		const mgr = user("mgr");
		const everyone = team("everyone");
		const fixture = setup({
			// Stored before the owner-only rule, or attached by an earlier owner.
			memberships: [
				{ subject: mgr, role: "coordinator" },
				{ subject: everyone, role: "blocked" },
			],
			groups: { [key(owner)]: [everyone] },
			adapter: (memory) => ({
				...memory,
				applyMutation: (input) => {
					facts.push(input.requiredAuthorizationFacts);
					return memory.applyMutation(input);
				},
			}),
		});
		const asOwner = fixture.as(owner);
		await expect(asOwner.can("write")).resolves.toBe(false);
		await expect(asOwner.change(mgr, "viewer")).resolves.toMatchObject(applied);
		await expect(asOwner.revoke(mgr)).resolves.toMatchObject(applied);
		// The recovery decision ignores the group's membership, so the group is not fenced either.
		expect(facts).toEqual([[], []]);
		// Recovery covers member changes only; other commands still honor the deny.
		await expect(asOwner.transfer(user("heir"))).resolves.toMatchObject(forbidden);
		await expect(asOwner.revoke(everyone)).resolves.toMatchObject(applied);
		await expect(asOwner.can("write")).resolves.toBe(true);
		await expect(asOwner.transfer(user("heir"))).resolves.toMatchObject(applied);
	});

	test("a group invitation carrying a deny is accepted only if its creator owns the resource", async () => {
		const mgr = user("mgr");
		const alice = user("alice");
		const late = team("late");
		const fixture = setup({ memberships: [{ subject: mgr, role: "coordinator" }] });
		// The team does not resolve yet, so the issuer cannot tell it is a group.
		fixture.ineligible.add(key(late));
		const fromManager = tokenOf(await fixture.as(mgr).invite(late, "blocked"));
		const fromOwner = tokenOf(await fixture.as(owner).invite(late, "blocked"));
		fixture.ineligible.delete(key(late));
		fixture.groups.set(key(alice), [late]);
		await expect(fixture.as(alice).accept(fromManager)).resolves.toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		await expect(fixture.as(alice).accept(fromOwner)).resolves.toMatchObject(applied);
	});
});

describe("invitations and their creator's authority", () => {
	const unavailable = { ok: false, code: "INVITATION_UNAVAILABLE" } as const;

	test("an invitation lapses when its creator loses authority to issue it", async () => {
		const coord = user("coord");
		const fixture = setup({ memberships: [{ subject: coord, role: "coordinator" }] });
		const revoked = tokenOf(await fixture.as(coord).invite(user("a"), "viewer"));
		await fixture.as(owner).revoke(coord);
		await expect(fixture.as(user("a")).accept(revoked)).resolves.toMatchObject(unavailable);
		await expect(
			fixture.as(user("a")).accept(revoked, "accept-revoked-stale", "stale-revoked"),
		).resolves.toMatchObject(unavailable);

		await fixture.as(owner).grant(coord, "coordinator");
		const outOfTenant = tokenOf(await fixture.as(coord).invite(user("b"), "viewer"));
		fixture.ineligible.add(key(coord));
		await expect(fixture.as(user("b")).accept(outOfTenant)).resolves.toMatchObject(unavailable);
		await expect(
			fixture.as(user("b")).accept(outOfTenant, "accept-ineligible-stale", "stale-ineligible"),
		).resolves.toMatchObject(unavailable);
		fixture.ineligible.delete(key(coord));

		// Still allowed to invite, but no longer holding everything the invited role allows.
		const uncovered = tokenOf(await fixture.as(coord).invite(user("c"), "coordinator"));
		await fixture.as(owner).change(coord, "inviter");
		await expect(fixture.as(user("c")).accept(uncovered)).resolves.toMatchObject(unavailable);
		await expect(
			fixture.as(user("c")).accept(uncovered, "accept-uncovered-stale", "stale-uncovered"),
		).resolves.toMatchObject(unavailable);
		const covered = tokenOf(await fixture.as(coord).invite(user("d"), "viewer"));
		await expect(fixture.as(user("d")).accept(covered)).resolves.toMatchObject(applied);
	});

	test("a first acceptance fences the creator, and a committed one still replays", async () => {
		const fenced: ApplyMutationRequest[] = [];
		const coord = user("coord");
		const fixture = setup({
			memberships: [{ subject: coord, role: "coordinator" }],
			adapter: (memory) => ({
				...memory,
				applyMutation: (input) => {
					if (input.mutation.kind === "consumeInvitation") fenced.push(input);
					return memory.applyMutation(input);
				},
			}),
		});
		const token = tokenOf(await fixture.as(coord).invite(user("a"), "viewer"));
		await expect(fixture.as(user("a")).accept(token, "accept-a")).resolves.toMatchObject(applied);
		expect(fenced[0]?.requiredEligibleSubjects).toEqual([user("a"), coord]);
		await fixture.as(owner).revoke(coord);
		await expect(fixture.as(user("a")).accept(token, "accept-a")).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		// The retry is the adapter's idempotency replay; it fences only the acceptor.
		expect(fenced[1]?.requiredEligibleSubjects).toEqual([user("a")]);
	});

	test("a creator read at another revision retries the whole acceptance", async () => {
		const coord = user("coord");
		let creatorReads = 0;
		let interfere: (() => Promise<unknown>) | undefined;
		const fixture = setup({
			memberships: [{ subject: coord, role: "coordinator" }],
			adapter: (memory) => ({
				...memory,
				readAccess: async (input) => {
					if (input.requiredEligibleSubjects.some((subject) => sameRef(subject, coord))) {
						creatorReads += 1;
						const concurrent = interfere;
						interfere = undefined;
						await concurrent?.();
					}
					return memory.readAccess(input);
				},
			}),
		});
		const token = tokenOf(await fixture.as(coord).invite(user("a"), "viewer"));
		creatorReads = 0;
		interfere = () => fixture.as(owner).grant(user("bystander"), "viewer");
		await expect(fixture.as(user("a")).accept(token)).resolves.toMatchObject(applied);
		expect(creatorReads).toBe(2);
	});
});

describe("temporal delegation", () => {
	const manager = user("manager"),
		second = user("second"),
		target = user("target");
	const hour = () => new Date(Date.now() + 3600000);
	test("two managers cannot renew each other beyond their original maximum", async () => {
		const end = hour(),
			later = new Date(end.getTime() + 1);
		const { as } = setup({ memberships: [{ subject: manager, role: "admin", expiresAt: end }] });
		expect(await as(manager).grant(second, "admin")).toMatchObject(forbidden);
		expect(await as(manager).grant(second, "admin", end)).toMatchObject(applied);
		for (const [issuer, recipient] of [
			[manager, second],
			[second, manager],
		] as const) {
			for (const proposed of [null, later])
				expect(await as(issuer).change(recipient, "admin", proposed)).toMatchObject(forbidden);
			expect(await as(issuer).change(recipient, "admin", end)).toMatchObject(applied);
		}
		expect(await as(manager).change(manager, "admin", later)).toMatchObject({
			ok: false,
			code: "SELF_PROMOTION",
		});
		expect(await as(owner).grant(target, "editor")).toMatchObject(applied);
	});
	test("the shorter of a group edge and its role bounds delegation", async () => {
		const end = hour(),
			group = team("design");
		for (const [roleEnd, edgeEnd] of [
			[end, new Date(end.getTime() + 1)],
			[new Date(end.getTime() + 1), end],
		] as const) {
			const { as } = setup({
				memberships: [{ subject: group, role: "admin", expiresAt: roleEnd }],
				groups: { [key(manager)]: [group] },
				factEnds: { [key(group)]: edgeEnd.getTime() },
			});
			expect(await as(manager).grant(target, "editor", new Date(end.getTime() + 1))).toMatchObject(
				forbidden,
			);
			expect(await as(manager).grant(target, "editor", end)).toMatchObject(applied);
		}
	});
	test("identity deadlines bound issuance and unreadable evidence refuses it", async () => {
		const end = hour();
		for (const actorEnd of [end.getTime(), Number.NaN, Infinity]) {
			const { as } = setup({
				memberships: [{ subject: manager, role: "admin" }],
				factEnds: { [key(manager)]: actorEnd },
			});
			expect(await as(manager).grant(target, "viewer")).toMatchObject({ ok: false });
			expect(await as(manager).grant(target, "viewer", end)).toMatchObject(
				actorEnd === end.getTime() ? applied : { ok: false },
			);
		}
	});
	test("identity assignment terms are independent of each other and of resource membership", async () => {
		const end = hour();
		const { as } = setup({
			memberships: [{ subject: manager, role: "coordinator" }],
			assignments: {
				[key(manager)]: [
					{
						subject: manager,
						role: "project_editor",
						scope: { resource: project, appliesTo: "self" },
					},
				],
			},
			assignmentEnds: { [key(manager)]: [end.getTime()] },
		});
		expect(await as(manager).grant(target, "editor")).toMatchObject(forbidden);
		expect(await as(manager).grant(target, "viewer")).toMatchObject(applied);
		expect(await as(manager).change(target, "editor", end)).toMatchObject(applied);
	});

	test("acceptance respects a group recipient's deny on the invitation creator", async () => {
		const recipient = team("G");
		const consumer = user("consumer");
		let consumeAttempts = 0;
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin" },
				{ subject: recipient, role: "suspended" },
			],
			groups: { [key(manager)]: [recipient], [key(consumer)]: [recipient] },
			adapter: (memory) => ({
				...memory,
				applyMutation(input) {
					if (input.mutation.kind === "consumeInvitation") consumeAttempts++;
					return memory.applyMutation(input);
				},
				// Present the stored invitation with its historical creator at the acceptance read point.
				async readInvitation(input) {
					const invitation = await memory.readInvitation(input);
					return invitation && { ...invitation, createdBy: manager };
				},
			}),
		});
		const token = tokenOf(await as(owner).invite(recipient, "admin"));
		expect(await as(consumer).accept(token)).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(consumeAttempts).toBe(0);
	});
	test("unrelated finite assignments consume neither intervals nor write fences", async () => {
		const end = hour().getTime();
		const unrelated = Array.from({ length: 70 }, (_, i) => ({
			subject: manager,
			role: "project_admin",
			scope: { resource: { type: "project", id: String(i) }, appliesTo: "self" as const },
		}));
		const writes: ApplyMutationRequest[] = [];
		const { as } = setup({
			memberships: [{ subject: manager, role: "admin" }],
			assignments: { [key(manager)]: unrelated },
			assignmentEnds: { [key(manager)]: unrelated.map((_, i) => end + i) },
			adapter: (memory) => ({
				...memory,
				applyMutation(input) {
					writes.push(input);
					return memory.applyMutation(input);
				},
			}),
		});
		expect(await as(manager).grant(target, "editor")).toMatchObject(applied);
		expect(writes[0]?.reliedAuthorityExpiries ?? []).toEqual([]);
	});

	test("changing a missing member checks the requested role before disclosing absence", async () => {
		const { as } = setup({ memberships: [{ subject: manager, role: "coordinator" }] });
		expect(await as(manager).change(target, "admin")).toMatchObject(forbidden);
		expect(await as(manager).change(target, "viewer")).toMatchObject({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("invalid or expired identity evidence cannot authorize a read or a revocation", async () => {
		for (const end of [Date.now() - 1, Number.NaN, Number.MAX_SAFE_INTEGER]) {
			for (const metadata of [
				{ factEnds: { [key(manager)]: end } },
				{ assignmentEnds: { [key(manager)]: [end] } },
			]) {
				const { as } = setup({
					assignments: {
						[key(manager)]: [
							{
								subject: manager,
								role: "project_admin",
								scope: { resource: project, appliesTo: "self" },
							},
						],
					},
					...metadata,
				});
				const issued = await as(owner).invite(target, "viewer");
				if (!issued.ok || !issued.invitation) throw new Error("expected invitation");
				expect(await as(manager).can("read")).toBe(false);
				expect(await as(manager).revokeInvitation(issued.invitation.id)).toMatchObject({
					ok: false,
				});
				expect(await as(owner).revokeInvitation(issued.invitation.id)).toMatchObject(applied);
			}
		}
	});

	test("revocation seals the management assignment and authorization fact at commit", async () => {
		const end = hour().getTime();
		for (const [assignmentEnd, factEnd] of [
			[end, end + 1],
			[end + 1, end],
		] as const) {
			let storageNow = Date.now();
			const writes: ApplyMutationRequest[] = [];
			const { as } = setup({
				storageClock: { now: () => new Date(storageNow) },
				assignments: {
					[key(manager)]: [
						{
							subject: manager,
							role: "project_admin",
							scope: { resource: project, appliesTo: "self" },
						},
					],
				},
				assignmentEnds: { [key(manager)]: [assignmentEnd] },
				factEnds: { [key(manager)]: factEnd },
				adapter: (memory) => ({
					...memory,
					applyMutation(input) {
						if (input.mutation.kind === "revokeInvitation" && sameRef(input.actor, manager)) {
							writes.push(input);
							storageNow = end;
						}
						return memory.applyMutation(input);
					},
				}),
			});
			const issued = await as(owner).invite(target, "viewer");
			if (!issued.ok || !issued.invitation) throw new Error("expected invitation");
			expect(await as(manager).revokeInvitation(issued.invitation.id)).toMatchObject({ ok: false });
			expect(new Set(writes[0]?.reliedAuthorityExpiries)).toEqual(
				new Set([assignmentEnd, factEnd]),
			);
			storageNow = Date.now();
			expect(await as(owner).revokeInvitation(issued.invitation.id)).toMatchObject(applied);
		}
	});

	test("too many independent expiry intervals fail closed", async () => {
		const end = hour().getTime();
		const groups = Array.from({ length: MAX_GROUP_PRINCIPALS }, (_, i) => team(`g${i}`));
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin" },
				...groups.map((subject, i) => ({ subject, role: "viewer", expiresAt: new Date(end + i) })),
			],
			groups: { [key(manager)]: groups },
		});
		expect(await as(manager).grant(target, "editor")).toMatchObject(forbidden);
		expect(await as(manager).grant(target, "editor", new Date(end))).toMatchObject(applied);
	});
	test("a committed grant replays under its original key after the issuer is bounded", async () => {
		const { as } = setup({ memberships: [{ subject: manager, role: "admin" }] });
		expect(await as(manager).grant(target, "editor", undefined, "old-key")).toMatchObject(applied);
		expect(await as(owner).change(manager, "admin", hour())).toMatchObject(applied);
		expect(await as(manager).grant(target, "editor", undefined, "old-key")).toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		expect(await as(manager).grant(target, "editor")).toMatchObject(forbidden);
	});
	test("a permanent downgrade preserves existing rights and an upgrade adds future rights", async () => {
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin", expiresAt: hour() },
				{ subject: target, role: "editor" },
			],
		});
		expect(await as(manager).change(target, "viewer")).toMatchObject(applied);
		expect(await as(manager).change(target, "editor")).toMatchObject(forbidden);
	});
	test("an invitation rechecks a shortened or renewed creator through its stored term", async () => {
		const end = hour(),
			short = new Date(end.getTime() - 100000);
		const { as } = setup({ memberships: [{ subject: manager, role: "admin", expiresAt: end }] });
		expect(await as(manager).invite(target, "viewer")).toMatchObject(forbidden);
		const token = tokenOf(await as(manager).invite(target, "editor", end));
		expect(await as(owner).change(manager, "admin", short)).toMatchObject(applied);
		expect(await as(target).accept(token)).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(await as(owner).change(manager, "admin", end)).toMatchObject(applied);
		expect(await as(target).accept(token)).toMatchObject(applied);
		expect(await as(owner).revoke(manager)).toMatchObject(applied);
		expect(await as(target).can("write")).toBe(true);
	});
	test("coverage can emerge when a deny expires, in time for a later lifted deny", async () => {
		const group = team("limited"),
			start = hour(),
			before = new Date(start.getTime() - 1);
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin" },
				{ subject: group, role: "suspended", expiresAt: start },
				{ subject: target, role: "suspended_viewer" },
			],
			groups: { [key(manager)]: [group] },
		});
		expect(await as(manager).grant(second, "viewer")).toMatchObject(applied);
		expect(await as(manager).change(target, "suspended_viewer", before)).toMatchObject(forbidden);
		expect(await as(manager).change(target, "suspended_viewer", start)).toMatchObject(applied);
	});
	test("a deny that ends later in the same millisecond still covers the first instant", async () => {
		const group = team("limited"),
			start = hour();
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin" },
				{ subject: group, role: "suspended", expiresAt: start, expiryRemainderMicros: 999 },
				{ subject: target, role: "suspended_viewer" },
			],
			groups: { [key(manager)]: [group] },
		});
		expect(await as(manager).change(target, "suspended_viewer", start)).toMatchObject(forbidden);
		expect(
			await as(manager).change(target, "suspended_viewer", new Date(start.getTime() + 1)),
		).toMatchObject(applied);
	});
	test("a mixed role's deny is protected until the prior end", async () => {
		const end = hour(),
			short = new Date(end.getTime() - 1);
		const { as } = setup({
			memberships: [
				{ subject: manager, role: "admin", expiresAt: end },
				{ subject: target, role: "suspended_viewer" },
			],
		});
		expect(await as(manager).change(target, "suspended_viewer", short)).toMatchObject(forbidden);
		expect(await as(manager).revoke(target)).toMatchObject(forbidden);
	});
});
