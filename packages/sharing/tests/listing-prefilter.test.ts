import { describe, expect, test } from "bun:test";
import {
	definePolicy,
	type RoleAssignment,
	type RolebookPolicy,
	type Subject,
	trustedResource,
} from "@rolebook/core";
import { createConsistentPageRunner } from "../src/consistent-page.js";
import { createCursorSealers } from "../src/cursors.js";
import {
	AuthorizedKeyLimitError,
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	MAX_CANDIDATE_HINT_SIZE,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingResourceConfiguration,
	type TenantPrincipal,
} from "../src/index.js";
import { runAuthorizedKeyRead } from "../src/internal/transaction-runtime.js";
import {
	anyActionCandidatePlan,
	type ListingCandidatePlan,
	listingCandidatePlan,
	resourceTypeIsWithinScope,
	roleGrantsUnconditionally,
	roleMayDeny,
	roleMayGrantResourceWide,
} from "../src/prefilter.js";
import { listingCursorV1 } from "./fixtures/listing-cursor-v1.js";
import {
	inProcessIdentity,
	staticPageIdentity,
	withPageHooks,
	withPageReads,
} from "./page-hooks.js";

const tenantId = "workspace_a";
const start = new Date("2025-01-01T00:00:00.000Z");
const HOUR = 3_600_000;
const alice = Object.freeze({ type: "user", id: "alice" });
const owner = Object.freeze({ type: "user", id: "owner" });
const design = Object.freeze({ type: "team", id: "design" });
const draft = { fact: "resource.status", operator: "equals", value: "draft" } as const;
const locked = { fact: "resource.status", operator: "equals", value: "locked" } as const;
const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		folder: { parent: "workspace", actions: ["read"] },
		project: { parent: "folder", actions: ["read", "update"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_drafter: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:update", where: draft }],
		},
		project_titles: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:update", fields: ["title"] }],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:update" }],
		},
		project_reviewer: { scope: "project", inherits: ["project_viewer"], rules: [] },
		workspace_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		workspace_drafts: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:update", where: draft }],
		},
		workspace_lock: {
			scope: "workspace",
			rules: [{ effect: "deny", permission: "project:update", where: locked }],
		},
		folder_reader: { scope: "folder", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const memberRoles = {
	viewer: "project_viewer",
	editor: "project_editor",
	drafter: "project_drafter",
	titles: "project_titles",
	blocked: "project_blocked",
	reviewer: "project_reviewer",
} as const;

const directRoles = ["viewer", "editor", "drafter", "titles", "blocked", "reviewer"] as const;
const malformedMemberRoles = `memberRoles must contain at most ${MAX_CANDIDATE_HINT_SIZE} valid member-role labels`;

function resourceId(index: number): string {
	return `r${String(index).padStart(2, "0")}`;
}

function statusFor(index: number): "draft" | "published" | "locked" {
	if (index % 3 === 1) return "published";
	if (index % 3 === 2) return "locked";
	return "draft";
}

function assignment(
	role: string,
	type: string,
	id: string,
	appliesTo: "self" | "descendants",
): RoleAssignment {
	return Object.freeze({
		subject: alice,
		role,
		scope: Object.freeze({
			resource: Object.freeze({ type, id }),
			appliesTo,
		}),
	});
}

const scenarios = {
	S1: [],
	S2: [assignment("workspace_reader", "workspace", tenantId, "descendants")],
	S3: [assignment("workspace_drafts", "workspace", tenantId, "descendants")],
	S4: [
		assignment("workspace_reader", "workspace", tenantId, "descendants"),
		assignment("workspace_lock", "workspace", tenantId, "descendants"),
	],
	S5: [assignment("project_editor", "project", "r09", "self")],
	S6: [assignment("folder_reader", "folder", "folder_a", "descendants")],
	S7: [
		{
			subject: alice,
			role: "nonexistent_role",
			scope: {
				resource: { type: "project", id: "r01" },
				appliesTo: "self" as const,
			},
		},
	],
} as const satisfies Record<string, readonly RoleAssignment[]>;

function principalFor(assignments: readonly RoleAssignment[]): TenantPrincipal {
	return Object.freeze({
		eligible: true,
		subject: alice as Subject,
		tenantScope: Object.freeze({ type: "workspace", id: tenantId }),
		assignments: Object.freeze(assignments),
		groups: Object.freeze([design]),
	});
}

function projectConfiguration(adapter: SharingAdapter) {
	return {
		memberRoles,
		ownershipRole: "project_owner" as const,
		actions: { read: "project:read" as const, update: "project:update" as const },
		management: {
			members: "project:update" as const,
			invitations: "project:update" as const,
			ownership: "project:update" as const,
		},
		adapter,
	};
}

interface RecordedCandidates {
	readonly includeAllTenantResources: boolean;
	readonly resourceIds: readonly string[];
	readonly memberRoles: readonly string[] | undefined;
	readonly limit: number;
}

function seedThirty(memory: MemorySharingAdapter): void {
	for (let index = 0; index < 30; index += 1) {
		const id = resourceId(index);
		const ownedByAlice = index === 5 || index === 12;
		const memberships: {
			subject: { type: string; id: string };
			role: string;
			expiresAt?: Date;
		}[] = [];
		const directIndex = index % 7;
		if (!ownedByAlice && directIndex !== 6) {
			const role = directRoles[directIndex];
			if (role !== undefined) {
				memberships.push({
					subject: alice,
					role,
					...(index % 6 === 2 ? { expiresAt: new Date(start.getTime() + HOUR) } : {}),
				});
			}
		}
		const designRole = index % 5 === 0 ? "blocked" : index % 4 === 1 ? "editor" : undefined;
		if (designRole !== undefined) memberships.push({ subject: design, role: designRole });
		memory.seed({
			tenantId,
			resourceId: id,
			resource: trustedResource(
				{ type: "project", id },
				[
					{ type: "folder", id: index < 15 ? "folder_a" : "folder_b" },
					{ type: "workspace", id: tenantId },
				],
				{ status: statusFor(index) },
			),
			owner: ownedByAlice ? alice : owner,
			memberships,
		});
	}
}

async function createHarness(listingCursorKey = generateListingCursorKey()) {
	const clock = {
		value: start,
		now() {
			return this.value;
		},
	};
	const assignmentsFor: { current: readonly RoleAssignment[] } = { current: [] };
	const memory = createMemorySharingAdapter({ clock });
	const recorded: RecordedCandidates[] = [];
	const batchSizes: number[] = [];
	const adapter: SharingAdapter = withPageReads(
		{
			...memory,
		},
		{
			async listCandidates(input, read) {
				recorded.push({
					includeAllTenantResources: input.includeAllTenantResources,
					resourceIds: [...input.resourceIds],
					memberRoles: input.memberRoles === undefined ? undefined : [...input.memberRoles],
					limit: input.limit,
				});
				return read(input);
			},
			async readAccessBatch(input, read) {
				batchSizes.push(input.resourceIds.length);
				return read(input);
			},
		},
	);
	const configuration = projectConfiguration(adapter);
	const sharing = createSharing({
		definition: defineSharing({ policy, resources: { project: configuration } }),
		identity: staticPageIdentity({
			async resolvePrincipal(input) {
				const subject = [alice, owner].find(
					(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
				);
				return Object.freeze({
					eligible: input.tenantId === tenantId && subject !== undefined,
					subject: (subject ?? input.subject) as Subject,
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze(subject === alice ? assignmentsFor.current : []),
					...(subject === alice ? { groups: Object.freeze([design]) } : {}),
				});
			},
			async matchesInvitationRecipient() {
				return false;
			},
		}),
		clock,
		listingCursorKey,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	});
	seedThirty(memory);
	for (const id of ["r07", "r20"]) {
		const issued = await sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "issueInvitation",
			resource: { type: "project", id },
			recipient: { type: "subject", subject: alice },
			role: "editor",
			expiresAt: new Date(start.getTime() + 24 * HOUR),
			idempotencyKey: `listing-invite-${id}`,
		});
		expect(issued.ok).toBe(true);
	}
	return { clock, memory, configuration, sharing, recorded, batchSizes, assignmentsFor };
}

