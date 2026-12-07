import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	CONSISTENT_PAGE_LIMITS,
	createConsistentPageRunner,
	type PageBackend,
} from "../src/consistent-page.js";
import {
	AccessListingUnavailableError,
	type ConsistentPage,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type PagePolicyState,
	PolicyUnavailableError,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { inProcessIdentity } from "./page-hooks.js";
import { contractPolicy, createPolicyLab, owner as labOwner, viewer } from "./policy-harness.js";

/*
 * ROLEBOOK-33 strict listing pages: evaluator faults versus canonical denials, the versioned
 * policy floors a strict page must meet, and the monotonic page deadline.
 */

const actor = Object.freeze({ type: "user", id: "alice" });
const other = Object.freeze({ type: "user", id: "bob" });

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
		owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
	},
});

function faultWorld(
	principal: () => TenantPrincipal,
	options: {
		readonly seeded?: boolean;
		readonly memory?: ReturnType<typeof createMemorySharingAdapter>;
		readonly onCapture?: () => void;
	} = {},
) {
	const memory = options.memory ?? createMemorySharingAdapter();
	for (const [id, owner, memberships] of options.seeded === false
		? []
		: ([
				["p_owned", actor, []],
				["p_unmapped", other, [{ subject: actor, role: "retired_role" }]],
				["p_blocked", other, [{ subject: actor, role: "blocked" }]],
				["p_viewer", other, [{ subject: actor, role: "viewer" }]],
			] as const))
		memory.seed({
			tenantId: "t",
			resourceId: id,
			resource: trustedResource({ type: "project", id }),
			owner,
			memberships,
		});
	return createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					adapter: memory,
					ownershipRole: "owner",
					// `retired_role` is stored on p_unmapped but not mapped: the canonical denial.
					memberRoles: { viewer: "viewer", blocked: "blocked" },
					actions: { read: "project:read", manage: "project:manage" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
				},
			},
		}),
		identity: inProcessIdentity(
			principal,
			options.onCapture ? { onCapture: options.onCapture } : {},
		),
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	}).forTenant({ tenantId: "t", actor });
}

const plain = (): TenantPrincipal =>
	Object.freeze({
		eligible: true,
		subject: actor,
		tenantScope: Object.freeze({ type: "tenant", id: "t" }),
		assignments: Object.freeze([]),
	});

describe("strict pages: evaluator faults are unavailable, canonical denials are omitted", () => {
	test("an unmapped stored membership and an explicit deny are ordinary denials", async () => {
		const tenant = faultWorld(plain);
		const access = await tenant.listAccess({ type: "project", limit: 10 });
		expect(access.resources.map((entry) => entry.resource.id)).toEqual(["p_owned", "p_viewer"]);
		expect(access.exhausted).toBe(true);
		const accessible = await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
		expect(accessible.resources.map((entry) => entry.resource.id)).toEqual(["p_owned", "p_viewer"]);
		for (const id of ["p_unmapped", "p_blocked"])
			expect(await tenant.permissions({ resource: { type: "project", id } })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
	});

	test("an assignment naming an unknown role, or a subject attribute Core refuses, is unavailable on both APIs", async () => {
		const variants: Array<() => TenantPrincipal> = [
			() =>
				Object.freeze({
					...plain(),
					assignments: Object.freeze([
						Object.freeze({
							subject: actor,
							role: "ghost",
							scope: Object.freeze({
								resource: Object.freeze({ type: "project", id: "p_owned" }),
								appliesTo: "self" as const,
							}),
						}),
					]),
				}),
			() => Object.freeze({ ...plain(), subject: { ...actor, attributes: { when: new Date(0) } } }),
		];
		for (const principal of variants) {
			const tenant = faultWorld(principal);
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 10 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			]) {
				const failure = await call().catch((error: unknown) => error);
				expect(failure).toBeInstanceOf(AccessListingUnavailableError);
				expect(failure).toMatchObject({ reason: "identity_evidence_missing" });
			}
			// permissions() keeps its uniform denial: its semantics are unchanged.
			expect(await tenant.permissions({ resource: { type: "project", id: "p_owned" } })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});
});

/** The lab's adapter with each strict page's policy state replaced by `replace()`'s answer. */
function replayingPolicy(replace: () => PagePolicyState | undefined, seen: PagePolicyState[]) {
	return (adapter: SharingAdapter): SharingAdapter => {
		const run = adapter.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		return {
			...adapter,
			runConsistentPage: (input, operation) =>
				run.call(adapter, input, (page) => {
					if (page.policyState) seen.push(page.policyState);
					const policyState = replace() ?? page.policyState;
					return operation(
						Object.freeze({
							evaluatedAt: page.evaluatedAt,
							principal: page.principal,
							...(policyState ? { policyState } : {}),
							listCandidates: page.listCandidates,
							readAccessBatch: page.readAccessBatch,
						} satisfies ConsistentPage),
					);
				}) as never,
		};
	};
}

describe("strict pages: versioned policy floors", () => {
	test("a per-tenant sticky failure still refuses after the store is repaired, on both APIs", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		const read = lab.inner.readTenantRolesRevision;
		lab.inner.readTenantRolesRevision = async () => "-1";
		await expect(
			tenant.permissions({ resource: { type: "project", id: "p1" } }),
		).rejects.toMatchObject({ code: "POLICY_UNAVAILABLE", reason: "TENANT_ROLES_INVALID" });
		lab.inner.readTenantRolesRevision = read;
		for (const call of [
			() => tenant.permissions({ resource: { type: "project", id: "p1" } }),
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		]) {
			const failure = await call().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(PolicyUnavailableError);
			expect(failure).toMatchObject({ reason: "TENANT_ROLES_INVALID" });
		}
		// Another tenant is unaffected.
		expect(
			(await lab.tenant(viewer, "tenant_c").listAccess({ type: "project", limit: 10 })).exhausted,
		).toBe(true);
	});

	test("forward then backward: a snapshot below a generation already observed is refused", async () => {
		const seen: PagePolicyState[] = [];
		let replay: PagePolicyState | undefined;
		const lab = await createPolicyLab({
			originalPolicyStore: true,
			wrapAdapter: replayingPolicy(() => replay, seen),
		});
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		expect((await tenant.listAccess({ type: "project", limit: 10 })).resources).toHaveLength(1);
		const older = seen.at(-1) as PagePolicyState;
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: labOwner,
		});
		if (!saved.ok) throw new Error(saved.code);
		// Publish through ANOTHER instance: the listing instance's own active generation (its cached
		// floor) stays at the older generation, so only the floor a strict page observed can refuse
		// the replay below.
		const elsewhere = await lab.open();
		const published = await elsewhere.policies.publish({
			digest: saved.digest,
			expectedGeneration: elsewhere.current().generation,
			actor: labOwner,
		});
		if (!published.ok) throw new Error(published.code);
		expect(lab.sharing.current().generation).toBe(older.pointer.generation);
		// Forward: a page at the new generation succeeds and raises the observed floor.
		const forward = await tenant.listAccess({ type: "project", limit: 10 });
		expect(seen.at(-1)?.pointer.generation).not.toBe(older.pointer.generation);
		expect(forward.resources[0]?.policyVersion).toStartWith(`${seen.at(-1)?.pointer.generation}:`);
		// The instance itself still has not refreshed: the floor below is the observed one.
		expect(lab.sharing.current().generation).toBe(older.pointer.generation);
		// Backward: the store answering the older generation again (a restore) is refused.
		replay = older;
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
	});

	test("the same generation under another digest is refused", async () => {
		const seen: PagePolicyState[] = [];
		let replay: PagePolicyState | undefined;
		const lab = await createPolicyLab({
			originalPolicyStore: true,
			wrapAdapter: replayingPolicy(() => replay, seen),
		});
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		await tenant.listAccess({ type: "project", limit: 10 });
		const current = seen.at(-1) as PagePolicyState;
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: labOwner,
		});
		if (!saved.ok) throw new Error(saved.code);
		const version = await lab.inner.readVersion({ digest: saved.digest });
		replay = Object.freeze({
			pointer: Object.freeze({ generation: current.pointer.generation, digest: saved.digest }),
			version,
			tenantRoles: current.tenantRoles,
		});
		await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
			reason: "policy_evidence_missing",
		});
	});

	test("a tenant role revision below one already observed is refused", async () => {
		const seen: PagePolicyState[] = [];
		let replay: PagePolicyState | undefined;
		const lab = await createPolicyLab({
			originalPolicyStore: true,
			wrapAdapter: replayingPolicy(() => replay, seen),
		});
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		await tenant.listAccess({ type: "project", limit: 10 });
		const before = seen.at(-1) as PagePolicyState;
		lab.inner.setCounters({ tenantRevisions: { tenant_a: "3" } });
		// Forward: the page decided at revision 3 raises the tenant floor.
		await tenant.listAccess({ type: "project", limit: 10 });
		expect(seen.at(-1)?.tenantRoles.revision).toBe("3");
		replay = before;
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		).rejects.toMatchObject({ reason: "policy_evidence_missing" });
	});
});

