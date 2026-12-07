import { definePolicy, type ResourceRef, type RoleAssignment } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type ResourceSharing,
	type SharingAdapter,
	type SharingClock,
	type SharingResourceConfigurations,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { observePageReads, revisionedFixtureIdentity } from "../page-observer.js";
import { equal, truthy } from "../support.js";
import { matchesSubjectRecipient } from "./list-access.js";

type Awaitable<T> = T | Promise<T>;
type Ref = { readonly type: string; readonly id: string };

/**
 * Storage for the `listAccess()` scope contract. Unlike the adapter contract's fixture, every
 * resource it seeds carries its tenant's workspace as its ancestor, so a tenant-wide grant applies.
 */
export interface SharingListAccessScopeFixture {
	readonly adapter: SharingAdapter;
	/**
	 * Create a `project` with `id` in `tenantId`, owned by `owner`, with these direct memberships.
	 * Its trusted snapshot must name `{ type: "workspace", id: tenantId }` as its only ancestor and
	 * carry the attribute `archived: false`. The
	 * adapter's eligibility and invitation fences must accept every subject in `tenant_a`, and its
	 * authorization-fact fence is never consulted: no principal here carries facts.
	 */
	seed(input: {
		readonly tenantId: string;
		readonly id: string;
		readonly owner: ResourceRef;
		readonly memberships?: readonly {
			readonly subject: ResourceRef;
			readonly role: string;
			/** When set, the membership expires at this instant; `seed` must store it. */
			readonly expiresAt?: Date;
		}[];
	}): Awaitable<void>;
	/**
	 * Archive the resource: from now on its trusted snapshot carries `archived: true` (every seeded
	 * resource carries `archived: false`), and its resource version changes.
	 */
	archive(input: { readonly tenantId: string; readonly id: string }): Awaitable<void>;
}

export interface SharingListAccessScopeFactory {
	/**
	 * Fresh storage whose adapter reads `clock` wherever it reads the time itself, such as to leave
	 * out expired memberships. The contract keeps that clock fixed and gives the sharing module
	 * its own.
	 */
	create(options: { readonly clock: SharingClock }): Awaitable<SharingListAccessScopeFixture>;
}

/** A clock fixed at `instant`. */
const fixedClock: SharingClock = Object.freeze({ now: () => new Date(instant) });

const tenantA = "tenant_a";
const tenantB = "tenant_b";
const alice = Object.freeze({ type: "user", id: "scope_alice" });
const owner = Object.freeze({ type: "user", id: "scope_owner" });
const teamA = Object.freeze({ type: "team", id: "scope_team_a" });
const teamB = Object.freeze({ type: "team", id: "scope_team_b" });
/** A fixed instant: every binding of every backend decides at the same time. */
const instant = new Date("2026-01-01T00:00:00.000Z");

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "comment", "manage"] },
	},
	roles: {
		scope_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		scope_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		scope_commenter: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:comment" }],
		},
		scope_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
		// Tenant-wide and unconditional, and only for `comment`, the second configured action.
		scope_workspace_commenter: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:comment" },
				// An archived resource is closed to the actor whatever else grants.
				{
					effect: "deny",
					permission: "project:*",
					where: { fact: "resource.archived", operator: "equals", value: true },
				},
			],
		},
	},
});

function scopedAssignment(role: string, resource: Ref, appliesTo: "self" | "descendants") {
	return Object.freeze({
		subject: alice,
		role,
		scope: Object.freeze({ resource: Object.freeze({ ...resource }), appliesTo }),
	}) satisfies RoleAssignment;
}