async function listAll(
	sharing: Awaited<ReturnType<typeof createHarness>>["sharing"],
	actor: { readonly type: string; readonly id: string },
	action: "read" | "update",
	limit: number,
): Promise<readonly string[]> {
	const found: string[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 500; calls += 1) {
		const page = await sharing.forTenant({ tenantId, actor }).listAccessible({
			type: "project",
			action,
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		found.push(...page.resources.map((entry) => entry.resource.id));
		if (page.exhausted) return found;
		if (page.nextCursor === undefined) throw new Error("a non-exhausted page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listing did not exhaust");
}

async function allowedIds(
	sharing: Awaited<ReturnType<typeof createHarness>>["sharing"],
	actor: { readonly type: string; readonly id: string },
	action: "read" | "update",
): Promise<readonly string[]> {
	const found: string[] = [];
	for (let index = 0; index < 30; index += 1) {
		const id = resourceId(index);
		if (
			(
				await sharing.forTenant({ tenantId, actor }).authorize({
					resource: { type: "project", id },
					action,
				})
			).allowed
		)
			found.push(id);
	}
	return found;
}

describe("complete authorized keys", () => {
	const context = { tenantId, actor: alice };

	test("a selection cannot fall back to the general candidate scan", async () => {
		const { sharing, configuration } = await createHarness();
		const read = (selection: object) =>
			runAuthorizedKeyRead(
				sharing,
				configuration.adapter,
				{ context, type: "project", action: "read", ...selection },
				async (_page, keys) => keys,
			);
		await expect(read({ directMembershipOnly: true })).rejects.toMatchObject({
			reason: "capability_missing",
		});
		await expect(read({ resourceIds: [] })).rejects.toMatchObject({ reason: "capability_missing" });
		await expect(read({ resourceIDs: [] })).rejects.toThrow(TypeError);
		await expect(read({ directMembershipOnly: undefined })).rejects.toThrow(TypeError);
		await expect(read({ resourceIds: ["\ud800"] })).rejects.toThrow(RangeError);
	});

	test("selected keys may be absent, but every candidate must have matching evidence", async () => {
		const memory = createMemorySharingAdapter();
		seedThirty(memory);
		const principal = principalFor(scenarios.S3);
		let offered = ["r00", "r01", "r03"];
		let foreign = false;
		const adapter: SharingAdapter = {
			...memory,
			runConsistentPage: createConsistentPageRunner({
				microsecondInstants: false,
				prepare: () => ({ identityInSnapshot: true }),
				open: () => ({
					begin: async () => ({
						evaluatedAt: start.toISOString(),
						identity: { kind: "capture" as const, snapshot: { principal, expiryDependencies: [] } },
					}),
					listCandidates: async () => {
						throw new Error("unexpected general scan");
					},
					listKeyCandidates: async (_request, selection) => {
						expect(selection?.resourceIds).toEqual(["r03", "missing", "r01", "r00", "r05"]);
						return {
							candidates: offered.map((resourceId) => ({ resourceId, cursor: resourceId })),
							exhausted: true,
						};
					},
					hydrate: async ({ resourceIds, principals }) => {
						const states = await memory.readAccessBatch({
							tenantId,
							resourceIds,
							requestingPrincipals: principals,
							requiredEligibleSubjects: [alice],
						});
						return foreign ? states.map((state) => ({ ...state, tenantId: "another" })) : states;
					},
					seal: async () => "sealed" as const,
					commit: async () => undefined,
					abort: () => undefined,
					settled: Promise.resolve(),
				}),
			}),
		};
		const sharing = createSharing({
			definition: defineSharing({ policy, resources: { project: projectConfiguration(adapter) } }),
			identity: inProcessIdentity(() => principal),
			diagnostics: {},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: generateListingCursorKey(),
		});
		let calls = 0;
		const read = () =>
			runAuthorizedKeyRead(
				sharing,
				adapter,
				{
					context,
					type: "project",
					action: "update",
					directMembershipOnly: true,
					resourceIds: ["r03", "missing", "r01", "r00", "r05", "r03"],
				},
				async (_page, keys) => {
					calls += 1;
					return keys;
				},
			);
		const before = sharing.diagnostics().candidateScans;
		const keys = await read();
		expect(keys).toEqual(["r03", "r01"]);
		expect(Object.isFrozen(keys)).toBe(true);
		// Respectively outside the selection, missing on hydration, and owner without membership.
		for (const bad of ["r02", "missing", "r05"]) {
			offered = ["r01", bad];
			await expect(read()).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		}
		offered = ["r01"];
		foreign = true;
		await expect(read()).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		expect(calls).toBe(1);
		expect(sharing.diagnostics().candidateScans).toEqual(before);
	});

	test("Core decides conditional grants, independent allows and applicable denies", async () => {
		const { sharing, configuration, assignmentsFor, batchSizes } = await createHarness();
		assignmentsFor.current = scenarios.S3;
		const ids = await runAuthorizedKeyRead(
			sharing,
			configuration.adapter,
			{ context, type: "project", action: "update" },
			async (_page, keys) => keys,
		);
		expect(ids).toEqual(await allowedIds(sharing, alice, "update"));
		expect(ids).toContain("r03"); // draft
		expect(ids).not.toContain("r07"); // published, no other allow
		expect(ids).toContain("r01"); // published, editor
		expect(ids).not.toContain("r00"); // draft, team deny
		expect(batchSizes).toEqual([30]);
		expect(Object.isFrozen(ids)).toBe(true);
	});

	test("a versioned read hydrates at most ten batches of 200 and never returns a prefix", async () => {
		const policyStore = createMemoryPolicyStore();
		const memory = createMemorySharingAdapter({ fencePolicy: policyStore.fence });
		const sizes: number[] = [];
		const adapter = withPageHooks(memory, {
			afterReadAccessBatch({ input }) {
				sizes.push(input.resourceIds.length);
			},
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({ policy, resources: { project: projectConfiguration(adapter) } }),
			policyStore,
			identity: inProcessIdentity(() => principalFor(scenarios.S2)),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: generateListingCursorKey(),
		});
		function seed(index: number) {
			const id = resourceId(index);
			memory.seed({
				tenantId,
				resourceId: id,
				owner,
				resource: trustedResource({ type: "project", id }, [
					{ type: "folder", id: "folder" },
					{ type: "workspace", id: tenantId },
				]),
			});
		}
		let calls = 0;
		const read = () =>
			runAuthorizedKeyRead(
				sharing,
				adapter,
				{ context, type: "project", action: "read" },
				async (_page, keys) => {
					calls += 1;
					return keys;
				},
			);
		for (let index = 0; index < 2_000; index += 1) seed(index);
		expect(await read()).toHaveLength(2_000);
		expect(sizes).toEqual(Array(10).fill(200));
		seed(2_000);
		await expect(read()).rejects.toBeInstanceOf(AuthorizedKeyLimitError);
		expect(sizes).toEqual(Array(20).fill(200));
		expect(calls).toBe(1);
	}, 15_000);

	test.each(["duplicate", "cursor cycle", "no progress"] as const)(
		"rejects %s before the application sees keys",
		async (fault) => {
			const memory = createMemorySharingAdapter();
			seedThirty(memory);
			let step = 0;
			const adapter = withPageHooks(memory, {
				mapCandidates() {
					if (fault === "no progress")
						return { candidates: [], nextCursor: "c1", exhausted: false };
					const index = step++;
					const cursor = fault === "cursor cycle" && index === 2 ? "c0" : `c${index}`;
					const id = fault === "duplicate" ? "r00" : resourceId(index);
					return {
						candidates: [{ resourceId: id, cursor }],
						nextCursor: cursor,
						exhausted: index === 2,
					};
				},
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: { project: projectConfiguration(adapter) },
				}),
				identity: inProcessIdentity(() => principalFor(scenarios.S2)),
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				listingCursorKey: generateListingCursorKey(),
			});
			let called = false;
			const read = runAuthorizedKeyRead(
				sharing,
				adapter,
				{ context, type: "project", action: "read" },
				async () => {
					called = true;
				},
			);
			await expect(read).rejects.toMatchObject({
				code: fault === "cursor cycle" ? "INVALID_CANDIDATE_PAGE" : "ACCESS_LISTING_UNAVAILABLE",
			});
			expect(called).toBe(false);
			expect(adapter.counters.pages).toBe(1);
		},
	);
});

describe("listing pre-filter", () => {
	test("P1 differential: pages equal authorize for every scenario, action, limit, and clock", async () => {
		const harness = await createHarness();
		const clocks = [start, new Date(start.getTime() + 2 * HOUR)];
		for (const [name, assignments] of Object.entries(scenarios)) {
			harness.assignmentsFor.current = assignments;
			for (const action of ["read", "update"] as const) {
				for (const limit of [1, 3, 100]) {
					for (const at of clocks) {
						harness.clock.value = at;
						if (name === "S7") {
							// An assignment naming a role the policy lacks is malformed authority, not a
							// denial: authorize() denies uniformly, a strict page is unavailable (ROLEBOOK-33).
							expect(await allowedIds(harness.sharing, alice, action)).toEqual([]);
							await expect(listAll(harness.sharing, alice, action, limit)).rejects.toMatchObject({
								code: "ACCESS_LISTING_UNAVAILABLE",
								reason: "identity_evidence_missing",
							});
							continue;
						}
						const listed = await listAll(harness.sharing, alice, action, limit);
						const expected = await allowedIds(harness.sharing, alice, action);
						expect(listed, `${name} ${action} limit ${limit} at ${at.toISOString()}`).toEqual(
							expected,
						);
					}
				}
			}
		}
	}, 60_000);

	test("P2 plan values", () => {
		const configuration = projectConfiguration(createMemorySharingAdapter());
		defineSharing({ policy, resources: { project: configuration } });
		const plan = (
			assignments: readonly RoleAssignment[],
			permission: "project:read" | "project:update",
		) =>
			listingCandidatePlan(
				policy,
				configuration as SharingResourceConfiguration,
				principalFor(assignments),
				"project",
				permission,
			);
		expect(plan(scenarios.S1, "project:read")).toEqual({
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["viewer", "editor", "reviewer"],
			dense: false,
		});
		expect(plan(scenarios.S1, "project:update")).toEqual({
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["editor", "drafter"],
			dense: false,
		});
		expect(plan(scenarios.S2, "project:read")).toEqual({
			includeAllTenantResources: true,
			resourceIds: [],
			memberRoles: undefined,
			dense: true,
		});
		expect(plan(scenarios.S2, "project:update")).toEqual({
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["editor", "drafter"],
			dense: false,
		});
		expect(plan(scenarios.S3, "project:update")).toEqual({
			includeAllTenantResources: true,
			resourceIds: [],
			memberRoles: undefined,
			dense: false,
		});
		expect(plan(scenarios.S4, "project:read")).toEqual({
			includeAllTenantResources: true,
			resourceIds: [],
			memberRoles: undefined,
			dense: true,
		});
		expect(plan(scenarios.S4, "project:update")).toEqual({
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["editor", "drafter"],
			dense: false,
		});
		expect(plan(scenarios.S5, "project:update")).toEqual({
			includeAllTenantResources: false,
			resourceIds: ["r09"],
			memberRoles: ["editor", "drafter"],
			dense: false,
		});
		expect(plan(scenarios.S6, "project:read")).toEqual({
			includeAllTenantResources: true,
			resourceIds: [],
			memberRoles: undefined,
			dense: false,
		});
		expect(plan(scenarios.S7, "project:read")).toEqual({
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["viewer", "editor", "reviewer"],
			dense: false,
		});
	});

	test("P3 role helpers", () => {
		expect(roleMayGrantResourceWide(policy, "project_drafter", "project:update")).toBe(true);
		expect(roleMayGrantResourceWide(policy, "project_reviewer", "project:read")).toBe(true);
		expect(roleMayGrantResourceWide(policy, "project_titles", "project:update")).toBe(false);
		expect(roleMayGrantResourceWide(policy, "project_blocked", "project:update")).toBe(false);
		expect(roleMayGrantResourceWide(policy, "toString", "project:read")).toBe(false);
		expect(roleGrantsUnconditionally(policy, "project_drafter", "project:update")).toBe(false);
		expect(roleGrantsUnconditionally(policy, "project_owner", "project:update")).toBe(true);
		expect(roleMayDeny(policy, "project_blocked", "project:update")).toBe(true);
		expect(roleMayDeny(policy, "workspace_lock", "project:update")).toBe(true);
		expect(roleMayDeny(policy, "project_viewer", "project:read")).toBe(false);
		const cyclic = {
			resources: {},
			roles: {
				a: { scope: "project", inherits: ["b"], rules: [] },
				b: { scope: "project", inherits: ["a"], rules: [] },
			},
		} as RolebookPolicy;
		expect(roleMayGrantResourceWide(cyclic, "a", "project:read")).toBe(false);
	});

	test("P4 adapter input", async () => {
		const harness = await createHarness();
		harness.assignmentsFor.current = scenarios.S1;
		await listAll(harness.sharing, alice, "update", 100);
		expect(harness.recorded.length).toBeGreaterThan(0);
		for (const input of harness.recorded) expect(input.memberRoles).toEqual(["editor", "drafter"]);

		harness.recorded.length = 0;
		harness.assignmentsFor.current = scenarios.S2;
		await listAll(harness.sharing, alice, "read", 100);
		expect(harness.recorded.length).toBeGreaterThan(0);
		for (const input of harness.recorded) {
			expect(input.memberRoles).toBeUndefined();
			expect(input.includeAllTenantResources).toBe(true);
		}
	});

	test("P5 memory exact narrowing", async () => {
		const harness = await createHarness();
		const base = {
			tenantId,
			principals: [alice, design],
			includeAllTenantResources: false as const,
			resourceIds: [] as const,
			limit: 100,
		};
		const ids = (await harness.memory.listCandidates({ ...base, memberRoles: [] })).candidates.map(
			(candidate) => candidate.resourceId,
		);
		expect(ids).toEqual(["r05", "r12"]);

		const blocked: string[] = [];
		for (let index = 0; index < 30; index += 1) {
			if (index % 7 === 4 || index % 5 === 0 || index === 5 || index === 12)
				blocked.push(resourceId(index));
		}
		blocked.sort();
		expect(
			(await harness.memory.listCandidates({ ...base, memberRoles: ["blocked"] })).candidates.map(
				(candidate) => candidate.resourceId,
			),
		).toEqual(blocked);

		harness.clock.value = new Date(start.getTime() + 2 * HOUR);
		const unfiltered: string[] = [];
		for (let index = 0; index < 30; index += 1) {
			const owned = index === 5 || index === 12;
			const aliceDirect = index % 7 !== 6;
			const designRole = index % 5 === 0 || index % 4 === 1;
			if (owned || aliceDirect || designRole) unfiltered.push(resourceId(index));
		}
		unfiltered.sort();
		expect(
			(await harness.memory.listCandidates(base)).candidates.map(
				(candidate) => candidate.resourceId,
			),
		).toEqual(unfiltered);

		for (const memberRolesValue of ["editor", [""], [42], Array<string>(257).fill("x")]) {
			await expect(
				harness.memory.listCandidates({
					...base,
					memberRoles: memberRolesValue as never,
				}),
			).rejects.toThrow(RangeError);
			await expect(
				harness.memory.listCandidates({
					...base,
					memberRoles: memberRolesValue as never,
				}),
			).rejects.toThrow(malformedMemberRoles);
		}
	});

	test("P6 dense fill", async () => {
		const { sharing, batchSizes } = await denseHarness(false);
		const pages = await pagesOf(sharing, 100);
		expect(pages.map((page) => page.resources.length)).toEqual([100, 100, 50]);
		expect(pages.map((page) => page.exhausted)).toEqual([false, false, true]);
		expect(batchSizes.reduce((sum, size) => sum + size, 0)).toBe(250);
	});

	test("P8 dense plan with a denied candidate", async () => {
		const { sharing, configuration, batchSizes, limits } = await denseHarness(true);
		expect(
			listingCandidatePlan(
				policy,
				configuration as SharingResourceConfiguration,
				principalFor(scenarios.S2),
				"project",
				"project:read",
			).dense,
		).toBe(true);
		for (const id of ["d000", "d009"]) {
			expect(
				(
					await sharing.forTenant({ tenantId, actor: alice }).authorize({
						resource: { type: "project", id },
						action: "read",
					})
				).allowed,
			).toBe(false);
		}
		const tenant = sharing.forTenant({ tenantId, actor: alice });
		const first = await tenant.listAccessible({ type: "project", action: "read", limit: 100 });
		expect(limits).toEqual([100, 10]);
		const pages = [first];
		let cursor = first.nextCursor;
		for (let calls = 0; calls < 10 && !pages.at(-1)?.exhausted; calls += 1) {
			if (cursor === undefined) throw new Error("a non-exhausted page must continue");
			const page = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 100,
				cursor,
			});
			pages.push(page);
			cursor = page.nextCursor;
		}
		expect(pages.map((page) => page.resources.length)).toEqual([100, 100, 40]);
		expect(pages.map((page) => page.exhausted)).toEqual([false, false, true]);
		const listed = pages.flatMap((page) => page.resources.map((entry) => entry.resource.id));
		const expected: string[] = [];
		for (let index = 10; index < 250; index += 1)
			expected.push(`d${String(index).padStart(3, "0")}`);
		expect(listed).toEqual(expected);
		expect(new Set(listed).size).toBe(listed.length);
		expect(limits.every((limit) => limit <= 100)).toBe(true);
		expect(batchSizes.reduce((sum, size) => sum + size, 0)).toBe(250);
	});

	test("P7 cursor compatibility", async () => {
		expect(
			createCursorSealers(listingCursorV1.listingCursorKey).listing.unseal(
				listingCursorV1.cursor,
				listingCursorV1.scope,
			),
		).toBe("a1999");

		const calls = { identity: 0, candidates: 0 };
		const memory = createMemorySharingAdapter();
		const adapter: SharingAdapter = withPageReads(
			{
				...memory,
			},
			{
				async listCandidates(input, read) {
					calls.candidates += 1;
					return read(input);
				},
			},
		);
		const cursorPolicy = definePolicy({
			resources: {
				workspace: { actions: ["read"] },
				project: { parent: "workspace", actions: ["read", "update"] },
			},
			roles: {
				project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
				project_viewer: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
				project_editor: {
					scope: "project",
					rules: [
						{ effect: "allow", permission: "project:read" },
						{ effect: "allow", permission: "project:update" },
					],
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy: cursorPolicy,
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer", editor: "project_editor" },
						ownershipRole: "project_owner",
						actions: { read: "project:read", update: "project:update" },
						management: {
							members: "project:update",
							invitations: "project:update",
							ownership: "project:update",
						},
						adapter,
					},
				},
			}),
			identity: staticPageIdentity({
				async resolvePrincipal(input) {
					calls.identity += 1;
					return Object.freeze({
						eligible: input.tenantId === "workspace_a",
						subject: Object.freeze({ type: input.subject.type, id: input.subject.id }) as Subject,
						tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
						assignments: Object.freeze([]),
					});
				},
				async matchesInvitationRecipient() {
					return false;
				},
			}),
			listingCursorKey: listingCursorV1.listingCursorKey,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const createdAt = new Date("2025-01-01T00:00:00.000Z");
		for (let index = 0; index < 3_000; index += 1) {
			const id = `a${String(index).padStart(4, "0")}`;
			memory.seed({
				tenantId: "workspace_a",
				resourceId: id,
				resource: trustedResource(
					{ type: "project", id },
					[{ type: "workspace", id: "workspace_a" }],
					{},
				),
				owner,
				createdAt,
				memberships: [
					{ subject: alice, role: index === 2_500 || index === 2_700 ? "editor" : "viewer" },
				],
			});
		}
		const aliceTenant = sharing.forTenant({ tenantId: "workspace_a", actor: alice });
		const first = await aliceTenant.listAccessible({
			type: "project",
			action: "update",
			limit: 1,
			cursor: listingCursorV1.cursor,
		});
		expect(first.resources.map((entry) => entry.resource.id)).toEqual(["a2500"]);
		const continued = first.resources.map((entry) => entry.resource.id);
		let cursor = first.nextCursor;
		let exhausted = first.exhausted;
		for (let callsMade = 0; callsMade < 10 && !exhausted; callsMade += 1) {
			if (cursor === undefined) throw new Error("a non-exhausted page must continue");
			const page = await aliceTenant.listAccessible({
				type: "project",
				action: "update",
				limit: 1,
				cursor,
			});
			continued.push(...page.resources.map((entry) => entry.resource.id));
			cursor = page.nextCursor;
			exhausted = page.exhausted;
		}
		expect(continued).toEqual([...listingCursorV1.expectedContinuation]);
		expect(new Set(continued).size).toBe(continued.length);

		const fromStart = await listUpdate(aliceTenant);
		expect(fromStart).toEqual([...listingCursorV1.expectedContinuation]);
		const oracle: string[] = [];
		for (let index = 0; index < 3_000; index += 1) {
			const id = `a${String(index).padStart(4, "0")}`;
			if (
				(
					await aliceTenant.authorize({
						resource: { type: "project", id },
						action: "update",
					})
				).allowed
			)
				oracle.push(id);
		}
		expect(fromStart).toEqual(oracle);

		const tampered = `${listingCursorV1.cursor.slice(0, -1)}${listingCursorV1.cursor.endsWith("A") ? "B" : "A"}`;
		const beforeTamper = { ...calls };
		await expect(
			aliceTenant.listAccessible({
				type: "project",
				action: "update",
				limit: 1,
				cursor: tampered,
			}),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(calls).toEqual(beforeTamper);

		const beforeForeign = { ...calls };
		await expect(
			sharing.forTenant({ tenantId: "workspace_a", actor: owner }).listAccessible({
				type: "project",
				action: "update",
				limit: 1,
				cursor: listingCursorV1.cursor,
			}),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(calls).toEqual(beforeForeign);
		await expect(
			aliceTenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				cursor: listingCursorV1.cursor,
			}),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(calls).toEqual(beforeForeign);
	}, 60_000);

	test("P7 live old and new cursor interleaving", async () => {
		const key = generateListingCursorKey();
		const harness = await createHarness(key);
		harness.assignmentsFor.current = scenarios.S1;
		harness.clock.value = start;
		const wide = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						...harness.configuration,
						adapter: {
							...harness.memory,
							async listCandidates(input) {
								return harness.memory.listCandidates({
									tenantId: input.tenantId,
									principals: input.principals,
									includeAllTenantResources: input.includeAllTenantResources,
									resourceIds: input.resourceIds,
									limit: input.limit,
									...(input.cursor === undefined ? {} : { cursor: input.cursor }),
								});
							},
						},
					},
				},
			}),
			identity: staticPageIdentity({
				async resolvePrincipal(input) {
					const subject = [alice, owner].find(
						(candidate) =>
							candidate.type === input.subject.type && candidate.id === input.subject.id,
					);
					return Object.freeze({
						eligible: input.tenantId === tenantId && subject !== undefined,
						subject: (subject ?? input.subject) as Subject,
						tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
						assignments: Object.freeze(subject === alice ? harness.assignmentsFor.current : []),
						...(subject === alice ? { groups: Object.freeze([design]) } : {}),
					});
				},
				async matchesInvitationRecipient() {
					return false;
				},
			}),
			clock: harness.clock,
			listingCursorKey: key,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const expected = await allowedIds(harness.sharing, alice, "update");
		expect(await interleaved(wide, harness.sharing)).toEqual(expected);
		expect(await interleaved(harness.sharing, wide)).toEqual(expected);
	});
});

