import { expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type AccessiblePage,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateListingCursorKey,
	InvalidCursorError,
	type MemorySharingAdapter,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";

/**
 * A staged access change across a resumed listing, on the built memory adapter with a team-aware
 * identity written as in teams-reference.test.ts. One tenant has projects a, b and c, all owned by
 * `owner`. The reader holds viewer directly on a, through the team on b, and both ways on c.
 *
 * Each stage is one stable snapshot: nothing changes between its point checks and its walks, and
 * every assertion compares results read inside that stage only. Between stages exactly one access
 * change happens: the reader leaves the team, then the owner revokes the reader's direct viewer
 * membership on c with `revokeMember`.
 *
 * Only the memory adapter runs here. The SQL adapters live in packages that depend on this one,
 * so they are not reachable from this file.
 */

const tenantId = "tenant_a";
const owner: ResourceRef = Object.freeze({ type: "user", id: "owner" });
const reader: ResourceRef = Object.freeze({ type: "user", id: "reader" });
const team: ResourceRef = Object.freeze({ type: "team", id: "crew" });
const individuals: readonly ResourceRef[] = [owner, reader];
const teamFact = "baseline.team-member";
const projectIds = ["a", "b", "c"] as const;

const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

interface Fixture {
	readonly adapter: MemorySharingAdapter;
	/** Sharing sealing and opening cursors under `keys`, over the same adapter and identity. */
	sharingWith(keys: readonly string[]): ResourceSharing<SharingResourceConfigurations>;
	removeTeamMember(user: ResourceRef): void;
	/** Team members, for the stable-snapshot witness. */
	members(): readonly string[];
}

function createFixture(options: { readonly ignoreTeamRemoval?: boolean } = {}): Fixture {
	const crew = new Set<string>([reader.id]);
	const individual = (tenant: string, subject: ResourceRef) =>
		tenant === tenantId &&
		individuals.some((known) => known.type === subject.type && known.id === subject.id);
	const teamExists = (tenant: string, subject: ResourceRef) =>
		tenant === tenantId && subject.type === team.type && subject.id === team.id;
	const eligible = (tenant: string, subject: ResourceRef) =>
		subject.type === "team" ? teamExists(tenant, subject) : individual(tenant, subject);
	const principalOf = (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal => {
		const tenantScope = { type: "workspace", id: input.tenantId };
		if (input.subject.type === "team")
			return {
				eligible: teamExists(input.tenantId, input.subject),
				subject: input.subject,
				tenantScope,
				assignments: [],
				group: true,
			};
		const groups =
			individual(input.tenantId, input.subject) && crew.has(input.subject.id) ? [team] : [];
		return {
			eligible: individual(input.tenantId, input.subject),
			subject: input.subject,
			tenantScope,
			assignments: [],
			groups,
			authorizationFacts: groups.map((group) => ({
				type: teamFact,
				tenantId: input.tenantId,
				subject: input.subject,
				values: { teamId: group.id },
				group,
			})),
		};
	};
	// One eligible identity for point checks (resolvePrincipal) and strict pages (capturePagePrincipal).
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return principalOf(input);
		},
		capturePagePrincipal(input) {
			return { principal: principalOf(input), expiryDependencies: [] };
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapter = createMemorySharingAdapter({
		fenceEligibleSubjects: ({ tenantId: tenant, subjects }) =>
			subjects.every((subject) => eligible(tenant, subject)),
		readEligibleSubjects: ({ tenantId: tenant, subjects }) => ({
			eligible: subjects.every((subject) => eligible(tenant, subject)),
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: ({ tenantId: tenant, facts }) =>
			facts.every(
				(fact) =>
					fact.type === teamFact &&
					tenant === tenantId &&
					fact.values.teamId === team.id &&
					crew.has(fact.subject.id),
			),
	});
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: {
					read: "project:read",
					update: "project:update",
					manage_members: "project:manage_members",
					manage_invitations: "project:manage_invitations",
					transfer_ownership: "project:transfer_ownership",
				},
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter,
			},
		},
	});
	const seedProject = (
		id: string,
		memberships: readonly { readonly subject: ResourceRef; readonly role: string }[],
	) =>
		adapter.seed({
			tenantId,
			resourceId: id,
			resource: trustedResource({ type: "project", id }, [], {}),
			owner,
			memberships,
		});
	// Seeded in order a, b, c.
	seedProject("a", [{ subject: reader, role: "viewer" }]);
	seedProject("b", [{ subject: team, role: "viewer" }]);
	seedProject("c", [
		{ subject: reader, role: "viewer" },
		{ subject: team, role: "viewer" },
	]);
	return {
		adapter,
		sharingWith(keys) {
			return createSharing<SharingResourceConfigurations>({
				definition,
				identity,
				invitationTokens: createHmacInvitationTokens(
					"rbk1_DdINDI-O_OBkbOs1AaMb3VaAb5FHgPIgIkngnMGV7uomVQlV5",
				),
				listingCursorKey: keys,
			});
		},
		removeTeamMember(user) {
			if (!options.ignoreTeamRemoval) crew.delete(user.id);
		},
		members() {
			return [...crew].sort();
		},
	};
}

