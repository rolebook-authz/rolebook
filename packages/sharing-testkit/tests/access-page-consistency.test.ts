import { describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createMemorySharingAdapter,
	generateListingCursorKey,
	type MemorySharingAdapter,
	type ConsistentPage,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createGate } from "../prototypes/access-page-consistency/contract.js";
import {
	accessPageIds,
	accessiblePageIds,
	actorPrincipal,
	COMMON_TWO,
	createStrictSharing,
	FIXED_IDS,
	harnessIdentity,
	isPublicInWorld,
	observePages,
	PROTOTYPE_ACTOR,
	PROTOTYPE_OWNER,
	PROTOTYPE_TENANT,
	type PageHooks,
	unfencedPages,
	WORLD_A_ALLOWED,
	WORLD_A_EXTRA,
	WORLD_B_ALLOWED,
	WORLD_B_EXTRA,
} from "../prototypes/access-page-consistency/harness.js";

/*
 * ROLEBOOK-33 strict listing pages on the actual memory adapter, through the public
 * `listAccess()`/`listAccessible()` API and the adapter's own `runConsistentPage` (an immutable
 * per-tenant copy taken in one synchronous turn with the actor's principal and policy state).
 * Every writer below commits through the ordinary adapter while a page is held open by a hook,
 * and every hook asserts it really ran. The unfenced sensitivity controls run the same schedules
 * without a snapshot and must reproduce the false-exhaustion defect.
 */

const KEY = generateListingCursorKey();
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

function seedProject(
	adapter: MemorySharingAdapter,
	id: string,
	isPublic: boolean,
	memberships: Parameters<MemorySharingAdapter["seed"]>[0]["memberships"] = [],
	owner: { readonly type: string; readonly id: string } = PROTOTYPE_OWNER,
	tenantId = PROTOTYPE_TENANT,
): void {
	adapter.seed({
		tenantId,
		resourceId: id,
		resource: trustedResource({ type: "project", id }, [{ type: "workspace", id: tenantId }], {
			public: isPublic,
		}),
		owner,
		memberships,
	});
}

/** Seed one coherent A/B world (fixed IDs plus the world's extra) into an empty adapter. */
function seedWorld(adapter: MemorySharingAdapter, extra: string): void {
	for (const id of FIXED_IDS) seedProject(adapter, id, isPublicInWorld(extra, id));
	seedProject(adapter, extra, true);
}

/** A manually advanced adapter clock. */
function manualClock(start = T0) {
	let current = start;
	return {
		now: () => new Date(current),
		set(value: number) {
			current = value;
		},
		advance(milliseconds: number) {
			current += milliseconds;
		},
		value: () => current,
	};
}

/**
 * An adapter clock for seal tests: once armed, every page's opening reading answers `opening` and
 * its seal reading `opening + span` (the memory adapter reads its clock exactly there).
 */
function sealingClock(opening: number, span: number) {
	let readings = 0;
	let armed = false;
	return {
		now: () => new Date(armed ? (readings++ % 2 === 0 ? opening : opening + span) : opening),
		arm() {
			armed = true;
			readings = 0;
		},
		set(_value: number) {},
		advance(_milliseconds: number) {},
		value: () => opening,
	};
}

/** Swap world B to world A through the ordinary adapter (a writer, never blocked by a page). */
async function swapBtoA(writer: MemorySharingAdapter): Promise<void> {
	seedProject(writer, WORLD_A_EXTRA, true);
	const deleted = await writer.resourceDeleted({
		tenantId: PROTOTYPE_TENANT,
		resourceId: WORLD_B_EXTRA,
		actor: PROTOTYPE_OWNER,
		idempotencyKey: "swap-b-to-a",
		occurredAt: new Date(T0),
	});
	expect(deleted).toBe("applied");
}

function world(options: { readonly clock?: ReturnType<typeof manualClock> } = {}) {
	const clock = options.clock ?? manualClock();
	const adapter = createMemorySharingAdapter({ clock });
	return { clock, adapter };
}