describe("role summaries of a candidate plan", () => {
	const planPolicy = definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read", "update", "manage"] },
		},
		roles: {
			owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			editor: {
				scope: "project",
				inherits: ["viewer"],
				rules: [{ effect: "allow", permission: "project:update" }],
			},
			drafter: {
				scope: "project",
				inherits: ["viewer"],
				rules: [{ effect: "allow", permission: "project:update", where: draft }],
			},
			titles: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:update", fields: ["title"] }],
			},
			lock: {
				scope: "project",
				rules: [{ effect: "deny", permission: "project:update", where: locked }],
			},
			title_lock: {
				scope: "project",
				rules: [{ effect: "deny", permission: "project:update", fields: ["title"] }],
			},
			locked_editor: { scope: "project", inherits: ["editor", "lock"], rules: [] },
			blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
			ws_reader: { scope: "workspace", rules: [{ effect: "allow", permission: "project:read" }] },
			ws_all: { scope: "workspace", rules: [{ effect: "allow", permission: "project:*" }] },
			ws_drafts: {
				scope: "workspace",
				inherits: ["ws_reader"],
				rules: [{ effect: "allow", permission: "project:update", where: draft }],
			},
			ws_titles: {
				scope: "workspace",
				rules: [{ effect: "allow", permission: "project:update", fields: ["title"] }],
			},
			ws_lock: {
				scope: "workspace",
				rules: [{ effect: "deny", permission: "project:update", where: locked }],
			},
			ws_locked_all: { scope: "workspace", inherits: ["ws_all", "ws_lock"], rules: [] },
		},
	});
	const permissions = ["project:read", "project:update", "project:manage"] as const;
	const labels = (roles: Readonly<Record<string, string>>, ownershipRole = "owner") =>
		({
			memberRoles: roles,
			ownershipRole,
			actions: {
				read: "project:read",
				update: "project:update",
				edit: "project:update",
				manage: "project:manage",
			},
			management: {
				members: "project:manage",
				invitations: "project:manage",
				ownership: "project:manage",
			},
			adapter: createMemorySharingAdapter(),
		}) as unknown as SharingResourceConfiguration;
	const allowing = labels({ viewer: "viewer", editor: "editor", drafter: "drafter" });

	/** The plan as the single-question role helpers define it, one traversal per question. */
	function planByQuestion(
		source: RolebookPolicy,
		configuration: SharingResourceConfiguration,
		principal: TenantPrincipal,
		permission: string,
	): ListingCandidatePlan {
		const { tenantScope } = principal;
		const holders = [principal.subject, ...(principal.groups ?? [])].map(
			(ref) => `${ref.type}:${ref.id}`,
		);
		const valid = principal.assignments.filter(
			({ role, scope }) =>
				Object.hasOwn(source.roles, role) && source.roles[role]?.scope === scope.resource.type,
		);
		const held = valid.filter(({ subject }) => holders.includes(`${subject.type}:${subject.id}`));
		const granting = held.filter(({ role }) => roleMayGrantResourceWide(source, role, permission));
		const wide = granting.filter(
			({ scope: { resource, appliesTo } }) =>
				resource.type !== "project" &&
				appliesTo === "descendants" &&
				(resource.type !== tenantScope.type || resource.id === tenantScope.id) &&
				resourceTypeIsWithinScope(source, "project", resource.type),
		);
		const ids = granting
			.filter(({ scope }) => scope.resource.type === "project" && scope.resource.id.length > 0)
			.map(({ scope }) => scope.resource.id);
		const grantingLabels = Object.entries(configuration.memberRoles)
			.filter(([, role]) => roleMayGrantResourceWide(source, role as string, permission))
			.map(([label]) => label);
		const mayDeny = (role: string) => roleMayDeny(source, role, permission);
		return {
			includeAllTenantResources: wide.length > 0,
			resourceIds: wide.length > 0 ? [] : [...new Set(ids)],
			memberRoles:
				wide.length > 0 || grantingLabels.length > MAX_CANDIDATE_HINT_SIZE
					? undefined
					: grantingLabels,
			dense:
				wide.some(
					({ role, scope }) =>
						scope.resource.type === tenantScope.type &&
						roleGrantsUnconditionally(source, role, permission),
				) &&
				valid.length === principal.assignments.length &&
				!held.some(({ role }) => mayDeny(role)) &&
				!mayDeny(configuration.ownershipRole) &&
				!Object.values(configuration.memberRoles).some((role) => mayDeny(role as string)),
		};
	}

	function unionByQuestion(
		source: RolebookPolicy,
		configuration: SharingResourceConfiguration,
		principal: TenantPrincipal,
	): ListingCandidatePlan {
		const plans = permissions.map((permission) =>
			planByQuestion(source, configuration, principal, permission),
		);
		const all = plans.some((plan) => plan.includeAllTenantResources);
		const roles = new Set(plans.flatMap((plan) => plan.memberRoles ?? []));
		return {
			includeAllTenantResources: all,
			resourceIds: all ? [] : [...new Set(plans.flatMap((plan) => plan.resourceIds))],
			memberRoles:
				all ||
				roles.size > MAX_CANDIDATE_HINT_SIZE ||
				plans.some((plan) => plan.memberRoles === undefined)
					? undefined
					: [...roles],
			dense: false,
		};
	}

	function expectParity(
		configuration: SharingResourceConfiguration,
		assignments: readonly RoleAssignment[],
		source: RolebookPolicy = planPolicy,
	): void {
		const principal = principalFor(assignments);
		for (const permission of permissions)
			expect(
				listingCandidatePlan(source, configuration, principal, "project", permission),
			).toStrictEqual(planByQuestion(source, configuration, principal, permission));
		expect(anyActionCandidatePlan(source, configuration, principal, "project")).toStrictEqual(
			unionByQuestion(source, configuration, principal),
		);
	}

	/** `planPolicy` with every read of a role's rules counted: one per role in each traversal. */
	function countedPolicy() {
		const reads: Record<string, number> = {};
		const roles = Object.fromEntries(
			Object.entries(planPolicy.roles).map(([name, role]) => [
				name,
				{
					...role,
					get rules() {
						reads[name] = (reads[name] ?? 0) + 1;
						return role.rules;
					},
				},
			]),
		);
		return { reads, counted: { ...planPolicy, roles } as RolebookPolicy };
	}
	const manyScopes = Array.from({ length: MAX_CANDIDATE_HINT_SIZE }, (_, index) =>
		assignment("drafter", "project", `p${index}`, "self"),
	);
	const sharedLabels = labels({
		drafter: "drafter",
		contractor: "drafter",
		guest: "drafter",
		editor: "editor",
	});

	test("256 scopes and several labels of one role traverse it once per permission", () => {
		const { reads, counted } = countedPolicy();
		const plan = listingCandidatePlan(
			counted,
			sharedLabels,
			principalFor(manyScopes),
			"project",
			"project:update",
		);
		expect(plan.resourceIds).toHaveLength(MAX_CANDIDATE_HINT_SIZE);
		expect(plan.memberRoles).toEqual(["drafter", "contractor", "guest", "editor"]);
		// `viewer` is inherited by both roles, so each of their two traversals reads it.
		expect(reads).toEqual({ drafter: 1, viewer: 2, editor: 1, owner: 1 });
	});

	test("the any-action plan traverses each role once per distinct permission", () => {
		const { reads, counted } = countedPolicy();
		anyActionCandidatePlan(counted, sharedLabels, principalFor(manyScopes), "project");
		expect(reads).toEqual({ drafter: 3, viewer: 6, editor: 3, owner: 3 });
	});

	test("plans equal the single-question answers for every pair of assignments", () => {
		const held: readonly RoleAssignment[] = [
			...["viewer", "editor", "drafter", "titles", "locked_editor", "blocked"].map((role) =>
				assignment(role, "project", `only-${role}`, "self"),
			),
			...["ws_reader", "ws_all", "ws_drafts", "ws_titles", "ws_lock", "ws_locked_all"].map((role) =>
				assignment(role, "workspace", tenantId, "descendants"),
			),
			assignment("ws_all", "workspace", tenantId, "self"),
			assignment("ws_all", "workspace", "workspace_b", "descendants"),
			// Faulty: unknown role, inherited property name, role of another scope type.
			assignment("gone", "project", "p1", "self"),
			assignment("toString", "project", "p2", "self"),
			assignment("viewer", "workspace", tenantId, "descendants"),
			assignment("viewer", "project", "", "self"),
			{ ...assignment("ws_all", "workspace", tenantId, "descendants"), subject: owner },
			{ ...assignment("blocked", "project", "p3", "self"), subject: design },
		];
		const configurations = [
			allowing,
			labels({ z: "titles", a: "drafter", m: "editor", gone: "missing", proto: "toString" }),
			labels({ viewer: "viewer", title_lock: "title_lock" }),
			labels({ viewer: "viewer" }, "locked_editor"),
			labels({}),
		];
		for (const configuration of configurations) {
			expectParity(configuration, []);
			for (const first of held)
				for (const second of held) expectParity(configuration, [first, second]);
		}
	});

	test("denies, field limits and faulty assignments keep a plan from being dense", () => {
		const all = assignment("ws_all", "workspace", tenantId, "descendants");
		const dense = (
			assignments: readonly RoleAssignment[],
			configuration = allowing,
			permission = "project:update",
		) =>
			listingCandidatePlan(
				planPolicy,
				configuration,
				principalFor(assignments),
				"project",
				permission,
			).dense;
		expect(dense([all])).toBe(true);
		// An inherited conditional deny, a field-only deny and a wildcard deny all count.
		expect(dense([assignment("ws_locked_all", "workspace", tenantId, "descendants")])).toBe(false);
		expect(dense([all], labels({ title_lock: "title_lock" }))).toBe(false);
		expect(dense([all], labels({ blocked: "blocked" }))).toBe(false);
		expect(dense([all], labels({}, "locked_editor"))).toBe(false);
		// The answers belong to one permission: the lock does not touch reads.
		expect(dense([all], labels({ title_lock: "title_lock" }), "project:read")).toBe(true);
		expect(dense([all, assignment("gone", "project", "p1", "self")])).toBe(false);
		expect(dense([assignment("ws_drafts", "workspace", tenantId, "descendants")])).toBe(false);
		expect(anyActionCandidatePlan(planPolicy, allowing, principalFor([all]), "project").dense).toBe(
			false,
		);
	});

	test("cycles end and more labels than a hint holds drop the role filter", () => {
		const cyclic = {
			...planPolicy,
			roles: {
				...planPolicy.roles,
				loop_a: { scope: "project", inherits: ["loop_b"], rules: [] },
				loop_b: {
					scope: "project",
					inherits: ["loop_a", "gone"],
					rules: [{ effect: "allow", permission: "project:update" }],
				},
			},
		} as RolebookPolicy;
		expectParity(
			labels({ a: "loop_a", b: "loop_b" }),
			[assignment("loop_a", "project", "p1", "self")],
			cyclic,
		);
		const many = (count: number) =>
			labels(Object.fromEntries(Array.from({ length: count }, (_, i) => [`label${i}`, "editor"])));
		for (const count of [MAX_CANDIDATE_HINT_SIZE, MAX_CANDIDATE_HINT_SIZE + 1]) {
			expectParity(many(count), manyScopes);
			const plan = listingCandidatePlan(
				planPolicy,
				many(count),
				principalFor([]),
				"project",
				"project:update",
			);
			expect(plan.memberRoles?.length).toBe(count > MAX_CANDIDATE_HINT_SIZE ? undefined : count);
		}
	});

	test("listAccess pages equal the per-resource answers for every scenario", async () => {
		const harness = await createHarness();
		const tenant = harness.sharing.forTenant({ tenantId, actor: alice });
		const extra = {
			foreign: [assignment("workspace_reader", "workspace", "workspace_b", "descendants")],
			mixed: [...scenarios.S3, ...scenarios.S5, ...scenarios.S6],
		};
		for (const [name, assignments] of Object.entries({ ...scenarios, ...extra })) {
			// An unknown role is malformed authority, so its pages are unavailable (see P1).
			if (name === "S7") continue;
			harness.assignmentsFor.current = assignments;
			const allowed = new Set([
				...(await allowedIds(harness.sharing, alice, "read")),
				...(await allowedIds(harness.sharing, alice, "update")),
			]);
			for (const limit of [3, 100]) {
				const listed: string[] = [];
				let cursor: string | undefined;
				do {
					const page = await tenant.listAccess({
						type: "project",
						limit,
						...(cursor === undefined ? {} : { cursor }),
					});
					listed.push(...page.resources.map((entry) => entry.resource.id));
					cursor = page.exhausted ? undefined : page.nextCursor;
				} while (cursor !== undefined);
				expect(listed, `${name} limit ${limit}`).toEqual([...allowed].sort());
			}
		}
	});
});