describe("strict pages: the deadline is monotonic", () => {
	test("a synchronous callback that outruns the timer is session_expired, and its slot is freed", async () => {
		const subject = actor;
		const principal = plain();
		const identity = inProcessIdentity(() => principal);
		const adapter = createMemorySharingAdapter({
			clock: { now: () => new Date("2026-11-12T12:00:00.000Z") },
		});
		const run = adapter.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		const started = performance.now();
		const failure = await run({ tenantId: "t", subject, identity }, async () => {
			while (performance.now() - started < 2_100) {
				// Busy: no timer can be dispatched while this runs.
			}
			return "accepted";
		}).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AccessListingUnavailableError);
		expect(failure).toMatchObject({ reason: "session_expired" });
		// The memory session settled, so its slot is free: a later page is accepted.
		expect(await run({ tenantId: "t", subject, identity }, async () => "accepted")).toBe(
			"accepted",
		);
	}, 10_000);
});

const ghostAssignment = Object.freeze({
	subject: actor,
	role: "ghost",
	scope: Object.freeze({
		resource: Object.freeze({ type: "project", id: "p_owned" }),
		appliesTo: "self" as const,
	}),
});

async function bothListings(tenant: ReturnType<typeof faultWorld>) {
	const settle = (promise: Promise<unknown>) =>
		promise.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
	return [
		await settle(tenant.listAccess({ type: "project", limit: 10 })),
		await settle(tenant.listAccessible({ type: "project", action: "read", limit: 10 })),
	];
}