function tenantOver(adapter: SharingAdapter, identity: TenantIdentityAdapter = harnessIdentity()) {
	return createStrictSharing({ adapter, identity, listingCursorKey: KEY }).forTenant({
		tenantId: PROTOTYPE_TENANT,
		actor: PROTOTYPE_ACTOR,
	});
}

/** Pause the page after its first candidate batch; `reached` resolves once it is paused. */
function barrier(): {
	reached: ReturnType<typeof createGate>;
	proceed: ReturnType<typeof createGate>;
	hooks: PageHooks;
} {
	const reached = createGate();
	const proceed = createGate();
	return {
		reached,
		proceed,
		hooks: {
			afterCandidateBatch: async ({ batch }) => {
				if (batch !== 1) return;
				reached.release();
				await proceed.promise;
			},
		},
	};
}

describe("memory strict pages: one coherent snapshot (public API)", () => {
	test("stable worlds A and B each return their three allowed resources", async () => {
		for (const [extra, expected] of [
			[WORLD_A_EXTRA, WORLD_A_ALLOWED],
			[WORLD_B_EXTRA, WORLD_B_ALLOWED],
		] as const) {
			const { adapter } = world();
			seedWorld(adapter, extra);
			const tenant = tenantOver(adapter);
			const access = await tenant.listAccess({ type: "project", limit: 3 });
			expect(accessPageIds(access)).toEqual([...expected]);
			expect(access.exhausted).toBe(true);
			const accessible = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
			expect(accessiblePageIds(accessible)).toEqual([...expected]);
		}
	});

	test("a B-to-A writer swap committed while the page is open cannot tear it: the page is wholly B", async () => {
		for (const call of ["listAccess", "listAccessible"] as const) {
			const { adapter } = world();
			seedWorld(adapter, WORLD_B_EXTRA);
			const gate = barrier();
			const observed = observePages(adapter, gate.hooks);
			const tenant = tenantOver(observed);
			const pending =
				call === "listAccess"
					? tenant.listAccess({ type: "project", limit: 3 })
					: tenant.listAccessible({ type: "project", action: "read", limit: 3 });
			await gate.reached.promise;
			// The writer is not blocked by the open page: it commits now.
			await swapBtoA(adapter);
			gate.proceed.release();
			const page = await pending;
			expect(accessPageIds(page)).toEqual([...WORLD_B_ALLOWED]);
			expect(page.exhausted).toBe(true);
			expect(observed.observed.pages).toBe(1);
			// The next page is a new snapshot: wholly A.
			const next = await tenantOver(adapter).listAccess({ type: "project", limit: 3 });
			expect(accessPageIds(next)).toEqual([...WORLD_A_ALLOWED]);
		}
	});

	test("insertion into an empty candidate set while the page is open stays absent: empty and exhausted", async () => {
		const { adapter } = world();
		let inserted = false;
		const observed = observePages(adapter, {
			afterCandidateBatch: ({ batch, candidateIds, exhausted }) => {
				expect(batch).toBe(1);
				expect(candidateIds).toEqual([]);
				expect(exhausted).toBe(true);
				seedProject(adapter, "r500", true);
				inserted = true;
			},
		});
		const page = await tenantOver(observed).listAccess({ type: "project", limit: 3 });
		expect(inserted).toBe(true);
		expect(page).toEqual({ resources: [], exhausted: true });
		// Absence was a snapshot fact; the insertion is visible to the next page.
		expect(
			accessPageIds(await tenantOver(adapter).listAccess({ type: "project", limit: 3 })),
		).toEqual(["r500"]);
	});

	test("removal from a candidate set while the page is open does not shrink or exhaust it early", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const gate = barrier();
		const observed = observePages(adapter, gate.hooks);
		const pending = tenantOver(observed).listAccess({ type: "project", limit: 3 });
		await gate.reached.promise;
		for (const id of ["r119", "r200"])
			expect(
				await adapter.resourceDeleted({
					tenantId: PROTOTYPE_TENANT,
					resourceId: id,
					actor: PROTOTYPE_OWNER,
					idempotencyKey: `remove-${id}`,
					occurredAt: new Date(T0),
				}),
			).toBe("applied");
		gate.proceed.release();
		const page = await pending;
		expect(accessPageIds(page)).toEqual([...WORLD_A_ALLOWED]);
		expect(page.exhausted).toBe(true);
	});

	test("a delete and re-create while the page is open: hydration keeps the snapshot's incarnation", async () => {
		const { adapter } = world();
		seedProject(adapter, "r100", true);
		const before = await adapter.readAccess({
			tenantId: PROTOTYPE_TENANT,
			resourceId: "r100",
			requiredEligibleSubjects: [],
		});
		let recreated = false;
		const observed = observePages(adapter, {
			afterCandidateBatch: async () => {
				await adapter.resourceDeleted({
					tenantId: PROTOTYPE_TENANT,
					resourceId: "r100",
					actor: PROTOTYPE_OWNER,
					idempotencyKey: "recreate",
					occurredAt: new Date(T0),
				});
				// Re-created private, under a new incarnation: a mixed page would deny the old one.
				seedProject(adapter, "r100", false);
				recreated = true;
			},
		});
		const page = await tenantOver(observed).listAccess({ type: "project", limit: 3 });
		expect(recreated).toBe(true);
		expect(accessPageIds(page)).toEqual(["r100"]);
		expect(page.resources[0]?.sharingRevision).toBe(before?.sharingRevision);
		const after = await adapter.readAccess({
			tenantId: PROTOTYPE_TENANT,
			resourceId: "r100",
			requiredEligibleSubjects: [],
		});
		expect(after?.incarnationId).not.toBe(before?.incarnationId);
		expect(await tenantOver(adapter).listAccess({ type: "project", limit: 3 })).toEqual({
			resources: [],
			exhausted: true,
		});
	});

	test("a resource version change and membership grant while the page is open stay out of it", async () => {
		const { adapter } = world();
		seedProject(adapter, "r100", true);
		seedProject(adapter, "r101", false);
		const observed = observePages(adapter, {
			afterCandidateBatch: () => {
				adapter.advanceResourceVersion({
					tenantId: PROTOTYPE_TENANT,
					resourceId: "r100",
					resource: trustedResource(
						{ type: "project", id: "r100" },
						[{ type: "workspace", id: PROTOTYPE_TENANT }],
						{ public: false },
					),
				});
			},
		});
		const page = await tenantOver(observed).listAccess({ type: "project", limit: 3 });
		expect(accessPageIds(page)).toEqual(["r100"]);
		expect(observed.observed.examined).toEqual(["r100", "r101"]);
	});
});