async function interleaved(
	firstSharing: Awaited<ReturnType<typeof createHarness>>["sharing"],
	restSharing: Awaited<ReturnType<typeof createHarness>>["sharing"],
): Promise<readonly string[]> {
	const first = await firstSharing.forTenant({ tenantId, actor: alice }).listAccessible({
		type: "project",
		action: "update",
		limit: 2,
	});
	const found = first.resources.map((entry) => entry.resource.id);
	let cursor = first.nextCursor;
	let exhausted = first.exhausted;
	for (let calls = 0; calls < 500 && !exhausted; calls += 1) {
		if (cursor === undefined) throw new Error("a non-exhausted page must continue");
		const page = await restSharing.forTenant({ tenantId, actor: alice }).listAccessible({
			type: "project",
			action: "update",
			limit: 2,
			cursor,
		});
		found.push(...page.resources.map((entry) => entry.resource.id));
		cursor = page.nextCursor;
		exhausted = page.exhausted;
	}
	if (!exhausted) throw new Error("listing did not exhaust");
	return found;
}

async function listUpdate(tenant: {
	listAccessible(input: {
		readonly type: "project";
		readonly action: "update";
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<{
		readonly resources: readonly { readonly resource: { readonly id: string } }[];
		readonly nextCursor?: string;
		readonly exhausted: boolean;
	}>;
}): Promise<readonly string[]> {
	const found: string[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 20; calls += 1) {
		const page = await tenant.listAccessible({
			type: "project",
			action: "update",
			limit: 100,
			...(cursor === undefined ? {} : { cursor }),
		});
		found.push(...page.resources.map((entry) => entry.resource.id));
		if (page.exhausted) return found;
		if (page.nextCursor === undefined) throw new Error("a non-exhausted page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listing did not exhaust");
}

async function denseHarness(ghost: boolean) {
	const clock = {
		value: start,
		now() {
			return this.value;
		},
	};
	const memory = createMemorySharingAdapter({ clock });
	const limits: number[] = [];
	const batchSizes: number[] = [];
	const adapter: SharingAdapter = withPageReads(
		{
			...memory,
		},
		{
			async listCandidates(input, read) {
				limits.push(input.limit);
				return read(input);
			},
			async readAccessBatch(input, read) {
				batchSizes.push(input.resourceIds.length);
				return read(input);
			},
		},
	);
	const configuration = projectConfiguration(adapter);
	const sharing = createSharing({
		definition: defineSharing({ policy, resources: { project: configuration } }),
		identity: staticPageIdentity({
			async resolvePrincipal(input) {
				const subject = [alice, owner].find(
					(candidate) => candidate.type === input.subject.type && candidate.id === input.subject.id,
				);
				return Object.freeze({
					eligible: input.tenantId === tenantId && subject !== undefined,
					subject: (subject ?? input.subject) as Subject,
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze(subject === alice ? scenarios.S2 : []),
					...(subject === alice ? { groups: Object.freeze([design]) } : {}),
				});
			},
			async matchesInvitationRecipient() {
				return false;
			},
		}),
		clock,
		listingCursorKey: generateListingCursorKey(),
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	});
	for (let index = 0; index < 250; index += 1) {
		const id = `d${String(index).padStart(3, "0")}`;
		memory.seed({
			tenantId,
			resourceId: id,
			resource: trustedResource(
				{ type: "project", id },
				[
					{ type: "folder", id: "folder_a" },
					{ type: "workspace", id: tenantId },
				],
				{},
			),
			owner,
			...(ghost && index < 10 ? { memberships: [{ subject: alice, role: "ghost" }] } : {}),
		});
	}
	return { sharing, configuration, batchSizes, limits };
}

async function pagesOf(
	sharing: Awaited<ReturnType<typeof denseHarness>>["sharing"],
	limit: number,
) {
	const pages = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 10; calls += 1) {
		const page = await sharing.forTenant({ tenantId, actor: alice }).listAccessible({
			type: "project",
			action: "read",
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		pages.push(page);
		if (page.exhausted) return pages;
		if (page.nextCursor === undefined) throw new Error("a non-exhausted page must continue");
		cursor = page.nextCursor;
	}
	throw new Error("listing did not exhaust");
}