describe("strict pages: a corrupt identity is unavailable even when no resource is examined", () => {
	const corrupt: Record<string, () => TenantPrincipal> = {
		"an unknown assignment role": () =>
			Object.freeze({ ...plain(), assignments: Object.freeze([ghostAssignment]) }),
		"an assignment scoped to another type than its role": () =>
			Object.freeze({
				...plain(),
				assignments: Object.freeze([
					Object.freeze({
						...ghostAssignment,
						role: "viewer",
						scope: Object.freeze({
							resource: Object.freeze({ type: "tenant", id: "t" }),
							appliesTo: "self" as const,
						}),
					}),
				]),
			}),
		"a subject attribute Core refuses": () =>
			Object.freeze({ ...plain(), subject: { ...actor, attributes: { when: new Date(0) } } }),
		"a sparse group array": () => {
			// A hole at index 0: the corruption under test.
			const groups: unknown[] = [];
			groups[1] = { type: "team", id: "red" };
			return { ...plain(), groups } as unknown as TenantPrincipal;
		},
		"a sparse authorization fact array": () => {
			const authorizationFacts = new Array(2) as unknown as TenantPrincipal["authorizationFacts"];
			return { ...plain(), authorizationFacts } as TenantPrincipal;
		},
	};
	for (const [name, principal] of Object.entries(corrupt)) {
		for (const seeded of [false, true]) {
			test(`${name} (${seeded ? "owned candidates" : "empty store"}): identity_evidence_missing on both APIs`, async () => {
				const tenant = faultWorld(principal, { seeded });
				for (const outcome of await bothListings(tenant)) {
					expect("error" in outcome).toBe(true);
					const error = (outcome as { error: unknown }).error;
					expect(error).toBeInstanceOf(AccessListingUnavailableError);
					expect(error).toMatchObject({ reason: "identity_evidence_missing" });
				}
			});
		}
	}

	test("a valid ineligible principal is an ordinary empty page", async () => {
		for (const seeded of [false, true])
			for (const principal of [() => Object.freeze({ ...plain(), eligible: false })]) {
				const outcomes = await bothListings(faultWorld(principal, { seeded }));
				for (const outcome of outcomes)
					expect(outcome).toEqual({ value: { resources: [], exhausted: true } });
			}
	});

	test("a valid eligible principal on an empty store is an ordinary empty page", async () => {
		for (const outcome of await bothListings(faultWorld(plain, { seeded: false })))
			expect(outcome).toEqual({ value: { resources: [], exhausted: true } });
	});
});

describe("strict pages: application callbacks that reenter the adapter or policy store", () => {
	function owned(memory: ReturnType<typeof createMemorySharingAdapter>, id = "p") {
		memory.seed({
			tenantId: "t",
			resourceId: id,
			resource: trustedResource({ type: "project", id }),
			owner: actor,
		});
	}

	test("a capture that deletes the resource then makes the actor eligible never lists it", async () => {
		for (const method of ["listAccess", "listAccessible"] as const) {
			const memory = createMemorySharingAdapter();
			owned(memory);
			let eligible = false;
			let captures = 0;
			const tenant = faultWorld(() => Object.freeze({ ...plain(), eligible }), {
				seeded: false,
				memory,
				onCapture() {
					captures += 1;
					// Its body deletes before returning the promise: a synchronous reentrant write.
					void memory.resourceDeleted({
						tenantId: "t",
						resourceId: "p",
						actor,
						idempotencyKey: crypto.randomUUID(),
						occurredAt: new Date(),
					});
					eligible = true;
				},
			});
			const page =
				method === "listAccess"
					? await tenant.listAccess({ type: "project", limit: 10 })
					: await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
			// No coherent state allowed it: before, the actor was ineligible; after, it is gone.
			expect(page).toEqual({ resources: [], exhausted: true });
			// The first attempt's witness moved; the retry saw a quiet capture.
			expect(captures).toBe(2);
			expect(await tenant.permissions({ resource: { type: "project", id: "p" } })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});

	test("a capture that grants inside the callback is retried and reads the grant coherently", async () => {
		const memory = createMemorySharingAdapter();
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: other,
		});
		let granted = false;
		const tenant = faultWorld(plain, {
			seeded: false,
			memory,
			onCapture() {
				if (granted) return;
				granted = true;
				// A re-seed of another resource is a synchronous write the copy did not include.
				owned(memory, "q");
			},
		});
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["q"]);
	});

	test("a capture that writes on every attempt is changed after the bounded retries", async () => {
		const memory = createMemorySharingAdapter();
		owned(memory);
		let writes = 0;
		const tenant = faultWorld(plain, {
			seeded: false,
			memory,
			onCapture() {
				writes += 1;
				owned(memory, `w${writes}`);
			},
		});
		for (const outcome of await bothListings(tenant))
			expect((outcome as { error: unknown }).error).toMatchObject({ reason: "changed" });
		expect(writes).toBe(6);
	});

	test("a delete and recreate inside the callback (ABA) is detected", async () => {
		const memory = createMemorySharingAdapter();
		owned(memory);
		let attempts = 0;
		const tenant = faultWorld(plain, {
			seeded: false,
			memory,
			onCapture() {
				attempts += 1;
				void memory.resourceDeleted({
					tenantId: "t",
					resourceId: "p",
					actor,
					idempotencyKey: crypto.randomUUID(),
					occurredAt: new Date(),
				});
				owned(memory);
			},
		});
		await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
			reason: "changed",
		});
		expect(attempts).toBe(3);
	});

	test("an eligibility fence or clock callback that writes is detected too", async () => {
		for (const kind of ["fence", "clock"] as const) {
			let reenter = true;
			let memory!: ReturnType<typeof createMemorySharingAdapter>;
			const write = () => {
				if (!reenter) return;
				reenter = false;
				owned(memory, "late");
			};
			memory = createMemorySharingAdapter(
				kind === "fence"
					? {
							fenceEligibleSubjects: () => true,
							// The strict page's eligibility callback is inside the write witness too.
							readEligibleSubjects: () => {
								write();
								return { eligible: true, expiryDependencies: [] };
							},
						}
					: {
							clock: {
								now: () => {
									write();
									return new Date();
								},
							},
						},
			);
			owned(memory);
			const tenant = faultWorld(plain, { seeded: false, memory });
			// The first attempt tore; the retry lists both resources at one point.
			const page = await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
			expect(page.resources.map((entry) => entry.resource.id)).toEqual(["late", "p"]);
		}
	});

	test("a capture that changes the original policy store is retried; one that always does is changed", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		let revision = 0;
		let always = false;
		lab.hooks.onCapturePrincipal = () => {
			if (revision > 0 && !always) return;
			revision += 1;
			lab.inner.setCounters({ tenantRevisions: { tenant_a: String(revision + 10) } });
		};
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(page.resources).toHaveLength(1);
		expect(revision).toBe(1);
		always = true;
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		).rejects.toMatchObject({ reason: "changed" });
	});
});