describe("memory strict pages: logical time and the expiry seal", () => {
	test("a live grant that expires before the seal refuses the attempt; the retry decides without it", async () => {
		const clock = manualClock();
		const { adapter } = world({ clock });
		seedProject(adapter, "r100", false, [
			{ subject: PROTOTYPE_ACTOR, role: "viewer", expiresAt: new Date(T0 + 10) },
		]);
		let crossed = 0;
		const observed = observePages(adapter, {
			afterHydrateBatch: () => {
				if (crossed > 0) return;
				crossed += 1;
				clock.advance(20);
			},
		});
		const page = await tenantOver(observed).listAccess({ type: "project", limit: 3 });
		expect(crossed).toBe(1);
		expect(observed.observed.pages).toBe(2);
		expect(page).toEqual({ resources: [], exhausted: true });
	});

	test("an expiring deny is sealed exactly like a grant: no page while it crossed", async () => {
		const clock = sealingClock(T0, 20);
		const { adapter } = world({ clock });
		// Public (allowed through the tenant-wide reader) but blocked by a deny expiring at T0+10.
		seedProject(adapter, "r100", true, [
			{ subject: PROTOTYPE_ACTOR, role: "blocked", expiresAt: new Date(T0 + 10) },
		]);
		// Every page opens at T0 and seals at T0 + 20: the deny crosses on every attempt.
		clock.arm();
		const observed = observePages(adapter);
		const failure = await tenantOver(observed)
			.listAccess({ type: "project", limit: 3 })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AccessListingUnavailableError);
		expect(failure).toMatchObject({ reason: "expiry_crossed" });
		expect(observed.observed.pages).toBe(3);
	});

	test("an uncrossed expiry lists; one already expired at evaluatedAt stays out and is not sealed", async () => {
		const clock = manualClock();
		const { adapter } = world({ clock });
		seedProject(adapter, "r100", false, [
			{ subject: PROTOTYPE_ACTOR, role: "viewer", expiresAt: new Date(T0 + 60_000) },
		]);
		seedProject(adapter, "r101", false, [
			{ subject: PROTOTYPE_ACTOR, role: "viewer", expiresAt: new Date(T0 - 1) },
		]);
		// A deny that expired before the page opened: dead, excluded, and no dependency.
		seedProject(adapter, "r102", true, [
			{ subject: PROTOTYPE_ACTOR, role: "blocked", expiresAt: new Date(T0) },
		]);
		const observed = observePages(adapter, { afterHydrateBatch: () => clock.advance(1_000) });
		const page = await tenantOver(observed).listAccess({ type: "project", limit: 10 });
		expect(accessPageIds(page)).toEqual(["r100", "r102"]);
		expect(observed.observed.pages).toBe(1);
	});

	test("every binding decides at evaluatedAt, the adapter clock's reading, never the sharing clock", async () => {
		const clock = manualClock();
		const { adapter } = world({ clock });
		seedProject(adapter, "r100", false, [
			{ subject: PROTOTYPE_ACTOR, role: "viewer", expiresAt: new Date(T0 + 1) },
		]);
		let sharingReads = 0;
		const sharing = createStrictSharing({
			adapter,
			identity: harnessIdentity(),
			listingCursorKey: KEY,
			// The module's clock is a day later: if a binding read it, the grant would be expired.
			clock: {
				now: () => {
					sharingReads += 1;
					return new Date(T0 + 86_400_000);
				},
			},
		});
		const page = await sharing
			.forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR })
			.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(page)).toEqual(["r100"]);
		expect(sharingReads).toBe(0);
	});
});