function scopeSharing(
	adapter: SharingAdapter,
	principal: {
		assignments: readonly RoleAssignment[];
		/** Attributes on the actor's subject, which Rolebook Core validates and conditions read. */
		subjectAttributes?: Readonly<Record<string, unknown>>;
	},
	clock: SharingClock = fixedClock,
): ResourceSharing<SharingResourceConfigurations> {
	// Strict pages need identity evidence: the fixture's revision advances whenever the case
	// replaces a principal fact, and the bracket compares the complete principal as well.
	let seen: readonly unknown[] = [];
	const identity = revisionedFixtureIdentity((input): TenantPrincipal => {
		const current = [principal.assignments, principal.subjectAttributes];
		if (current.some((value, index) => value !== seen[index])) {
			if (seen.length > 0) identity.advance();
			seen = current;
		}
		const isAlice = input.subject.type === alice.type && input.subject.id === alice.id;
		const attributes = isAlice ? principal.subjectAttributes : undefined;
		const subject = Object.freeze({
			type: input.subject.type,
			id: input.subject.id,
			...(attributes === undefined ? {} : { attributes }),
		});
		return Object.freeze({
			eligible: input.tenantId === tenantA,
			subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: isAlice ? principal.assignments : Object.freeze([]),
			...(isAlice ? { groups: Object.freeze([teamA, teamB]) } : {}),
			...(subject.type === "team" ? { group: true } : {}),
		});
	}, matchesSubjectRecipient);
	return createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						viewer: "scope_viewer",
						commenter: "scope_commenter",
						blocked: "scope_blocked",
					},
					ownershipRole: "scope_owner",
					actions: { read: "project:read", comment: "project:comment", manage: "project:manage" },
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
		clock,
		listingCursorKey: generateListingCursorKey(),
	});
}

async function seedScopeWorld(test: SharingListAccessScopeFixture): Promise<void> {
	const seed = (id: string, memberships: readonly { subject: Ref; role: string }[] = []) =>
		test.seed({ tenantId: tenantA, id, owner, memberships });
	await test.seed({ tenantId: tenantA, id: "scope_owned", owner: alice });
	await seed("scope_member", [{ subject: alice, role: "viewer" }]);
	// Two granting teams.
	await seed("scope_teams", [
		{ subject: teamA, role: "viewer" },
		{ subject: teamB, role: "commenter" },
	]);
	await seed("scope_assigned");
	// No membership or invitation row at all, and owned by another subject: only the tenant-wide
	// identity grant reaches it. Its ownership row cannot be left out, because no adapter hydrates
	// a resource without one, so permissions() and listAccess() could never answer for it.
	await seed("scope_plain");
	await seed("scope_blocked", [{ subject: teamB, role: "blocked" }]);
	await test.seed({ tenantId: tenantB, id: "scope_other_tenant", owner });
}

/** The backend-independent projection: IDs, `allowed` maps and decision codes. */
function projection(
	entries: readonly {
		readonly resource: Ref;
		readonly allowed: Readonly<Record<string, boolean>>;
		readonly decisions: Readonly<Record<string, { readonly code: string }>>;
	}[],
): string {
	return [...entries]
		.map((entry) => {
			const actions = Object.keys(entry.allowed)
				.map((label) => `${label}=${entry.allowed[label]}:${entry.decisions[label]?.code}`)
				.join(",");
			return `${entry.resource.id}{${actions}}`;
		})
		.sort()
		.join(" ");
}

const expectedProjection = [
	"scope_assigned{read=true:ALLOWED,comment=true:ALLOWED,manage=false:NOT_GRANTED}",
	"scope_member{read=true:ALLOWED,comment=true:ALLOWED,manage=false:NOT_GRANTED}",
	"scope_owned{read=true:ALLOWED,comment=true:ALLOWED,manage=true:ALLOWED}",
	"scope_plain{read=false:NOT_GRANTED,comment=true:ALLOWED,manage=false:NOT_GRANTED}",
	"scope_teams{read=true:ALLOWED,comment=true:ALLOWED,manage=false:NOT_GRANTED}",
].join(" ");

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
type Entry = Awaited<ReturnType<Tenant["listAccess"]>>["resources"][number];