describe("strict pages: stored resources are detached from their caller", () => {
	const conditional = definePolicy({
		resources: { project: { actions: ["read", "manage"] } },
		roles: {
			viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			owner: {
				scope: "project",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: { fact: "resource.open", operator: "equals", value: true },
					},
				],
			},
		},
	});

	function world(onCapture: () => void, eligible: () => boolean) {
		const memory = createMemorySharingAdapter();
		const tenant = createSharing({
			definition: defineSharing({
				policy: conditional,
				resources: {
					project: {
						adapter: memory,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			identity: inProcessIdentity(() => Object.freeze({ ...plain(), eligible: eligible() }), {
				onCapture,
			}),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: "t", actor });
		return { memory, tenant };
	}

	test("a capture mutating the caller's seeded resource object changes nothing the page reads", async () => {
		for (const method of ["listAccess", "listAccessible"] as const) {
			const raw = { ref: { type: "project", id: "p" }, ancestors: [], attributes: { open: true } };
			let eligible = false;
			const { memory, tenant } = world(
				() => {
					raw.attributes.open = false;
					raw.ref.id = "elsewhere";
					eligible = true;
				},
				() => eligible,
			);
			memory.seed({
				tenantId: "t",
				resourceId: "p",
				resource: raw as unknown as ReturnType<typeof trustedResource>,
				owner: actor,
			});
			const page =
				method === "listAccess"
					? await tenant.listAccess({ type: "project", limit: 10 })
					: await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
			// The stored resource is still open: the page and a later permissions() agree.
			expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p"]);
			const after = await tenant.permissions({ resource: { type: "project", id: "p" } });
			expect(after).toMatchObject({ ok: true, permissions: { allowed: { read: true } } });
		}
	});

	test("advanceResourceVersion detaches the replacement too", async () => {
		const raw = { ref: { type: "project", id: "p" }, ancestors: [], attributes: { open: false } };
		const { memory, tenant } = world(
			() => {
				raw.attributes.open = true;
			},
			() => true,
		);
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		memory.advanceResourceVersion({
			tenantId: "t",
			resourceId: "p",
			resource: raw as unknown as ReturnType<typeof trustedResource>,
		});
		expect(await tenant.listAccess({ type: "project", limit: 10 })).toEqual({
			resources: [],
			exhausted: true,
		});
	});

	test("a resource that cannot be copied stays corrupt for every page examining it", async () => {
		const { memory, tenant } = world(
			() => undefined,
			() => true,
		);
		const resource = {
			ref: { type: "project", id: "p" },
			ancestors: [],
			attributes: { open: true, run: () => true },
		};
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: resource as unknown as ReturnType<typeof trustedResource>,
			owner: actor,
		});
		await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		// Made copyable later by its holder: still not a detached resource, still corrupt.
		delete (resource.attributes as { run?: unknown }).run;
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		).rejects.toMatchObject({ reason: "snapshot_unavailable" });
	});
});

describe("strict pages: a corrupt INELIGIBLE identity is unavailable too", () => {
	const variants: Record<string, () => TenantPrincipal> = {
		"unknown role": () =>
			Object.freeze({ ...plain(), eligible: false, assignments: Object.freeze([ghostAssignment]) }),
		"Date subject attribute": () =>
			Object.freeze({
				...plain(),
				eligible: false,
				subject: { ...actor, attributes: { when: new Date(0) } },
			}),
	};
	for (const [name, principal] of Object.entries(variants))
		for (const seeded of [false, true])
			test(`${name}, ${seeded ? "owned candidates" : "empty store"}`, async () => {
				for (const outcome of await bothListings(faultWorld(principal, { seeded })))
					expect((outcome as { error: unknown }).error).toMatchObject({
						reason: "identity_evidence_missing",
					});
			});

	test("TOO_MANY_ASSIGNMENTS keeps its place before Core validation; an oversized ineligible principal is empty", async () => {
		const many = Object.freeze(
			Array.from({ length: 257 }, (_, index) =>
				Object.freeze({
					subject: actor,
					role: "viewer",
					scope: Object.freeze({
						resource: Object.freeze({ type: "project", id: `p${index}` }),
						appliesTo: "self" as const,
					}),
				}),
			),
		);
		for (const outcome of await bothListings(
			faultWorld(() => Object.freeze({ ...plain(), assignments: many })),
		))
			expect((outcome as { error: unknown }).error).toMatchObject({
				code: "TOO_MANY_ASSIGNMENTS",
			});
		for (const outcome of await bothListings(
			faultWorld(() => Object.freeze({ ...plain(), eligible: false, assignments: many })),
		))
			expect(outcome).toEqual({ value: { resources: [], exhausted: true } });
	});

	test("an oversized ineligible collection never hides a corrupt subject or assignment", async () => {
		const valid = (index: number) =>
			Object.freeze({
				subject: actor,
				role: "viewer",
				scope: Object.freeze({
					resource: Object.freeze({ type: "project", id: `p${index}` }),
					appliesTo: "self" as const,
				}),
			});
		const sparse = Array.from({ length: 300 }, (_, index) => valid(index));
		delete (sparse as unknown[])[280];
		const corrupt: Array<() => TenantPrincipal> = [
			() =>
				Object.freeze({
					...plain(),
					eligible: false,
					subject: { ...actor, attributes: { when: new Date(0) } },
					assignments: Array.from({ length: 257 }, (_, index) => valid(index)),
				}),
			() =>
				Object.freeze({
					...plain(),
					eligible: false,
					assignments: Array.from({ length: 300 }, (_, index) =>
						index === 290 ? ghostAssignment : valid(index),
					),
				}),
			() =>
				Object.freeze({
					...plain(),
					eligible: false,
					assignments: Array.from({ length: 300 }, (_, index) =>
						index === 270
							? { ...valid(index), scope: { resource: { type: "project" } } }
							: valid(index),
					),
				}) as unknown as TenantPrincipal,
			() => Object.freeze({ ...plain(), eligible: false, assignments: sparse }),
		];
		for (const principal of corrupt)
			for (const outcome of await bothListings(faultWorld(principal)))
				expect((outcome as { error: unknown }).error).toMatchObject({
					reason: "identity_evidence_missing",
				});
	});
});