describe("memory strict pages: identity evidence", () => {
	function identityWith(
		capture: TenantIdentityAdapter["capturePagePrincipal"],
	): TenantIdentityAdapter {
		return {
			async resolvePrincipal(input) {
				return actorPrincipal(input.tenantId);
			},
			...(capture ? { capturePagePrincipal: capture } : {}),
			async matchesInvitationRecipient() {
				return false;
			},
		};
	}

	test("an identity with no strict evidence is identity_evidence_missing at once, one attempt, no storage read", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const observed = observePages(adapter);
		const failure = await tenantOver(observed, identityWith(undefined))
			.listAccess({ type: "project", limit: 3 })
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ reason: "identity_evidence_missing" });
		expect(observed.observed.pages).toBe(0);
	});

	test("malformed principals are identity_evidence_missing; a valid ineligible one is an empty page", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const base = actorPrincipal(PROTOTYPE_TENANT);
		const malformed: unknown[] = [
			null,
			{ ...base, eligible: "yes" },
			{ ...base, subject: { type: "user", id: "mallory" } },
			{ ...base, tenantScope: { type: "workspace", id: "tenant_b" } },
			{ ...base, tenantScope: undefined },
			{ ...base, assignments: undefined },
			{ ...base, assignments: [{ subject: PROTOTYPE_ACTOR, role: "" }] },
			{ ...base, groups: [PROTOTYPE_ACTOR] },
			{ ...base, groups: "team" },
			{ ...base, authorizationFacts: {} },
			{ ...base, attributes: [] },
			{ ...base, group: "no" },
			// Ineligible does not bypass structure.
			{ ...base, eligible: false, assignments: undefined },
		];
		for (const principal of malformed) {
			const identity = identityWith(() => ({
				principal: principal as TenantPrincipal,
				expiryDependencies: [],
			}));
			await expect(
				tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 }),
			).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		}
		for (const principal of [
			{ ...base, eligible: false },
			// An eligible group named as the actor is a valid principal the listing treats as ineligible.
			{ ...base, group: true },
		]) {
			const identity = identityWith(() => ({
				principal: principal as TenantPrincipal,
				expiryDependencies: [],
			}));
			expect(await tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 })).toEqual(
				{ resources: [], exhausted: true },
			);
		}
	});

	test("malformed expiry dependencies are refused; µs precision is PostgreSQL-only", async () => {
		const { adapter } = world();
		const principal = actorPrincipal(PROTOTYPE_TENANT);
		for (const dependencies of [
			"2026-01-01T00:00:01.000Z",
			[42],
			["not a date"],
			["2026-01-01T00:00:01Z"],
			["2026-02-30T00:00:00.000Z"],
			["0000-01-01T00:00:00.000Z"],
			["2026-01-01T00:00:01.000123Z"],
			Array.from({ length: 1_025 }, () => "2027-01-01T00:00:00.000Z"),
		]) {
			const identity = identityWith(() => ({
				principal,
				expiryDependencies: dependencies as readonly string[],
			}));
			await expect(
				tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 }),
			).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		}
	});

	test("an identity dependency that crosses before the seal is expiry_crossed; a dead one is excluded", async () => {
		const clock = sealingClock(T0, 20);
		const { adapter } = world({ clock });
		seedWorld(adapter, WORLD_A_EXTRA);
		const principal = actorPrincipal(PROTOTYPE_TENANT);
		clock.arm();
		const observed = observePages(adapter);
		const live = identityWith(() => ({
			principal,
			expiryDependencies: ["2026-01-01T00:00:00.010Z"],
		}));
		await expect(
			tenantOver(observed, live).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "expiry_crossed" });
		// Judged at evaluatedAt by the capture itself: an instant already past is dead, not sealed.
		const dead = identityWith(() => ({
			principal,
			expiryDependencies: ["2025-12-31T23:59:59.999Z"],
		}));
		expect(
			accessPageIds(await tenantOver(observed, dead).listAccess({ type: "project", limit: 3 })),
		).toEqual([...WORLD_A_ALLOWED]);
	});

	test("an asynchronous capture or eligibility fence cannot join the snapshot's turn", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const asyncCapture = identityWith((() =>
			Promise.resolve({
				principal: actorPrincipal(PROTOTYPE_TENANT),
				expiryDependencies: [],
			})) as never);
		await expect(
			tenantOver(adapter, asyncCapture).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		// Strict pages read the fence's evidence; an asynchronous answer cannot join the turn.
		const fenced = createMemorySharingAdapter({
			clock: manualClock(),
			fenceEligibleSubjects: async () => true,
			readEligibleSubjects: (async () => ({ eligible: true, expiryDependencies: [] })) as never,
		});
		seedWorld(fenced, WORLD_A_EXTRA);
		await expect(
			tenantOver(fenced).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		// Synchronous evidence refusing the actor is a valid ineligibility: an empty page.
		const refusing = createMemorySharingAdapter({
			clock: manualClock(),
			fenceEligibleSubjects: () => false,
			readEligibleSubjects: () => ({ eligible: false, expiryDependencies: [] }),
		});
		seedWorld(refusing, WORLD_A_EXTRA);
		expect(await tenantOver(refusing).listAccess({ type: "project", limit: 3 })).toEqual({
			resources: [],
			exhausted: true,
		});
	});

	test("the captured identity is copied in the snapshot's turn: a later mutation of it is not used", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const principal = {
			...actorPrincipal(PROTOTYPE_TENANT),
			assignments: [...actorPrincipal(PROTOTYPE_TENANT).assignments],
		};
		let mutated = false;
		const identity = identityWith(() => {
			// Queued before the runner can inspect the answer: it empties the caller-owned object.
			queueMicrotask(() => {
				principal.assignments.length = 0;
				mutated = true;
			});
			return { principal, expiryDependencies: [] };
		});
		const page = await tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 });
		expect(mutated).toBe(true);
		expect(accessPageIds(page)).toEqual([...WORLD_A_ALLOWED]);
	});

	test("a proxy or getter in the evidence envelope runs no code: unrepresentable on every attempt", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		let traps = 0;
		const envelopes: unknown[] = [
			new Proxy(
				{ principal: actorPrincipal(PROTOTYPE_TENANT), expiryDependencies: [] },
				{
					get(target, key) {
						traps += 1;
						return Reflect.get(target, key);
					},
					getOwnPropertyDescriptor(target, key) {
						traps += 1;
						return Reflect.getOwnPropertyDescriptor(target, key);
					},
				},
			),
			Object.defineProperty({ principal: actorPrincipal(PROTOTYPE_TENANT) }, "expiryDependencies", {
				enumerable: true,
				get() {
					traps += 1;
					return [];
				},
			}),
			{
				principal: { ...actorPrincipal(PROTOTYPE_TENANT), attributes: { at: new Map() } },
				expiryDependencies: [],
			},
		];
		for (const envelope of envelopes) {
			let captures = 0;
			const identity = identityWith(() => {
				captures += 1;
				return envelope as never;
			});
			await expect(
				tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 }),
			).rejects.toMatchObject({ reason: "unrepresentable_identity" });
			expect(captures).toBe(3);
		}
		expect(traps).toBe(0);
	});

	test("bracketed external evidence: read before the snapshot and after it; a revision change is changed", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_B_EXTRA);
		const order: string[] = [];
		let revision = 1;
		const identity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				return actorPrincipal(input.tenantId);
			},
			async resolvePagePrincipal(input) {
				order.push(`identity:${revision}`);
				return {
					principal: actorPrincipal(input.tenantId),
					expiryDependencies: [],
					epoch: "provider-epoch",
					revision: String(revision),
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const observed = observePages(adapter, {
			onPage: () => {
				order.push("snapshot");
			},
		});
		const page = await tenantOver(observed, identity).listAccess({ type: "project", limit: 3 });
		expect(accessPageIds(page)).toEqual([...WORLD_B_ALLOWED]);
		expect(order).toEqual(["identity:1", "snapshot", "identity:1"]);
		// A change-and-restore inside one page is seen through the revision, though the principal
		// answers the same value on both reads.
		order.length = 0;
		const aba = observePages(adapter, {
			afterCandidateBatch: () => {
				revision += 1;
			},
		});
		await expect(
			tenantOver(aba, identity).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "changed" });
		expect(aba.observed.pages).toBe(3);
	});

	test("bracketed evidence compares the original value exactly: null- and Object-prototype records differ", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		let reads = 0;
		const identity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				return actorPrincipal(input.tenantId);
			},
			async resolvePagePrincipal(input) {
				reads += 1;
				const attributes = reads % 2 === 1 ? Object.create(null) : {};
				attributes.team = "design";
				return {
					principal: { ...actorPrincipal(input.tenantId), attributes },
					expiryDependencies: [],
					epoch: "provider-epoch",
					revision: "1",
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		await expect(
			tenantOver(adapter, identity).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "changed" });
		// Malformed bracket evidence (no epoch) is refused before any snapshot opens.
		const observed = observePages(adapter);
		await expect(
			tenantOver(observed, {
				...identity,
				async resolvePagePrincipal(input) {
					return {
						principal: actorPrincipal(input.tenantId),
						expiryDependencies: [],
						revision: "1",
					} as never;
				},
			}).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		expect(observed.observed.pages).toBe(0);
	});
});