type Sharing = ResourceSharing<SharingResourceConfigurations>;

async function page(sharing: Sharing, limit: number, cursor?: string): Promise<AccessiblePage> {
	const result = await sharing.forTenant({ tenantId, actor: reader }).listAccessible({
		type: "project",
		action: "read",
		limit,
		...(cursor === undefined ? {} : { cursor }),
	});
	// Every page must be well formed: within its limit, continued exactly when not exhausted.
	expect(result.resources.length).toBeLessThanOrEqual(limit);
	if (result.exhausted) expect(result.nextCursor).toBeUndefined();
	else expect(typeof result.nextCursor).toBe("string");
	for (const entry of result.resources) {
		expect(entry.resource.type).toBe("project");
	}
	return result;
}

/**
 * Walk every page from `cursor` (or the start) to exhaustion with limit 1 and return the IDs in
 * order. Refuses duplicates, out-of-order keys, repeated cursors and a walk that never ends. Any
 * thrown error propagates: an empty page is never taken for a refusal, nor a refusal for one.
 */
async function walk(sharing: Sharing, cursor?: string): Promise<readonly string[]> {
	const ids: string[] = [];
	const seenCursors = new Set<string>(cursor === undefined ? [] : [cursor]);
	let next = cursor;
	// Three resources at one candidate per page need at most four calls; allow slack for empty pages.
	for (let calls = 0; calls < 8; calls += 1) {
		const result = await page(sharing, 1, next);
		for (const entry of result.resources) {
			const id = entry.resource.id;
			expect(ids).not.toContain(id);
			if (ids.length > 0) expect(id > (ids.at(-1) as string)).toBe(true);
			ids.push(id);
		}
		if (result.exhausted) return ids;
		const continuation = result.nextCursor as string;
		expect(seenCursors.has(continuation)).toBe(false);
		seenCursors.add(continuation);
		next = continuation;
	}
	throw new Error("listing did not exhaust");
}

async function points(sharing: Sharing): Promise<readonly string[]> {
	const allowed: string[] = [];
	for (const id of projectIds) {
		const decision = await sharing
			.forTenant({ tenantId, actor: reader })
			.authorize({ resource: { type: "project", id }, action: "read" });
		expect(typeof decision.allowed).toBe("boolean");
		if (decision.allowed) allowed.push(id);
	}
	return allowed;
}

/** The thrown value of `operation`; fails when it resolves, even to an empty page. */
async function refusal(operation: () => Promise<unknown>): Promise<unknown> {
	try {
		await operation();
	} catch (error) {
		return error;
	}
	throw new Error("expected a visible refusal, but the call resolved");
}

function expectInvalidCursor(error: unknown): void {
	expect(error).toBeInstanceOf(InvalidCursorError);
	expect((error as InvalidCursorError).code).toBe("INVALID_CURSOR");
}

/** Run `body` inside one stable snapshot: no audit event and no team change may occur during it. */
async function stable<T>(fixture: Fixture, body: () => Promise<T>): Promise<T> {
	const audit = fixture.adapter.readAudit().length;
	const members = fixture.members();
	const result = await body();
	expect(fixture.adapter.readAudit().length).toBe(audit);
	expect(fixture.members()).toEqual(members);
	return result;
}

interface Evidence {
	readonly stage1: { readonly points: readonly string[]; readonly walk: readonly string[] };
	readonly firstPage: readonly string[];
	readonly stage2: {
		readonly points: readonly string[];
		readonly walk: readonly string[];
		readonly resumeFirstPage: readonly string[];
		readonly resumeFirstExhausted: boolean;
		readonly resume: readonly string[];
		readonly rotatedResume: readonly string[];
	};
	readonly stage3: { readonly points: readonly string[]; readonly walk: readonly string[] };
}

class StaleTeamAccess extends Error {
	constructor(readonly allowed: readonly string[]) {
		super("stage 2 still grants team-only access");
	}
}