describe("strict pages: identity provider failures are typed", () => {
	const secret = "provider down for alice@example.com";

	function bracketWorld(fail: (call: number) => boolean) {
		let calls = 0;
		const memory = createMemorySharingAdapter();
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		const tenant = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: memory,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			identity: {
				async resolvePrincipal() {
					return plain();
				},
				async resolvePagePrincipal() {
					calls += 1;
					if (fail(calls)) throw new Error(secret);
					return { principal: plain(), expiryDependencies: [], epoch: "e1", revision: "r1" };
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: "t", actor });
		return { tenant, calls: () => calls };
	}

	for (const [name, fail] of [
		["opening", (call: number) => call === 1],
		["closing", (call: number) => call === 2],
	] as const)
		test(`a bracket ${name} read that throws is identity_evidence_missing, without the provider's message`, async () => {
			for (const method of ["listAccess", "listAccessible"] as const) {
				const { tenant, calls } = bracketWorld(fail);
				const error = await (
					method === "listAccess"
						? tenant.listAccess({ type: "project", limit: 10 })
						: tenant.listAccessible({ type: "project", action: "read", limit: 10 })
				).catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(AccessListingUnavailableError);
				expect(error).toMatchObject({ reason: "identity_evidence_missing" });
				expect(String((error as Error).message)).not.toContain("alice");
				expect((error as Error).cause).toBeUndefined();
				// Terminal: no retry after the failing read.
				expect(calls()).toBe(name === "opening" ? 1 : 2);
			}
		});

	test("a synchronous capture or eligibility fence that throws is identity_evidence_missing", async () => {
		const throwing = faultWorld(plain, {
			onCapture() {
				throw new Error(secret);
			},
		});
		for (const outcome of await bothListings(throwing)) {
			expect((outcome as { error: unknown }).error).toMatchObject({
				reason: "identity_evidence_missing",
			});
			expect(String((outcome as { error: Error }).error.message)).not.toContain("alice");
		}
		const fenced = faultWorld(plain, {
			memory: createMemorySharingAdapter({
				fenceEligibleSubjects: () => true,
				readEligibleSubjects: () => {
					throw new Error(secret);
				},
			}),
		});
		for (const outcome of await bothListings(fenced))
			expect((outcome as { error: unknown }).error).toMatchObject({
				reason: "identity_evidence_missing",
			});
	});
});