describe("memory strict pages: the harness identity outside listings", () => {
	test("it recognizes no invitation recipient: acceptance is refused and nothing is listed", async () => {
		const { adapter } = world();
		seedProject(adapter, "invited", false);
		const base = harnessIdentity();
		// The harness identity, with the owner resolvable so the owner can invite the actor.
		const identity: TenantIdentityAdapter = {
			...base,
			async resolvePrincipal(input) {
				if (input.subject.id !== PROTOTYPE_OWNER.id) return base.resolvePrincipal(input);
				return Object.freeze({
					eligible: true,
					subject: PROTOTYPE_OWNER,
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze([]),
				});
			},
		};
		const sharing = createStrictSharing({ adapter, identity, listingCursorKey: KEY });
		const as = (actor: { readonly type: string; readonly id: string }) =>
			sharing.forTenant({ tenantId: PROTOTYPE_TENANT, actor });
		const issued = await as(PROTOTYPE_OWNER).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "invited" },
			recipient: { type: "subject", subject: PROTOTYPE_ACTOR },
			role: "viewer",
			// The sharing module's own clock is wall time here.
			expiresAt: new Date(Date.now() + 86_400_000),
			idempotencyKey: "invite-actor",
		});
		if (!issued.ok || !issued.invitation)
			throw new Error(`issueInvitation failed: ${JSON.stringify(issued)}`);
		const accepted = await as(PROTOTYPE_ACTOR).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "invited" },
			token: issued.invitation.token,
			idempotencyKey: "accept-actor",
		});
		expect(accepted).toEqual({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		// No membership was written: the actor's strict pages still omit the resource.
		const tenant = as(PROTOTYPE_ACTOR);
		expect(accessPageIds(await tenant.listAccess({ type: "project", limit: 100 }))).not.toContain(
			"invited",
		);
		expect(
			accessiblePageIds(
				await tenant.listAccessible({ type: "project", action: "read", limit: 100 }),
			),
		).not.toContain("invited");
	});
});

