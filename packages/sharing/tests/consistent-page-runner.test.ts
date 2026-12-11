import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	CONSISTENT_PAGE_LIMITS,
	createConsistentPageRunner,
	type PageBackend,
	type SnapshotIdentity,
} from "../src/consistent-page.js";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type PagePolicyState,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { synchronizedProjectionSources } from "../src/internal/projection-sources.js";
import { inProcessIdentity } from "./page-hooks.js";
import { createPolicyLab, viewer } from "./policy-harness.js";

/*
 * ROLEBOOK-33: the production page runner and listing against corrupt evidence that only a
 * backend's own identity paths (a local projection, microsecond instants) or a malformed policy
 * snapshot can produce, the evaluator-fault split, and the reason a call answers across attempts.
 */

const actor = Object.freeze({ type: "user", id: "alice" });
const principal = (eligible = true): TenantPrincipal =>
	Object.freeze({
		eligible,
		subject: actor,
		tenantScope: Object.freeze({ type: "tenant", id: "t" }),
		assignments: Object.freeze([]),
	});

/** A backend that answers `identity` from its snapshot and otherwise reads nothing. */
function backendWith(identity: SnapshotIdentity, microsecondInstants = false): PageBackend {
	return {
		microsecondInstants,
		prepare: () => ({ identityInSnapshot: true }),
		open: () => ({
			async begin() {
				return { evaluatedAt: "2026-11-12T12:00:00.000Z", identity };
			},
			listCandidates: async () => ({ candidates: [], exhausted: true }),
			hydrate: async () => [],
			seal: async () => "sealed" as const,
			commit: async () => undefined,
			abort: () => undefined,
			settled: Promise.resolve(),
		}),
	};
}

async function outcome(backend: PageBackend) {
	const run = createConsistentPageRunner(backend);
	return run(
		{ tenantId: "t", subject: actor, identity: inProcessIdentity(() => principal()) },
		async (page) => (page.principal.eligible ? "eligible" : "ineligible"),
	).catch((error: unknown) => ({ reason: (error as AccessListingUnavailableError).reason }));
}

const revision = Object.freeze({ domain: "identityProjection", scope: "s", revision: "1" });

describe("page runner: a local projection must carry complete evidence", () => {
	test("a complete projection is accepted; an absent row is a valid ineligible principal", async () => {
		const resolution = {
			principal: principal(),
			authority: "complete-local-projection",
			revisions: [revision],
			expiryDependencies: [],
		};
		expect(await outcome(backendWith({ kind: "projection", resolution }))).toBe("eligible");
		expect(
			await outcome(
				backendWith({
					kind: "projection",
					resolution: { ...resolution, principal: principal(false), revisions: [] },
				}),
			),
		).toBe("ineligible");
	});

	test("a wrong authority, malformed revisions, or an eligible row without its revision are refused", async () => {
		const base = {
			principal: principal(),
			authority: "complete-local-projection",
			revisions: [revision],
			expiryDependencies: [],
		};
		for (const resolution of [
			{ ...base, authority: "remote" },
			{ ...base, revisions: null },
			{ ...base, revisions: [null] },
			{ ...base, revisions: [{ ...revision, domain: "elsewhere" }] },
			{ ...base, revisions: [{ ...revision, scope: 1 }] },
			{ ...base, revisions: [{ ...revision, revision: 1 }] },
			{ ...base, revisions: [{ domain: "groupMembership", scope: "s", revision: "1" }] },
		])
			expect(await outcome(backendWith({ kind: "projection", resolution }))).toEqual({
				reason: "identity_evidence_missing",
			});
	});
});

describe("page runner: microsecond instants are PostgreSQL-only and must be real dates", () => {
	const capture = (expiryDependencies: readonly string[]): SnapshotIdentity => ({
		kind: "capture",
		snapshot: { principal: principal(), expiryDependencies },
	});

	test("a valid microsecond instant is accepted where the backend compares in microseconds", async () => {
		expect(await outcome(backendWith(capture(["2999-01-01T00:00:00.000001Z"]), true))).toBe(
			"eligible",
		);
	});

	test("an impossible microsecond date is refused; microseconds on a millisecond backend too", async () => {
		expect(await outcome(backendWith(capture(["2026-02-30T00:00:00.000001Z"]), true))).toEqual({
			reason: "identity_evidence_missing",
		});
		expect(await outcome(backendWith(capture(["2999-01-01T00:00:00.000001Z"]), false))).toEqual({
			reason: "identity_evidence_missing",
		});
	});
});