describe("strict pages: every one of the 32 slots is released once its session settles", () => {
	test("32 expired pages keep their slots until settled, then 32 fresh pages are all admitted", async () => {
		let settle!: () => void;
		let settledPromise = new Promise<void>((resolve) => {
			settle = resolve;
		});
		let aborted = 0;
		const backend: PageBackend = {
			microsecondInstants: false,
			prepare: () => ({ identityInSnapshot: true }),
			open: ({ tenantId }) => {
				const settled = settledPromise;
				return {
					async begin() {
						return {
							evaluatedAt: new Date().toISOString(),
							identity: {
								kind: "capture" as const,
								snapshot: {
									principal: { ...plain(), tenantScope: { type: "tenant", id: tenantId } },
									expiryDependencies: [],
								},
							},
						};
					},
					listCandidates: async () => ({ candidates: [], exhausted: true }),
					hydrate: async () => [],
					seal: async () => "sealed" as const,
					commit: async () => undefined,
					abort: () => {
						aborted += 1;
					},
					settled,
				};
			},
		};
		const run = createConsistentPageRunner(backend);
		const input = { tenantId: "t", subject: actor, identity: inProcessIdentity(plain) };
		const hung = Array.from({ length: CONSISTENT_PAGE_LIMITS.maxConcurrentPages }, () =>
			run(input, () => new Promise<never>(() => undefined)).catch((error: unknown) => error),
		);
		// Every slot is charged: one more page is refused at once.
		await expect(run(input, async () => "extra")).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		expect(await run({ ...input, tenantId: "other" }, async () => "ok")).toBe("ok");
		const outcomes = await Promise.all(hung);
		for (const outcome of outcomes) expect(outcome).toMatchObject({ reason: "session_expired" });
		expect(aborted).toBeGreaterThanOrEqual(CONSISTENT_PAGE_LIMITS.maxConcurrentPages);
		// Expired, but their sessions have not settled: the slots are still charged.
		await expect(run(input, async () => "extra")).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		settledPromise = Promise.resolve();
		settle();
		await new Promise((resolve) => setTimeout(resolve, 0));
		// All 32 came back: 32 concurrent fresh pages are admitted and succeed.
		const fresh = await Promise.all(
			Array.from({ length: CONSISTENT_PAGE_LIMITS.maxConcurrentPages }, () =>
				run(input, async () => "ok"),
			),
		);
		expect(fresh).toEqual(Array(CONSISTENT_PAGE_LIMITS.maxConcurrentPages).fill("ok"));
	}, 10_000);

	test("a stalling routing probe expires under the attempt deadline and holds its slot until settled", async () => {
		const probeSignals: AbortSignal[] = [];
		let stall = true;
		let failImmediately = false;
		const resolvers: (() => void)[] = [];
		const backend: PageBackend = {
			microsecondInstants: false,
			prepare: () => ({ identityInSnapshot: false }),
			routeBeforeBracket: async (_input, deadline) => {
				probeSignals.push(deadline.signal);
				if (failImmediately) throw new Error("probe boom");
				if (stall) {
					await new Promise<void>((resolve) => {
						resolvers.push(resolve);
					});
				}
			},
			open: () => ({
				async begin() {
					return {
						evaluatedAt: new Date().toISOString(),
					};
				},
				listCandidates: async () => ({ candidates: [], exhausted: true }),
				hydrate: async () => [],
				seal: async () => "sealed" as const,
				commit: async () => undefined,
				abort: () => undefined,
				settled: Promise.resolve(),
			}),
			classify: () => "snapshot_unavailable",
		};
		const run = createConsistentPageRunner(backend);
		const identity = {
			resolvePrincipal: async () => ({
				...plain(),
				tenantScope: { type: "tenant", id: "t-route" },
			}),
			matchesInvitationRecipient: async () => false,
			resolvePagePrincipal: async () => ({
				principal: { ...plain(), tenantScope: { type: "tenant", id: "t-route" } },
				epoch: "e1",
				revision: "1",
				expiryDependencies: [],
			}),
		};
		const input = { tenantId: "t-route", subject: actor, identity };
		// Throwing probe releases its slot immediately.
		failImmediately = true;
		await expect(run(input, async () => "ok")).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		failImmediately = false;
		// Fill all 32 slots with stalling routing probes: all 32 must expire under the deadline.
		const hung = Array.from({ length: CONSISTENT_PAGE_LIMITS.maxConcurrentPages }, () =>
			run(input, async () => "ok").catch((error: unknown) => error),
		);
		const outcomes = await Promise.all(hung);
		for (const outcome of outcomes) expect(outcome).toMatchObject({ reason: "session_expired" });
		expect(
			probeSignals.slice(-CONSISTENT_PAGE_LIMITS.maxConcurrentPages).every((s) => s.aborted),
		).toBe(true);
		// Still unsettled: the 32 slots remain charged.
		await expect(run(input, async () => "extra")).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		stall = false;
		for (const resolve of resolvers) resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await run(input, async () => "ok")).toBe("ok");
	}, 10_000);

	test("a routing probe whose result rejects early still holds its slot until settled resolves", async () => {
		const cleanupResolvers: (() => void)[] = [];
		let holdCleanup = true;
		const backend: PageBackend = {
			microsecondInstants: false,
			prepare: () => ({ identityInSnapshot: false }),
			routeBeforeBracket: () => {
				if (!holdCleanup) return Promise.resolve();
				const settled = new Promise<void>((resolve) => {
					cleanupResolvers.push(resolve);
				});
				return { result: Promise.reject(new Error("lease expired")), settled };
			},
			open: () => ({
				async begin() {
					return { evaluatedAt: new Date().toISOString() };
				},
				listCandidates: async () => ({ candidates: [], exhausted: true }),
				hydrate: async () => [],
				seal: async () => "sealed" as const,
				commit: async () => undefined,
				abort: () => undefined,
				settled: Promise.resolve(),
			}),
			classify: () => "session_expired",
		};
		const run = createConsistentPageRunner(backend);
		const identity = {
			resolvePrincipal: async () => ({
				...plain(),
				tenantScope: { type: "tenant", id: "t-route-settled" },
			}),
			matchesInvitationRecipient: async () => false,
			resolvePagePrincipal: async () => ({
				principal: { ...plain(), tenantScope: { type: "tenant", id: "t-route-settled" } },
				epoch: "e1",
				revision: "1",
				expiryDependencies: [],
			}),
		};
		const input = { tenantId: "t-route-settled", subject: actor, identity };
		const outcomes = await Promise.all(
			Array.from({ length: CONSISTENT_PAGE_LIMITS.maxConcurrentPages }, () =>
				run(input, async () => "ok").catch((error: unknown) => error),
			),
		);
		for (const outcome of outcomes) expect(outcome).toMatchObject({ reason: "session_expired" });
		// Even though every probe's `result` rejected immediately, `settled` is still pending, so
		// all 32 slots remain charged.
		await expect(run(input, async () => "extra")).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
		holdCleanup = false;
		for (const resolve of cleanupResolvers) resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await run(input, async () => "ok")).toBe("ok");
	});

	test("the 256 adapter-wide cap refuses the 257th page across tenants and recovers once settled", async () => {
		let release!: () => void;
		let gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const backend: PageBackend = {
			microsecondInstants: false,
			prepare: () => ({ identityInSnapshot: true }),
			open: ({ tenantId }) => ({
				async begin() {
					return {
						evaluatedAt: new Date().toISOString(),
						identity: {
							kind: "capture" as const,
							snapshot: {
								principal: { ...plain(), tenantScope: { type: "tenant", id: tenantId } },
								expiryDependencies: [],
							},
						},
					};
				},
				listCandidates: async () => ({ candidates: [], exhausted: true }),
				hydrate: async () => [],
				seal: async () => "sealed" as const,
				commit: async () => undefined,
				abort: () => undefined,
				settled: Promise.resolve(),
			}),
		};
		const run = createConsistentPageRunner(backend);
		const identity = inProcessIdentity(plain);
		// 8 tenants * 32 = 256 concurrent pages fill the adapter cap.
		const held: Promise<string>[] = [];
		for (let tenantIndex = 0; tenantIndex < 8; tenantIndex += 1) {
			for (let slot = 0; slot < CONSISTENT_PAGE_LIMITS.maxConcurrentPages; slot += 1) {
				held.push(
					run({ tenantId: `tenant-${tenantIndex}`, subject: actor, identity }, async () => {
						await gate;
						return "ok";
					}),
				);
			}
		}
		await expect(
			run({ tenantId: "tenant-9", subject: actor, identity }, async () => "extra"),
		).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		release();
		await Promise.all(held);
		await new Promise((resolve) => setTimeout(resolve, 0));
		gate = Promise.resolve();
		expect(await run({ tenantId: "tenant-9", subject: actor, identity }, async () => "ok")).toBe(
			"ok",
		);
	});
});