async function traverse(tenant: Tenant, limit: number): Promise<readonly Entry[]> {
	const entries: Entry[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 100; calls += 1) {
		const page = await tenant.listAccess({
			type: "project",
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		entries.push(...page.resources);
		if (page.exhausted) return entries;
		truthy(page.nextCursor, "a non-exhausted listAccess page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listAccess did not exhaust");
}

const assignments = Object.freeze([
	scopedAssignment("scope_workspace_commenter", { type: "workspace", id: tenantA }, "descendants"),
	scopedAssignment("scope_viewer", { type: "project", id: "scope_assigned" }, "self"),
]);

const listsEveryGrantSource = {
	name: "listAccess lists a tenant-wide grant of a non-first action alongside every other grant source",
	async run(factory: SharingListAccessScopeFactory) {
		const test = await factory.create({ clock: fixedClock });
		await seedScopeWorld(test);
		const sharing = scopeSharing(test.adapter, { assignments });
		const tenant = sharing.forTenant({ tenantId: tenantA, actor: alice });
		for (const limit of [1, 100]) {
			const entries = await traverse(tenant, limit);
			const ids = entries.map((entry) => entry.resource.id);
			equal(new Set(ids).size, ids.length, `limit ${limit} lists each resource once`);
			// Across backends: the same resources, allowed maps and decision codes.
			equal(projection(entries), expectedProjection, `limit ${limit} lists every grant source`);
			// Within this backend: each entry deep-equals permissions() for the same resource.
			for (const entry of entries) {
				const direct = await tenant.permissions({ resource: entry.resource });
				truthy(direct.ok, `${entry.resource.id} must be evaluated by permissions()`);
				equal(
					canonical(entry),
					canonical(direct.permissions),
					`${entry.resource.id} equals its permissions() payload`,
				);
			}
		}
		const blocked = await tenant.permissions({
			resource: { type: "project", id: "scope_blocked" },
		});
		equal(blocked.ok, false, "a team deny of every action hides the resource from permissions()");
		const other = await sharing
			.forTenant({ tenantId: tenantB, actor: alice })
			.listAccess({ type: "project", limit: 100 });
		equal(other.resources.length, 0, "another tenant lists nothing");
	},
};

async function ownerCommand(
	asOwner: Tenant,
	command: { kind: string; subject: Ref; resource: string; role?: string },
	key: string,
): Promise<void> {
	const result = await asOwner.execute({
		...command,
		resource: { type: "project", id: command.resource },
		idempotencyKey: key,
	} as never);
	truthy(result.ok, `${command.kind} must apply`);
}

/** The base projection with some resources replaced (a string) or removed (`null`). */
function expectedWith(changes: Readonly<Record<string, string | null>>): string {
	const entries = expectedProjection
		.split(" ")
		.filter((entry) => !Object.hasOwn(changes, entry.slice(0, entry.indexOf("{"))));
	for (const replacement of Object.values(changes))
		if (replacement !== null) entries.push(replacement);
	return entries.sort().join(" ");
}

const commentOnly = (id: string) =>
	`${id}{read=false:NOT_GRANTED,comment=true:ALLOWED,manage=false:NOT_GRANTED}`;

async function expectPermissionsAgree(tenant: Tenant, entries: readonly Entry[]): Promise<void> {
	for (const entry of entries) {
		const direct = await tenant.permissions({ resource: entry.resource });
		truthy(direct.ok, `${entry.resource.id} must still be evaluated`);
		equal(
			canonical(entry),
			canonical(direct.permissions),
			`${entry.resource.id} equals permissions() over the same state`,
		);
	}
}

/**
 * One storage change, committed once while the first page is open: right after its first
 * candidate read, or right after its first hydration read. A strict page reads one snapshot, so
 * the page is exactly the world before the change (never a mix), and the next page, a new
 * snapshot, is exactly the world after it.
 */
function snapshotCase(input: {
	readonly name: string;
	readonly point: "candidates" | "hydration";
	readonly change: (test: SharingListAccessScopeFixture, asOwner: Tenant) => Promise<void>;
	readonly after: string;
}) {
	return {
		name: input.name,
		async run(factory: SharingListAccessScopeFactory) {
			const test = await factory.create({ clock: fixedClock });
			await seedScopeWorld(test);
			const principal = { assignments: assignments as readonly RoleAssignment[] };
			let armed = false;
			let fired = false;
			let asOwner: Tenant | undefined;
			const fire = async (point: "candidates" | "hydration", call: number) => {
				if (!armed || fired || point !== input.point || call !== 1) return;
				fired = true;
				await input.change(test, asOwner as Tenant);
			};
			const adapter = observePageReads(test.adapter, {
				afterCandidates: (call) => fire("candidates", call),
				afterHydration: (call) => fire("hydration", call),
			});
			const sharing = scopeSharing(adapter, principal);
			asOwner = sharing.forTenant({ tenantId: tenantA, actor: owner });
			const asAlice = sharing.forTenant({ tenantId: tenantA, actor: alice });
			armed = true;
			const page = await asAlice.listAccess({ type: "project", limit: 100 });
			armed = false;
			truthy(fired, "the change must have run while the page was open");
			equal(page.exhausted, true, "the page covers the whole tenant");
			equal(
				projection(page.resources),
				expectedProjection,
				"the page is the snapshot from before the change, never a mix",
			);
			const next = await asAlice.listAccess({ type: "project", limit: 100 });
			equal(projection(next.resources), input.after, "the next page is the world after it");
			await expectPermissionsAgree(asAlice, next.resources);
		},
	};
}

const snapshotCases = [
	snapshotCase({
		name: "listAccess keeps a resource changed after hydration out of the open page",
		point: "hydration",
		change: async (test) => {
			await test.archive({ tenantId: tenantA, id: "scope_plain" });
		},
		after: expectedWith({ scope_plain: null }),
	}),
	snapshotCase({
		name: "listAccess keeps a membership revoked after hydration out of the open page",
		point: "hydration",
		change: (_test, asOwner) =>
			ownerCommand(
				asOwner,
				{ kind: "revokeMember", subject: alice, resource: "scope_member" },
				"scope-revoke",
			),
		after: expectedWith({ scope_member: commentOnly("scope_member") }),
	}),
	snapshotCase({
		name: "listAccess keeps a membership granted after hydration out of the open page",
		point: "hydration",
		change: (_test, asOwner) =>
			ownerCommand(
				asOwner,
				{ kind: "grantRole", subject: alice, resource: "scope_plain", role: "viewer" },
				"scope-grant",
			),
		after: expectedWith({
			scope_plain: "scope_plain{read=true:ALLOWED,comment=true:ALLOWED,manage=false:NOT_GRANTED}",
		}),
	}),
	snapshotCase({
		name: "listAccess keeps a resource that became a candidate after candidate selection out of the open page",
		point: "candidates",
		change: async (test) => {
			await test.seed({ tenantId: tenantA, id: "scope_late", owner });
		},
		after: expectedWith({ scope_late: commentOnly("scope_late") }),
	}),
];

const rereadsChangedPrincipal = {
	name: "listAccess reads the page again when the actor's principal changes while it is open",
	async run(factory: SharingListAccessScopeFactory) {
		const test = await factory.create({ clock: fixedClock });
		await seedScopeWorld(test);
		const principal = { assignments: assignments as readonly RoleAssignment[] };
		let pages = 0;
		let fired = false;
		const adapter = observePageReads(test.adapter, {
			onPage: () => {
				pages += 1;
			},
			afterHydration: () => {
				if (fired) return;
				fired = true;
				principal.assignments = Object.freeze([assignments[0] as RoleAssignment]);
			},
		});
		const asAlice = scopeSharing(adapter, principal).forTenant({ tenantId: tenantA, actor: alice });
		const page = await asAlice.listAccess({ type: "project", limit: 100 });
		truthy(fired, "the change must have run while the first page was open");
		// The bracket's closing read saw another principal: the attempt is discarded and the page
		// read again, wholly under the new principal.
		equal(pages, 2, "a second attempt read a new snapshot");
		equal(
			projection(page.resources),
			expectedWith({ scope_assigned: commentOnly("scope_assigned") }),
			"the page is decided wholly under the changed principal",
		);
		await expectPermissionsAgree(asAlice, page.resources);
	},
};

/** When the case's expiring grants end, relative to the time the case runs. */
function nearNow(): number {
	return Math.floor(Date.now() / 1_000) * 1_000;
}

/** A sharing-module clock that counts its readings and answers `at`. */
function countingClock(at: number) {
	let readings = 0;
	return {
		clock: Object.freeze({
			now: () => {
				readings += 1;
				return new Date(at);
			},
		}) as SharingClock,
		readings: () => readings,
	};
}

async function listedIds(tenant: Tenant): Promise<string> {
	const page = await tenant.listAccess({ type: "project", limit: 100 });
	return page.resources
		.map((entry) => entry.resource.id)
		.sort()
		.join(",");
}

const decidesExpiryAtTheSnapshot = {
	name: "listAccess decides membership expiry at the snapshot's instant, never the module clock",
	async run(factory: SharingListAccessScopeFactory) {
		// The adapter's clock (and a database's own) is the time the case runs; the module clock
		// answers a day later, when every grant below has expired. A strict page never reads it.
		const now = nearNow();
		const test = await factory.create({ clock: Object.freeze({ now: () => new Date(now) }) });
		const hour = 3_600_000;
		for (const [id, expiresAt] of [
			["expiring_one", now + hour],
			["expiring_two", now + hour],
			["expired_before", now - hour],
		] as const)
			await test.seed({
				tenantId: tenantA,
				id,
				owner,
				memberships: [{ subject: alice, role: "viewer", expiresAt: new Date(expiresAt) }],
			});
		const module = countingClock(now + 24 * hour);
		const tenant = scopeSharing(
			test.adapter,
			{ assignments: Object.freeze([]) },
			module.clock,
		).forTenant({ tenantId: tenantA, actor: alice });
		equal(
			await listedIds(tenant),
			"expiring_one,expiring_two",
			"both live grants are decided at the snapshot's instant; the expired one stays out",
		);
		equal(module.readings(), 0, "a strict page never reads the sharing module's clock");
		// The module clock is live, not a dead control: an ordinary authorize() of the same grant
		// reads it, and a day later that grant has expired.
		const ordinary = await tenant.authorize({
			resource: { type: "project", id: "expiring_one" },
			action: "read",
		});
		equal(ordinary.allowed, false, "authorize() decides at the module clock, a day later");
		truthy(module.readings() > 0, "authorize() read the sharing module's clock");
	},
};

const comparesFactsExactly = {
	name: "listAccess does not return the old page when a principal fact changes from null to NaN",
	async run(factory: SharingListAccessScopeFactory) {
		const test = await factory.create({ clock: fixedClock });
		await seedScopeWorld(test);
		const principal: {
			assignments: readonly RoleAssignment[];
			subjectAttributes?: Readonly<Record<string, unknown>>;
		} = { assignments, subjectAttributes: Object.freeze({ flag: null }) };
		let armed = false;
		let fired = false;
		const adapter = observePageReads(test.adapter, {
			afterHydration: () => {
				// While the page is open the subject's fact becomes NaN: no storage answer changes,
				// and NaN serializes as null in JSON, so only an exact comparison sees it.
				if (armed && !fired) {
					fired = true;
					principal.subjectAttributes = Object.freeze({ flag: Number.NaN });
				}
			},
		});
		const tenant = scopeSharing(adapter, principal).forTenant({ tenantId: tenantA, actor: alice });
		const before = await tenant.listAccess({ type: "project", limit: 100 });
		equal(projection(before.resources), expectedProjection, "with null the page lists every grant");
		armed = true;
		let caught: unknown;
		try {
			await tenant.listAccess({ type: "project", limit: 100 });
		} catch (error) {
			caught = error;
		}
		truthy(fired, "the change must have run during the listing");
		// The bracket's two reads differ exactly (null versus NaN), so the first attempt is
		// discarded; the second captures the NaN principal, which Rolebook Core refuses as a subject:
		// malformed identity evidence, never the old page and never an empty one.
		truthy(caught, "the listing must not answer a page");
		equal(
			(caught as { readonly reason?: unknown }).reason,
			"identity_evidence_missing",
			"a principal Core refuses is missing identity evidence",
		);
		const direct = await tenant.permissions({ resource: { type: "project", id: "scope_owned" } });
		equal(direct.ok, false, "permissions() under NaN agrees");
	},
};

const answersUnavailableUnderChurn = {
	name: "listAccess answers ACCESS_LISTING_UNAVAILABLE (changed) when the principal keeps changing",
	async run(factory: SharingListAccessScopeFactory) {
		const test = await factory.create({ clock: fixedClock });
		await seedScopeWorld(test);
		const principal = { assignments: assignments as readonly RoleAssignment[] };
		let pages = 0;
		const adapter = observePageReads(test.adapter, {
			onPage: () => {
				pages += 1;
			},
			afterCandidates: () => {
				// Every page sees a principal fact replaced while it is open.
				principal.assignments = Object.freeze(
					principal.assignments.length === 1
						? [...assignments]
						: [assignments[0] as RoleAssignment],
				);
			},
		});
		let caught: unknown;
		try {
			await scopeSharing(adapter, principal)
				.forTenant({ tenantId: tenantA, actor: alice })
				.listAccess({ type: "project", limit: 100 });
		} catch (error) {
			caught = error;
		}
		equal(
			(caught as { readonly code?: unknown } | undefined)?.code,
			"ACCESS_LISTING_UNAVAILABLE",
			"a page that keeps changing is a typed unavailable",
		);
		equal(
			(caught as { readonly name?: unknown } | undefined)?.name,
			"AccessListingUnavailableError",
			"the unavailable answer is an AccessListingUnavailableError",
		);
		equal(
			(caught as { readonly reason?: unknown } | undefined)?.reason,
			"changed",
			"the reason names changed evidence",
		);
		equal(pages, 3, "three attempts, each its own snapshot, then no page");
	},
};

/**
 * The `listAccess()` scope contract: a tenant-wide identity grant of a non-first action on a
 * resource with no sharing row for the actor, beside ownership, a direct membership, two granting
 * teams, a resource-scoped assignment and a team deny of every action. Every backend must list the
 * same resources with the same `allowed` maps and decision codes, and each entry must deep-equal
 * `permissions()` on that backend. Strict pages (ROLEBOOK-33): four cases commit one storage
 * change while a page is open (a resource changed, a membership revoked, a membership granted,
 * each after hydration, and a resource added after candidate selection); the page must be the
 * world before the change and the next page the world after it. A principal changed while a page
 * is open makes the page be read again wholly under the new principal, and one that keeps changing
 * answers `ACCESS_LISTING_UNAVAILABLE` with reason `changed` after three attempts. Expiry is
 * decided at the snapshot's own instant, never the sharing module's clock. The adapter must offer
 * strict pages (`runConsistentPage`); the case identities offer bracketed evidence.
 */
export function sharingListAccessScopeContract(
	factory: SharingListAccessScopeFactory,
): readonly { readonly name: string; run(): Promise<void> }[] {
	return Object.freeze(
		[
			listsEveryGrantSource,
			...snapshotCases,
			rereadsChangedPrincipal,
			decidesExpiryAtTheSnapshot,
			comparesFactsExactly,
			answersUnavailableUnderChurn,
		].map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}