describe("strict listing: evaluator faults on examined data and the reason across attempts", () => {
	const nested = definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read"] },
		},
		roles: {
			owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		},
	});

	function tenantOver(adapter: SharingAdapter, identity = inProcessIdentity(() => principal())) {
		return createSharing({
			definition: defineSharing({
				policy: nested,
				resources: {
					project: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read" },
						management: {
							members: "project:read",
							invitations: "project:read",
							ownership: "project:read",
						},
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: "t", actor });
	}

	test("a stored resource whose ancestry the policy rejects is snapshot_unavailable, not omitted", async () => {
		const memory = createMemorySharingAdapter();
		// project requires a workspace parent; this stored resource has none: RESOURCE_MISMATCH.
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		const tenant = tenantOver(memory);
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "snapshot_unavailable" });
	});

	test("mixed attempts never claim every attempt was unrepresentable: the last becomes changed", async () => {
		const memory = createMemorySharingAdapter();
		let captures = 0;
		const identity = {
			...inProcessIdentity(() => principal()),
			capturePagePrincipal() {
				captures += 1;
				// Attempt 1 writes during capture (changed); attempts 2 and 3 are unrepresentable.
				if (captures === 1) {
					memory.seed({
						tenantId: "t",
						resourceId: "late",
						resource: trustedResource({ type: "project", id: "late" }, [
							{ type: "workspace", id: "t" },
						]),
						owner: actor,
					});
					return { principal: principal(), expiryDependencies: [] };
				}
				return {
					principal: { ...principal(), subject: { ...actor, attributes: { run: () => true } } },
					expiryDependencies: [],
				};
			},
		};
		const failure = await tenantOver(memory, identity as never)
			.listAccess({ type: "project", limit: 10 })
			.catch((error: unknown) => error);
		expect(captures).toBe(3);
		expect(failure).toBeInstanceOf(AccessListingUnavailableError);
		expect(failure).toMatchObject({ reason: "changed" });
	});

	test("an asynchronous capture cannot join the snapshot's turn", async () => {
		const memory = createMemorySharingAdapter();
		const identity = {
			...inProcessIdentity(() => principal()),
			capturePagePrincipal: async () => ({ principal: principal(), expiryDependencies: [] }),
		};
		await expect(
			tenantOver(memory, identity as never).listAccess({ type: "project", limit: 10 }),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
	});

	test("a rejected asynchronous capture or evidence answer is refused and its rejection handled", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const capture = {
				...inProcessIdentity(() => principal()),
				capturePagePrincipal: () => Promise.reject(new Error("capture down")),
			};
			await expect(
				tenantOver(createMemorySharingAdapter(), capture as never).listAccess({
					type: "project",
					limit: 10,
				}),
			).rejects.toMatchObject({ reason: "identity_evidence_missing" });
			const evidence = createMemorySharingAdapter({
				fenceEligibleSubjects: () => true,
				readEligibleSubjects: (() => Promise.reject(new Error("fence down"))) as never,
			});
			await expect(
				tenantOver(evidence).listAccessible({ type: "project", action: "read", limit: 10 }),
			).rejects.toMatchObject({ reason: "identity_evidence_missing" });
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("an invitation the identity does not match grants nothing, and the actor still lists nothing", async () => {
		const memory = createMemorySharingAdapter();
		const host = Object.freeze({ type: "user", id: "host" });
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }, [{ type: "workspace", id: "t" }]),
			owner: host,
		});
		// The in-process identity's default matchesInvitationRecipient refuses every recipient.
		const identity = inProcessIdentity((input) => ({ ...principal(), subject: input.subject }));
		// One token key for both instances, so the token verifies and only the recipient can refuse.
		const tokens = createHmacInvitationTokens(generateInvitationTokenKey());
		const sharing = (actorRef: { readonly type: string; readonly id: string }) =>
			createSharing({
				definition: defineSharing({
					policy: nested,
					resources: {
						project: {
							adapter: memory,
							ownershipRole: "owner",
							memberRoles: { viewer: "viewer" },
							actions: { read: "project:read" },
							management: {
								members: "project:read",
								invitations: "project:read",
								ownership: "project:read",
							},
						},
					},
				}),
				identity,
				invitationTokens: tokens,
			}).forTenant({ tenantId: "t", actor: actorRef });
		const issued = await sharing(host).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "p" },
			recipient: { type: "subject", subject: actor },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000),
			idempotencyKey: "invite-alice",
		});
		expect(issued.ok).toBe(true);
		if (!issued.ok || !issued.invitation) throw new Error("expected an invitation");
		const accepted = await sharing(actor).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "p" },
			token: issued.invitation.token,
			idempotencyKey: "accept-alice",
		});
		expect(accepted).toEqual({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		expect(await sharing(actor).listAccess({ type: "project", limit: 10 })).toEqual({
			resources: [],
			exhausted: true,
		});
	});
});