describe("memory strict pages: corrupt examined data and session bounds", () => {
	test("a corrupt membership expiry or uncopyable resource is refused only when examined", async () => {
		const { adapter } = world();
		seedProject(adapter, "r100", false, [
			{ subject: PROTOTYPE_ACTOR, role: "viewer", expiresAt: new Date(Number.NaN) },
		]);
		await expect(
			tenantOver(adapter).listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		const other = world().adapter;
		seedProject(other, "r100", true);
		other.seed({
			tenantId: PROTOTYPE_TENANT,
			resourceId: "r900",
			resource: {
				ref: { type: "project", id: "r900" },
				ancestors: [{ type: "workspace", id: PROTOTYPE_TENANT }],
				attributes: { public: true, at: new Map() },
			} as never,
			owner: PROTOTYPE_OWNER,
		});
		await expect(tenantOver(other).listAccess({ type: "project", limit: 3 })).rejects.toMatchObject(
			{
				reason: "snapshot_unavailable",
			},
		);
		// In another tenant the corrupt resource is never examined, so it costs no page.
		seedProject(other, "r100", true, [], PROTOTYPE_OWNER, "tenant_b");
		const page = await createStrictSharing({
			adapter: other,
			identity: {
				...harnessIdentity(),
				capturePagePrincipal: (input) => ({
					principal: {
						...actorPrincipal(PROTOTYPE_TENANT),
						tenantScope: { type: "workspace", id: input.tenantId },
					},
					expiryDependencies: [],
				}),
			},
			listingCursorKey: KEY,
		})
			.forTenant({ tenantId: "tenant_b", actor: PROTOTYPE_ACTOR })
			.listAccess({ type: "project", limit: 3 });
		expect(page.resources).toEqual([]);
	});

	test("a stalled callback expires the session at its deadline; retained methods are refused", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const stall = createGate();
		let stalls = 0;
		const observed = observePages(adapter, {
			afterCandidateBatch: async () => {
				stalls += 1;
				await stall.promise;
			},
		});
		const started = performance.now();
		const failure = await tenantOver(observed)
			.listAccess({ type: "project", limit: 3 })
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ reason: "session_expired" });
		// Each attempt is a new session with its own 2,000 ms lifetime, within the three attempts.
		expect(stalls).toBe(3);
		expect(performance.now() - started).toBeGreaterThanOrEqual(5_900);
		const retained = observed.observed.last;
		stall.release();
		await expect(
			retained?.listCandidates({
				tenantId: PROTOTYPE_TENANT,
				principals: [PROTOTYPE_ACTOR],
				includeAllTenantResources: true,
				resourceIds: [],
				limit: 1,
			}) as Promise<unknown>,
		).rejects.toBeInstanceOf(AccessListingUnavailableError);
	}, 15_000);

	test("page reads are sequential, tenant-bound and projected; a settled page is refused", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const results: Record<string, unknown> = {};
		let kept: ConsistentPage | undefined;
		const probing: SharingAdapter = {
			...adapter,
			runConsistentPage: (input, operation) =>
				adapter.runConsistentPage?.(input, async (page) => {
					kept = page;
					const request = {
						tenantId: PROTOTYPE_TENANT,
						principals: [PROTOTYPE_ACTOR],
						includeAllTenantResources: true,
						resourceIds: [],
						limit: 1,
					};
					const first = page.listCandidates(request);
					results.concurrent = await page.listCandidates(request).catch((error: unknown) => error);
					await first;
					results.foreign = await page
						.listCandidates({ ...request, tenantId: "tenant_b" })
						.catch((error: unknown) => error);
					results.unprojected = await page
						.readAccessBatch({
							tenantId: PROTOTYPE_TENANT,
							resourceIds: ["r100"],
							requiredEligibleSubjects: [PROTOTYPE_ACTOR],
						})
						.catch((error: unknown) => error);
					return operation(page);
				}) as never,
		};
		await tenantOver(probing).listAccess({ type: "project", limit: 3 });
		expect(results.concurrent).toBeInstanceOf(TypeError);
		expect(results.foreign).toMatchObject({ reason: "snapshot_unavailable" });
		expect(results.unprojected).toMatchObject({ reason: "snapshot_unavailable" });
		await expect(
			kept?.readAccessBatch({
				tenantId: PROTOTYPE_TENANT,
				resourceIds: ["r100"],
				requiredEligibleSubjects: [PROTOTYPE_ACTOR],
				requestingPrincipals: [PROTOTYPE_ACTOR],
			}) as Promise<unknown>,
		).rejects.toMatchObject({ reason: "snapshot_unavailable" });
	});

	test("concurrent pages are bounded per adapter; a slot frees once its page settles", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_A_EXTRA);
		const hold = createGate();
		let entered = 0;
		const observed = observePages(adapter, {
			onPage: async () => {
				entered += 1;
				await hold.promise;
			},
		});
		const tenant = tenantOver(observed);
		const held = Array.from({ length: 32 }, () =>
			tenant.listAccess({ type: "project", limit: 3 }).catch((error: unknown) => error),
		);
		while (entered < 32) await new Promise((resolve) => setTimeout(resolve, 1));
		await expect(tenant.listAccess({ type: "project", limit: 3 })).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		hold.release();
		for (const page of await Promise.all(held))
			expect(accessPageIds(page as never)).toEqual([...WORLD_A_ALLOWED]);
		expect(accessPageIds(await tenant.listAccess({ type: "project", limit: 3 }))).toEqual([
			...WORLD_A_ALLOWED,
		]);
	});
});