describe("strict pages: memory backend failures are typed, never raw", () => {
	test("an original policy store that fails while the snapshot reads it is policy_evidence_missing", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		const tenant = lab.tenant(viewer);
		lab.inner.failWith(new Error("root policy storage failure at db-7.internal"));
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		]) {
			const failure = await call().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AccessListingUnavailableError);
			expect(failure).toMatchObject({ reason: "policy_evidence_missing" });
			expect(String((failure as Error).message)).not.toContain("db-7");
		}
	});

	test("an adapter clock that throws or is invalid is snapshot_unavailable", async () => {
		for (const now of [
			() => {
				throw new Error("clock offline at host-3");
			},
			() => new Date(Number.NaN),
			() => "2026-01-01" as unknown as Date,
		]) {
			const memory = createMemorySharingAdapter({ clock: { now } });
			const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
			const failure = await run(
				{ tenantId: "t", subject: actor, identity: inProcessIdentity(plain) },
				async () => "page",
			).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AccessListingUnavailableError);
			expect(failure).toMatchObject({ reason: "snapshot_unavailable" });
			expect(String((failure as Error).message)).not.toContain("host-3");
		}
	});
});

describe("strict pages: memory eligibility evidence is sealed like every live authority", () => {
	/** A shared adapter/sharing clock and a separate time-sensitive fence: eligible until `expires`. */
	function expiringWorld(options: { readonly evidence?: boolean } = {}) {
		let now = Date.parse("2026-11-12T12:00:00.000Z");
		const expires = { at: now + 50 };
		const clock = { now: () => new Date(now) };
		const memory = createMemorySharingAdapter({
			clock,
			fenceEligibleSubjects: () => now < expires.at,
			...(options.evidence === false
				? {}
				: {
						readEligibleSubjects: ({ evaluatedAt }) => {
							const at = Date.parse(evaluatedAt);
							return at < expires.at
								? { eligible: true, expiryDependencies: [new Date(expires.at).toISOString()] }
								: { eligible: false, expiryDependencies: [] };
						},
					}),
		});
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		let pages = 0;
		let advanced = 0;
		const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		// The barrier: after the first candidate read of the first page, the shared clock passes
		// the eligibility expiry (still well inside the page's 2 s budget).
		const observed: SharingAdapter = {
			...memory,
			runConsistentPage: (input, operation) =>
				run.call(memory, input, (page) => {
					pages += 1;
					return operation({
						...page,
						listCandidates: async (request) => {
							const answer = await page.listCandidates(request);
							if (advanced === 0) {
								advanced += 1;
								now += 100;
							}
							return answer;
						},
					});
				}) as never,
		};
		const tenant = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: observed,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			// A complete static identity with NO time dependency: it cannot cover the fence.
			identity: inProcessIdentity(plain),
			clock,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: "t", actor });
		return {
			tenant,
			pages: () => pages,
			advanced: () => advanced,
			reset() {
				expires.at = now + 50;
				advanced = 0;
				pages = 0;
			},
		};
	}

	test("eligibility that expires mid-page refuses the attempt; the retry is an empty page (both APIs)", async () => {
		for (const method of ["listAccess", "listAccessible"] as const) {
			const world = expiringWorld();
			const page =
				method === "listAccess"
					? await world.tenant.listAccess({ type: "project", limit: 10 })
					: await world.tenant.listAccessible({ type: "project", action: "read", limit: 10 });
			expect(world.advanced()).toBe(1);
			// Attempt 1 listed p under eligibility that expired before the seal: refused.
			expect(world.pages()).toBe(2);
			expect(page.resources).toEqual([]);
			expect(
				await world.tenant.permissions({ resource: { type: "project", id: "p" } }),
			).toMatchObject({ ok: false });
		}
	});

	test("a configured fence without evidence refuses strict pages; ordinary reads keep the fence", async () => {
		const world = expiringWorld({ evidence: false });
		for (const outcome of await bothListings(world.tenant as never))
			expect((outcome as { error: unknown }).error).toMatchObject({
				reason: "identity_evidence_missing",
			});
		expect(
			await world.tenant.permissions({ resource: { type: "project", id: "p" } }),
		).toMatchObject({ ok: true });
	});

	test("malformed evidence is identity_evidence_missing; valid ineligible evidence is an empty page", async () => {
		const evidence = { value: undefined as unknown };
		const tenant = faultWorld(plain, {
			memory: createMemorySharingAdapter({
				fenceEligibleSubjects: () => true,
				readEligibleSubjects: () => evidence.value as never,
			}),
		});
		for (const malformed of [
			true,
			undefined,
			{ eligible: true },
			{ expiryDependencies: [] },
			{ eligible: "true", expiryDependencies: [] },
			{ eligible: true, expiryDependencies: ["2026-02-30T00:00:00.000Z"] },
			{ eligible: true, expiryDependencies: ["2999-01-01T00:00:00.000001Z"] },
			{ eligible: true, expiryDependencies: [Date.now() + 1000] },
			Promise.resolve({ eligible: true, expiryDependencies: [] }),
			new Proxy({ eligible: true, expiryDependencies: [] }, {}),
		]) {
			evidence.value = malformed;
			for (const outcome of await bothListings(tenant))
				expect((outcome as { error: unknown }).error).toMatchObject({
					reason: "identity_evidence_missing",
				});
		}
		evidence.value = { eligible: false, expiryDependencies: [] };
		for (const outcome of await bothListings(tenant))
			expect(outcome).toEqual({ value: { resources: [], exhausted: true } });
		evidence.value = { eligible: true, expiryDependencies: ["2999-01-01T00:00:00.000Z"] };
		for (const outcome of await bothListings(tenant))
			expect((outcome as { value: { resources: unknown[] } }).value.resources.length).toBe(2);
	});

	test("caller-owned evidence is copied in the snapshot's turn: a later mutation does not reach the page", async () => {
		const shared = { eligible: true, expiryDependencies: [] as string[] };
		const tenant = faultWorld(plain, {
			memory: createMemorySharingAdapter({
				fenceEligibleSubjects: () => true,
				readEligibleSubjects: () => {
					queueMicrotask(() => {
						shared.eligible = false;
					});
					return shared;
				},
			}),
		});
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p_owned", "p_viewer"]);
		shared.eligible = true;
	});

	test("no fence and no evidence: every subject is eligible, as for every memory read", async () => {
		const page = await faultWorld(plain).listAccess({ type: "project", limit: 10 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p_owned", "p_viewer"]);
	});
});