describe("strict listing: a policy snapshot the bridge refuses is policy_evidence_missing", () => {
	test("a malformed in-snapshot policy state is refused on both APIs", async () => {
		let replace: PagePolicyState | undefined;
		const lab = await createPolicyLab({
			originalPolicyStore: true,
			wrapAdapter: (adapter) => {
				const run = adapter.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
				return {
					...adapter,
					runConsistentPage: (input, operation) =>
						run.call(adapter, input, (page) =>
							operation({ ...page, ...(replace ? { policyState: replace } : {}) }),
						) as never,
				};
			},
		});
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		expect((await tenant.listAccess({ type: "project", limit: 10 })).resources).toHaveLength(1);
		replace = {
			pointer: { generation: "not-a-counter", digest: "sha256:x" },
			version: undefined,
			tenantRoles: { revision: "0", roles: [] },
		} as unknown as PagePolicyState;
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
		expect(CONSISTENT_PAGE_LIMITS.deadlineMs).toBe(2_000);
	});
});

describe("page runner and memory: bracketed expiry and backend settlement", () => {
	test("qualifying bracketed team hints cannot change the requesting actor", async () => {
		const source = inProcessIdentity(() => principal());
		const base = backendWith({ kind: "capture", snapshot: {} });
		const run = createConsistentPageRunner({
			...base,
			prepare: () => ({ identityInSnapshot: false }),
			open: (input, deadline) => ({
				...base.open(input, deadline),
				qualifyBracketedPrincipal: async (resolved) => ({
					...resolved,
					subject: { ...actor, id: "another" },
				}),
			}),
		});
		const identity = {
			...source,
			resolvePagePrincipal: async () => ({
				principal: principal(),
				epoch: "directory",
				revision: "1",
				expiryDependencies: [],
			}),
		};
		await expect(
			run({ tenantId: "t", subject: actor, identity }, async () => "unsafe"),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
	});

	test("a synchronized identity revoked at commit withholds the buffered result", async () => {
		const evidence = {
			...principal(),
			authorizationFacts: [
				{ type: "identity", tenantId: "t", subject: actor, values: { fingerprint: "a" } },
			],
		};
		const base = backendWith({
			kind: "capture",
			snapshot: { principal: evidence, expiryDependencies: [] },
		});
		let committed = false;
		const run = createConsistentPageRunner({
			...base,
			open: (input, deadline) => ({
				...base.open(input, deadline),
				async commit() {
					committed = true;
				},
			}),
		});
		const identity = inProcessIdentity(() => (committed ? principal(false) : evidence));
		synchronizedProjectionSources.add(identity);
		await expect(
			run({ tenantId: "t", subject: actor, identity }, async () => "private"),
		).rejects.toMatchObject({ reason: "changed" });
		expect(committed).toBe(true);
	});

	test("a bracketed identity expiry before the seal is expiry_crossed; a later one lists", async () => {
		let now = Date.parse("2026-11-12T12:00:00.000Z");
		const memory = createMemorySharingAdapter({ clock: { now: () => new Date(now) } });
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		let expiry = new Date(now + 60_000).toISOString();
		const bracket = {
			async resolvePrincipal() {
				return principal();
			},
			async resolvePagePrincipal() {
				return { principal: principal(), expiryDependencies: [expiry], epoch: "e", revision: "1" };
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		const page = (advanceMs: number) =>
			run({ tenantId: "t", subject: actor, identity: bracket }, async () => {
				now += advanceMs;
				return "page";
			}).catch((error: unknown) => ({ reason: (error as AccessListingUnavailableError).reason }));
		expect(await page(10)).toBe("page");
		expiry = new Date(now + 50).toISOString();
		// The clock passes the bracketed expiry before the seal.
		expect(await page(100)).toEqual({ reason: "expiry_crossed" });
	});

	test("a backend whose settlement rejects still frees its slot", async () => {
		let settled = 0;
		const backend: PageBackend = {
			...backendWith({
				kind: "capture",
				snapshot: { principal: principal(), expiryDependencies: [] },
			}),
			open: (input, deadline) => {
				const session = backendWith({
					kind: "capture",
					snapshot: { principal: principal(), expiryDependencies: [] },
				}).open(input, deadline);
				const rejected = Promise.reject(new Error("connection discarded"));
				rejected.catch(() => undefined);
				settled += 1;
				return { ...session, settled: rejected };
			},
		};
		const run = createConsistentPageRunner(backend);
		const input = { tenantId: "t", subject: actor, identity: inProcessIdentity(() => principal()) };
		for (let index = 0; index < CONSISTENT_PAGE_LIMITS.maxConcurrentPages + 4; index += 1)
			expect(await run(input, async () => "page")).toBe("page");
		expect(settled).toBe(CONSISTENT_PAGE_LIMITS.maxConcurrentPages + 4);
	});
});