describe("sensitivity controls: the same schedules without a snapshot (test-only stub)", () => {
	test("the actual memory adapter read without a snapshot tears A/B into the common two, falsely exhausted", async () => {
		const { adapter } = world();
		seedWorld(adapter, WORLD_B_EXTRA);
		const gate = barrier();
		const torn = unfencedPages(adapter, gate.hooks);
		const pending = tenantOver(torn).listAccess({ type: "project", limit: 3 });
		await gate.reached.promise;
		await swapBtoA(adapter);
		gate.proceed.release();
		const page = await pending;
		// The defect: a page that existed in neither world, claiming exhaustion.
		expect(accessPageIds(page)).toEqual([...COMMON_TWO]);
		expect(page.exhausted).toBe(true);
	});

	test("scripted alternating candidate worlds without a snapshot are falsely exhausted (model-level)", async () => {
		// A scripted adapter answering world B to the first candidate batch and world A to every
		// later one, with hydration consistent with each answer: model-level only, never database
		// evidence. Without a snapshot no reread could tell, because each world is coherent.
		const a = world().adapter;
		seedWorld(a, WORLD_A_EXTRA);
		const b = world().adapter;
		seedWorld(b, WORLD_B_EXTRA);
		let batches = 0;
		const scripted: SharingAdapter = {
			...a,
			listCandidates: (input) => (batches++ === 0 ? b : a).listCandidates(input),
			readAccessBatch: (input) => (batches <= 1 ? b : a).readAccessBatch(input),
		};
		const page = await tenantOver(unfencedPages(scripted)).listAccess({
			type: "project",
			limit: 3,
		});
		expect(accessPageIds(page)).toEqual([...COMMON_TWO]);
		expect(page.exhausted).toBe(true);
	});
});