describe("strict pages: the public page session honours requiredEligibleSubjects", () => {
	const bob = Object.freeze({ type: "user", id: "bob" });
	function session(evidence: { eligible: boolean }) {
		const memory = createMemorySharingAdapter({
			fenceEligibleSubjects: ({ subjects }) => subjects.every((subject) => subject.id !== "bob"),
			readEligibleSubjects: ({ subjects }) => ({
				eligible: evidence.eligible && subjects.every((subject) => subject.id !== "bob"),
				expiryDependencies: [],
			}),
		});
		memory.seed({
			tenantId: "t",
			resourceId: "p",
			resource: trustedResource({ type: "project", id: "p" }),
			owner: actor,
		});
		const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		const read = (requiredEligibleSubjects: readonly { type: string; id: string }[]) =>
			run({ tenantId: "t", subject: actor, identity: inProcessIdentity(plain) }, (page) =>
				page.readAccessBatch({
					tenantId: "t",
					resourceIds: ["p"],
					requiredEligibleSubjects,
					requestingPrincipals: [actor],
				}),
			).then(
				(states) => states.map((state) => state.resourceId),
				(error: unknown) => ({ reason: (error as { reason?: unknown }).reason }),
			);
		return { memory, read };
	}

	test("a required subject other than the page's actor is refused, never skipped", async () => {
		const { memory, read } = session({ eligible: true });
		const ordinary = await memory.readAccessBatch({
			tenantId: "t",
			resourceIds: ["p"],
			requiredEligibleSubjects: [bob],
			requestingPrincipals: [actor],
		});
		expect(ordinary).toEqual([]);
		expect(await read([bob])).toEqual({ reason: "identity_evidence_missing" });
		expect(await read([actor, bob])).toEqual({ reason: "identity_evidence_missing" });
	});

	test("requiring the page's own actor reads only when the snapshot found it eligible", async () => {
		expect(await session({ eligible: true }).read([actor])).toEqual(["p"]);
		expect(await session({ eligible: true }).read([])).toEqual(["p"]);
		expect(await session({ eligible: false }).read([actor])).toEqual([]);
	});

	test("a malformed required subject list is snapshot_unavailable", async () => {
		const { read } = session({ eligible: true });
		expect(await read(null as never)).toEqual({ reason: "snapshot_unavailable" });
		expect(await read([{ type: "user" }] as never)).toEqual({ reason: "snapshot_unavailable" });
	});
});

describe("strict pages: the over-fetch batch grows after denials, within the same bounds", () => {
	function scanWorld(allowed: ReadonlySet<number>) {
		const memory = createMemorySharingAdapter();
		for (let n = 1; n <= 2_000; n += 1) {
			const id = `r${String(n).padStart(4, "0")}`;
			memory.seed({
				tenantId: "t",
				resourceId: id,
				// Every resource is a candidate (a viewer membership); only open ones are readable.
				resource: trustedResource({ type: "project", id }, [], { open: allowed.has(n) }),
				owner: other,
				memberships: [{ subject: actor, role: "viewer" }],
			});
		}
		const limits: number[] = [];
		const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
		const observed: SharingAdapter = {
			...memory,
			runConsistentPage: (input, operation) =>
				run.call(memory, input, (page) =>
					operation({
						...page,
						listCandidates: (request) => {
							limits.push(request.limit);
							return page.listCandidates(request);
						},
					}),
				) as never,
		};
		const tenant = createSharing({
			definition: defineSharing({
				policy: definePolicy({
					resources: { project: { actions: ["read", "manage"] } },
					roles: {
						owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
						viewer: {
							scope: "project",
							rules: [
								{
									effect: "allow",
									permission: "project:read",
									where: { fact: "resource.open", operator: "equals", value: true },
								},
							],
						},
					},
				}),
				resources: {
					project: {
						adapter: observed,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			identity: inProcessIdentity(plain),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: "t", actor });
		return { tenant, limits };
	}

	test("2,000 denied candidates at limit 1: 20, 40, 80, 160, then 200s, 13 reads, exhausted", async () => {
		const { tenant, limits } = scanWorld(new Set());
		const page = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(page).toEqual({ resources: [], exhausted: true });
		expect(limits).toEqual([20, 40, 80, 160, 200, 200, 200, 200, 200, 200, 200, 200, 100]);
		expect(limits.reduce((sum, limit) => sum + limit, 0)).toBe(2_000);
	});

	test("limit 100 starts at the 200 bound: 10 reads", async () => {
		const { tenant, limits } = scanWorld(new Set());
		await tenant.listAccess({ type: "project", limit: 100 });
		expect(limits).toEqual(Array(10).fill(200));
	});

	test("paginating sparse allowed resources returns the same pages and cursors as before", async () => {
		const { tenant } = scanWorld(new Set([5, 300, 1_999]));
		const ids: string[] = [];
		let cursor: string | undefined;
		for (let calls = 0; calls < 10; calls += 1) {
			const page = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				...(cursor === undefined ? {} : { cursor }),
			});
			ids.push(...page.resources.map((entry) => entry.resource.id));
			if (page.exhausted) break;
			cursor = page.nextCursor;
		}
		expect(ids).toEqual(["r0005", "r0300", "r1999"]);
	});
});