async function stagedAccessChange(fixture: Fixture): Promise<Evidence> {
	const keyA = generateListingCursorKey();
	const keyB = generateListingCursorKey();
	const sharing = fixture.sharingWith([keyA]);

	// Stage 1: direct on a, team on b, both on c.
	const stage1 = await stable(fixture, async () => {
		const allowed = await points(sharing);
		const walked = await walk(sharing);
		expect(await points(sharing)).toEqual(allowed);
		return { points: allowed, walk: walked };
	});
	expect(stage1.points).toEqual(["a", "b", "c"]);
	expect(stage1.walk).toEqual(stage1.points);
	const first = await stable(fixture, () => page(sharing, 1));
	const firstPage = first.resources.map((entry) => entry.resource.id);
	expect(firstPage).toEqual(["a"]);
	expect(first.exhausted).toBe(false);
	const retained = first.nextCursor as string;

	// Change 1: the reader leaves the team.
	fixture.removeTeamMember(reader);

	// Stage 2: the retained cursor still opens; b drops out.
	const stage2 = await stable(fixture, async () => {
		const allowed = await points(sharing);
		const walked = await walk(sharing);
		const resumed = await page(sharing, 1, retained);
		const resume = await walk(sharing, retained);
		// A replaced key invalidates every outstanding cursor; keeping the old key to open restores it.
		expectInvalidCursor(await refusal(() => page(fixture.sharingWith([keyB]), 1, retained)));
		const rotatedResume = await walk(fixture.sharingWith([keyB, keyA]), retained);
		// A cursor is bound to its actor and action: neither another reader nor another action opens it.
		expectInvalidCursor(
			await refusal(() =>
				sharing
					.forTenant({ tenantId, actor: owner })
					.listAccessible({ type: "project", action: "read", limit: 1, cursor: retained }),
			),
		);
		expectInvalidCursor(
			await refusal(() =>
				sharing
					.forTenant({ tenantId, actor: reader })
					.listAccessible({ type: "project", action: "update", limit: 1, cursor: retained }),
			),
		);
		expect(await points(sharing)).toEqual(allowed);
		return {
			points: allowed,
			walk: walked,
			resumeFirstPage: resumed.resources.map((entry) => entry.resource.id),
			resumeFirstExhausted: resumed.exhausted,
			resume,
			rotatedResume,
		};
	});
	if (stage2.points.includes("b")) throw new StaleTeamAccess(stage2.points);
	expect(stage2.points).toEqual(["a", "c"]);
	expect(stage2.walk).toEqual(stage2.points);
	expect(stage2.resume).toEqual(["c"]);
	expect(stage2.rotatedResume).toEqual(["c"]);
	expect(stage2.points.filter((id) => id > "a")).toEqual([...stage2.resume]);

	// Change 2: the owner revokes the reader's direct viewer membership on c.
	const revoked = await sharing.forTenant({ tenantId, actor: owner }).execute({
		kind: "revokeMember",
		resource: { type: "project", id: "c" },
		subject: reader,
		idempotencyKey: "baseline-resume-revoke-c",
	});
	expect(revoked.ok).toBe(true);
	expect(revoked.code).toBe("APPLIED");

	// Stage 3: a fresh walk sees only a.
	const stage3 = await stable(fixture, async () => {
		const allowed = await points(sharing);
		const walked = await walk(sharing);
		expect(await points(sharing)).toEqual(allowed);
		return { points: allowed, walk: walked };
	});
	expect(stage3.points).toEqual(["a"]);
	expect(stage3.walk).toEqual(stage3.points);

	return { stage1, firstPage, stage2, stage3 };
}

test("memory adapter: a staged access change keeps every stage's walk equal to its point checks", async () => {
	const evidence = await stagedAccessChange(createFixture());
	expect(evidence).toEqual({
		stage1: { points: ["a", "b", "c"], walk: ["a", "b", "c"] },
		firstPage: ["a"],
		stage2: {
			points: ["a", "c"],
			walk: ["a", "c"],
			resumeFirstPage: ["c"],
			resumeFirstExhausted: true,
			resume: ["c"],
			rotatedResume: ["c"],
		},
		stage3: { points: ["a"], walk: ["a"] },
	});
});

test("memory adapter: an identity that ignores the team removal fails the staged change", async () => {
	const error = await refusal(() => stagedAccessChange(createFixture({ ignoreTeamRemoval: true })));
	expect(error).toBeInstanceOf(StaleTeamAccess);
	expect((error as StaleTeamAccess).allowed).toEqual(["a", "b", "c"]);
});
