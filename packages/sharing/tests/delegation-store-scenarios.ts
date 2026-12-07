/**
 * Shared ROLEBOOK-76 real-store scenarios. The PostgreSQL and SQLite suites run the SAME scenarios
 * against their own persistence, so the twins are held to one contract. Every write runs through
 * the shared grant service/outcome module; the adapter only persists.
 */
import { expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import { type ListGrantsRequest } from "@rolebook/sharing";
import {
	assertEmptyOutcomeProof,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createInternalDelegationGrantService,
	decodeDelegationGrantRow,
	lookupDelegatedOutcome,
	prepareDelegatedOutcome,
	recordDelegatedReceipt,
	resolveDelegatedOutcome,
	type DelegationAnchorResolver,
	type DelegationGrantSession,
	type DelegationTuple,
	type DelegatedOutcomeSession,
	type RestoreEpochGate,
} from "@rolebook/sharing/internal/delegation";

export interface StoreSessions {
	readonly grants: DelegationGrantSession;
	readonly outcomes: DelegatedOutcomeSession;
	/** A business write in the same transaction, used to prove a losing effect rolls back. */
	effect(key: string): Promise<void>;
}

export interface DelegationStoreHarness {
	/** One authority transaction (PostgreSQL SERIALIZABLE with retry; SQLite IMMEDIATE). */
	write<T>(work: (sessions: StoreSessions) => Promise<T>): Promise<T>;
	/** A single attempt without retry, for observing the raw loser behaviour. */
	writeOnce<T>(work: (sessions: StoreSessions) => Promise<T>): Promise<T>;
	/** Raw unlocked row read for assertions. */
	row(tenantId: string, id: string): Promise<Record<string, unknown> | undefined>;
	rows(tenantId: string): Promise<readonly Record<string, unknown>[]>;
	auditKinds(tenantId: string, grantId: string): Promise<readonly string[]>;
	effectCount(key: string): Promise<number>;
	outcomeCount(): Promise<number>;
	/** Overwrites the stored bounds text, bypassing the service (simulated corruption). */
	corruptBounds(tenantId: string, id: string, bounds: string): Promise<void>;
	/** Whether two transactions really overlap (PostgreSQL); SQLite IMMEDIATE serializes writers. */
	readonly concurrent: boolean;
	/**
	 * Driver-level fault injection BELOW the registered transaction: subtracts `offsetMs` from the
	 * database clock reading the store issues. Production code and guards are untouched.
	 */
	readonly clockFault: { offsetMs: number };
}

export const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "document:update" },
				{ effect: "allow", permission: "document:delete" },
			],
		},
	},
});
const registry = createDelegationFactRegistry({
	version: "store-r1",
	entries: [{ prefix: "subject.session", class: "session" }],
});
const model = createDelegationGrantModel({
	delegableOperations: [
		{ profile: "managed.updates", permission: "document:update" },
		{ profile: "managed.update", permission: "document:update" },
		{ profile: "managed.delete", permission: "document:delete" },
	],
});
export const service = createInternalDelegationGrantService({
	model,
	registry,
	receivingAudience: "aud",
});
const resolveAnchor: DelegationAnchorResolver = async (resource) => {
	if (resource.type === "workspace" && resource.id === "w1") return { incarnationId: "inc-w1" };
	if (resource.type === "document" && resource.id === "d1") return { incarnationId: "inc-d1" };
	return undefined;
};
const alice: ResourceRef = { type: "user", id: "alice" };
const bob: ResourceRef = { type: "user", id: "bob" };
const carol: ResourceRef = { type: "agent", id: "carol" };
const erin: ResourceRef = { type: "agent", id: "erin" };
const direct = { mode: "direct" } as const;
const eligible = async () => true;
const RW = { resourceWide: true, exact: [] };
const now = Date.now();
const bounds = (
	operations: readonly unknown[] = [
		{ profile: "managed.update", permission: "document:update", fields: RW },
		{ profile: "managed.delete", permission: "document:delete", fields: RW },
	],
	expiresAt = now + 3_600_000,
) => ({
	operations,
	modes: ["write"],
	anchors: [
		{
			resource: { type: "workspace", id: "w1" },
			incarnationId: "inc-w1",
			appliesTo: "descendants",
		},
	],
	notBefore: now - 60_000,
	expiresAt,
});
const tuple: DelegationTuple = {
	permission: "document:update",
	resource: { type: "document", id: "d1" },
	incarnationId: "inc-d1",
	ancestry: [{ type: "workspace", id: "w1", incarnationId: "inc-w1" }],
};

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
	if (!result.ok) throw new Error(`expected ok: ${JSON.stringify(result)}`);
	return result as Extract<T, { ok: true }>;
}

function barrier() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function delegationStoreScenarios(
	harness: () => DelegationStoreHarness,
	tenant: () => string,
) {
	const issueRoot = (
		h: DelegationStoreHarness,
		t: string,
		maxOnwardHops: 0 | 1 = 1,
		issuingService = service,
	) =>
		h.write(
			async (s) =>
				ok(
					await issuingService.issueRoot({
						session: s.grants,
						tenantId: t,
						trustedActor: alice,
						dispatch: direct,
						policy,
						eligible,
						resolveAnchor,
						request: {
							delegate: bob,
							audience: issuingService.receivingAudience,
							bounds: bounds(),
							maxOnwardHops,
						},
					}),
				).grant,
		);
	const issueChild = (
		h: DelegationStoreHarness,
		t: string,
		parentId: string,
		delegate = carol,
		actor = bob,
	) =>
		h.write((s) =>
			service.issueChild({
				session: s.grants,
				tenantId: t,
				trustedActor: actor,
				dispatch: direct,
				policy,
				eligible,
				resolveAnchor,
				parentId,
				request: { delegate, bounds: bounds() },
			}),
		);

	test("keyed grant writes replay one committed issuance per tenant, actor and operation", async () => {
		const h = harness(),
			t = tenant();
		const request = { delegate: bob, audience: "aud", bounds: bounds(), maxOnwardHops: 1 };
		const base = {
			tenantId: t,
			trustedActor: alice,
			dispatch: direct,
			eligible,
			policy,
			resolveAnchor,
			idempotencyKey: "same",
		};
		const root = (scope = base, intent = request) =>
			h.write(({ grants: session }) => service.issueRoot({ ...scope, session, request: intent }));
		const [a, b] = await Promise.all([root(), root()]);
		expect([ok(a).code, ok(b).code].sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
		expect(
			await root(base, {
				...request,
				bounds: { ...request.bounds, operations: [...request.bounds.operations].reverse() },
			}),
		).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await root({ ...base, eligible: async () => false })).toMatchObject({ code: "REFUSED" });
		const other = { ...base, tenantId: tenant() };
		const race = await Promise.all([root(other), root(other, { ...request, maxOnwardHops: 0 })]);
		expect(race.map((r) => r.code).sort()).toEqual(["APPLIED", "CONFLICT"]);
		const winner = race.find((r) => r.ok);
		if (!winner?.ok) throw Error("expected committed grant");
		expect(await h.rows(other.tenantId)).toHaveLength(1);
		expect(await h.auditKinds(other.tenantId, winner.grantId)).toEqual(["grant.issued"]);
		const id = ok(a).grantId;
		expect(ok(b).grantId).toBe(id);
		expect(await h.auditKinds(t, id)).toEqual(["grant.issued"]);
		expect(await h.rows(t)).toHaveLength(1);
		expect(await root(base, { ...request, maxOnwardHops: 0 })).toMatchObject({
			ok: false,
			code: "CONFLICT",
		});
		expect(ok(await root({ ...base, tenantId: tenant() })).code).toBe("APPLIED");
		expect(ok(await root({ ...base, trustedActor: carol })).code).toBe("APPLIED");
		expect(
			ok(await root({ ...base, trustedActor: bob }, { ...request, delegate: alice })).code,
		).toBe("APPLIED");
		const child = (delegate = carol) =>
			h.write(({ grants: session }) =>
				service.issueChild({
					...base,
					session,
					trustedActor: bob,
					parentId: id,
					request: { delegate, bounds: bounds() },
				}),
			);
		const results = await Promise.all([child(), child()]);
		expect(results.map((x) => ok(x).code).sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
		expect(await h.auditKinds(t, ok(results[0]).grantId)).toEqual(["grant.issued"]);
		expect(await child(erin)).toMatchObject({ ok: false, code: "CONFLICT" });
		expect(
			await h.write(({ grants: session }) =>
				service.issueChild({
					...base,
					session,
					parentId: id,
					trustedActor: bob,
					eligible: async () => false,
					request: { delegate: carol, bounds: bounds() },
				}),
			),
		).toMatchObject({ code: "REFUSED" });
		const listed = await h.write(({ grants: session }) =>
			service.listGrants({ ...base, session, request: { role: "issuer", limit: 200 } }),
		);
		expect(listed.ok && listed.grants.map((g) => g.id)).toEqual([id]);
	});
	test("serializable competitors both observe an empty grant receipt before claiming", async () => {
		const h = harness();
		if (!h.concurrent) return;
		for (const op of ["issueRoot", "issueChild"] as const)
			for (const mismatch of [false, true]) {
				const t = tenant(),
					key = crypto.randomUUID();
				const parentId = op === "issueChild" ? (await issueRoot(h, t)).id : undefined;
				const ready = barrier();
				let arrivals = 0;
				const run = (different: boolean) =>
					h.write(({ grants }) => {
						const session = {
							...grants,
							async readWrite(k: Parameters<NonNullable<typeof grants.readWrite>>[0]) {
								const row = await grants.readWrite?.(k);
								if (!row && arrivals < 2) {
									if (++arrivals === 2) ready.release();
									await ready.promise;
								}
								return row;
							},
						};
						const input = {
							session,
							tenantId: t,
							trustedActor: parentId ? bob : alice,
							dispatch: direct,
							eligible,
							policy,
							resolveAnchor,
							idempotencyKey: key,
						};
						const request = { delegate: different ? erin : carol, bounds: bounds() };
						return parentId
							? service.issueChild({ ...input, parentId, request })
							: service.issueRoot({
									...input,
									request: { ...request, audience: "aud", maxOnwardHops: 1 },
								});
					});
				const results = await Promise.all([run(false), run(mismatch)]);
				expect(arrivals).toBe(2);
				expect(results.map((r) => r.code).sort()).toEqual(
					mismatch ? ["APPLIED", "CONFLICT"] : ["ALREADY_APPLIED", "APPLIED"],
				);
				const winner = results.find((r) => r.ok);
				if (!winner?.ok) throw Error("missing winner");
				expect(await h.rows(t)).toHaveLength(parentId ? 2 : 1);
				expect(await h.auditKinds(t, winner.grantId)).toEqual(["grant.issued"]);
			}
	});
	test("batch admission bounds distinct managed targets and expanded tuples independently", async () => {
		const h = harness(),
			t = tenant();
		const resolveBatchAnchor: DelegationAnchorResolver = async (ref) => ({
			incarnationId: `inc-${ref.id}`,
		});
		const root = await h.write(
			async ({ grants: session }) =>
				ok(
					await service.issueRoot({
						session,
						tenantId: t,
						trustedActor: alice,
						dispatch: direct,
						eligible,
						resolveAnchor: resolveBatchAnchor,
						policy,
						request: {
							delegate: bob,
							audience: "aud",
							maxOnwardHops: 0,
							bounds: bounds([
								{ profile: "managed.updates", permission: "document:update", fields: RW },
							]),
						},
					}),
				).grant,
		);
		const validate = (resources: number, count: number, anchor = "w1") =>
			h.write(async ({ grants: session }) => {
				const result = await service.discoverChain({
					session,
					tenantId: t,
					trustedActor: bob,
					profile: "managed.updates",
					dispatch: {
						mode: "delegated",
						actor: bob,
						representedSubject: alice,
						grantId: root.id,
						audience: "aud",
					},
				});
				if (!result.ok) throw new Error(result.reason);
				const tuples = Array.from({ length: count }, (_, index) => {
					const id = `d${index % resources}`;
					return {
						...tuple,
						resource: { type: "document", id },
						incarnationId: `inc-${id}`,
						ancestry: [{ type: "workspace", id: anchor, incarnationId: `inc-${anchor}` }],
					};
				});
				return service.lockChain({
					session,
					selection: result.selection,
					tuples,
					policy,
					resolveAnchor: resolveBatchAnchor,
				});
			});
		expect(await validate(32, 256)).toMatchObject({ ok: true });
		expect(await validate(33, 33)).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await validate(32, 257)).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await validate(1, 1, "other")).toMatchObject({ ok: false, code: "REFUSED" });
	});
	test("listGrants binds direct inspection, page window and cursor to one tenant and actor", async () => {
		const h = harness();
		const t = tenant();
		const foreign = tenant();
		const root = await issueRoot(h, t);
		const child = ok(await issueChild(h, t, root.id)).grant;
		const another = await issueRoot(h, t);
		const outsider = await issueRoot(h, foreign);
		await issueRoot(
			h,
			t,
			1,
			createInternalDelegationGrantService({
				model,
				registry,
				receivingAudience: "other",
			}),
		);
		const list = (
			trustedActor = alice,
			request: ListGrantsRequest = { limit: 100 },
			tenantId = t,
		) =>
			h.write(({ grants: session }) =>
				service.listGrants({ session, tenantId, trustedActor, dispatch: direct, request }),
			);
		const ids = [root.id, child.id, another.id].sort();
		const first = ok(await list(alice, { limit: 1 }));
		expect(first.grants.map((g) => g.id)).toEqual(ids.slice(0, 1));
		expect(first.grants[0]?.status).toBe("active");
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("Missing continuation");
		const rest = ok(await list(alice, { limit: 2, cursor }));
		expect(rest.grants.map((g) => g.id)).toEqual(ids.slice(1));
		expect(rest.nextCursor).toBeUndefined();
		expect(ok(await list(alice, { limit: 100 }, foreign)).grants.map((g) => g.id)).toEqual([
			outsider.id,
		]);
		expect(ok(await list(bob)).grants.map((g) => g.id)).toEqual([child.id]);
		for (const other of [carol, { type: "agent", id: alice.id }])
			expect(ok(await list(other)).grants).toEqual([]);
		expect(
			await h.write(({ grants: session }) =>
				service.listGrants({
					session,
					tenantId: t,
					trustedActor: carol,
					dispatch: {
						mode: "delegated",
						grantId: child.id,
						actor: carol,
						representedSubject: alice,
						audience: "aud",
					},
					request: { limit: 1 },
				}),
			),
		).toMatchObject({ ok: false, code: "REFUSED" });
		for (const invalid of [
			list(alice, { limit: 1, cursor }, foreign),
			list(bob, { limit: 1, cursor }),
			list(alice, { limit: 1, cursor, includeInactive: true }),
			list(alice, { limit: 1, cursor: "bad" }),
			list(alice, { limit: 1, cursor: (cursor[0] === "A" ? "B" : "A") + cursor.slice(1) }),
			...[0, -1, 101, Number.NaN, 1.5].map((limit) => list(alice, { limit })),
		])
			expect(await invalid).toMatchObject({ ok: false, code: "INVALID_REQUEST" });

		ok(
			await h.write(({ grants: session }) =>
				service.revoke({
					session,
					tenantId: t,
					trustedActor: alice,
					dispatch: direct,
					grantId: root.id,
				}),
			),
		);
		expect(ok(await list()).grants.map((g) => g.id)).toEqual([another.id]);
		h.clockFault.offsetMs = 7_200_000;
		try {
			expect(ok(await list()).grants).toEqual([]);
			expect(
				ok(await list(alice, { limit: 100, includeInactive: true })).grants.find(
					(grant) => grant.id === another.id,
				)?.status,
			).toBe("scheduled");
		} finally {
			h.clockFault.offsetMs = 0;
		}
		// Move the transaction clock forward past all expiries. Revocation still takes precedence.
		h.clockFault.offsetMs = -7_200_000;
		try {
			expect(ok(await list()).grants).toEqual([]);
			const history = ok(await list(alice, { limit: 100, includeInactive: true })).grants;
			expect(history.map((g) => [g.id, g.status])).toEqual(
				ids.map((id) => [id, id === another.id ? "expired" : "revoked"]),
			);
			expect(Object.keys(history[0] ?? {}).sort()).toEqual(
				[
					"id",
					"representedSubject",
					"issuer",
					"delegate",
					"revision",
					"expiresAt",
					"status",
				].sort(),
			);
		} finally {
			h.clockFault.offsetMs = 0;
		}
	});

	test("root and child persist canonically; grandchild refused; rows decode exactly", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const child = ok(await issueChild(h, t, root.id)).grant;
		const grandchild = await issueChild(h, t, child.id, erin, carol);
		expect(grandchild.ok ? "" : `${grandchild.code}:${grandchild.reason}`).toBe("REFUSED:hops");
		const stored = await h.write(async (s) => [
			decodeDelegationGrantRow(await s.grants.readGrant(t, root.id)),
			decodeDelegationGrantRow(await s.grants.readGrant(t, child.id)),
		]);
		expect(stored).toEqual([root, child]);
		expect(child.maxOnwardHops).toBeNull();
		expect((await h.row(t, child.id))?.max_onward_hops ?? null).toBeNull();
		expect(await h.auditKinds(t, root.id)).toEqual(["grant.issued"]);
		// Cross-tenant: the same id is invisible to another tenant.
		const foreign = await issueChild(h, `${t}-other`, root.id);
		expect(foreign.ok ? "" : foreign.reason).toBe("unknown");
		// Resolution over the real store.
		const resolved = await h.write(async (s) => {
			const dispatch = {
				mode: "delegated",
				representedSubject: alice,
				actor: carol,
				grantId: child.id,
				audience: "aud",
			};
			const found = await service.discoverChain({
				session: s.grants,
				tenantId: t,
				trustedActor: carol,
				dispatch,
				profile: "managed.update",
			});
			if (!found.ok) return found;
			return service.lockChain({
				session: s.grants,
				selection: found.selection,
				tuples: [tuple],
				policy,
				resolveAnchor,
			});
		});
		expect(resolved.ok && resolved.witness.chain.map((w) => w.id)).toEqual([root.id, child.id]);
	});

	test("revocation cascades; narrowing bumps revision and lowering hops revokes depth 1", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const child = ok(await issueChild(h, t, root.id)).grant;
		const narrowed = await h.write((s) =>
			service.narrow({
				session: s.grants,
				tenantId: t,
				trustedActor: alice,
				dispatch: direct,
				policy,
				grantId: root.id,
				expectedRevision: 1,
				request: { maxOnwardHops: 0 },
			}),
		);
		expect(narrowed.ok && [narrowed.grant.revision, narrowed.revoked]).toEqual([2, 1]);
		expect((await h.row(t, child.id))?.revoked_at).not.toBeNull();
		const stale = await h.write((s) =>
			service.narrow({
				session: s.grants,
				tenantId: t,
				trustedActor: alice,
				dispatch: direct,
				policy,
				grantId: root.id,
				expectedRevision: 1,
				request: { bounds: bounds(undefined, now + 60_000) },
			}),
		);
		expect(stale.ok ? "" : stale.code).toBe("CONFLICT");
		const root2 = await issueRoot(h, t);
		const child2 = ok(await issueChild(h, t, root2.id)).grant;
		const revoked = await h.write((s) =>
			service.revoke({
				session: s.grants,
				tenantId: t,
				trustedActor: alice,
				dispatch: direct,
				grantId: root2.id,
			}),
		);
		expect(revoked.ok && revoked.revoked).toBe(2);
		expect((await h.row(t, child2.id))?.revoked_at).not.toBeNull();
		expect(await h.auditKinds(t, root2.id)).toEqual(["grant.issued", "grant.revoked"]);
	});

	test("corrupt stored rows are unavailable, an unreadable leaf is refused like an unknown one", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const child = ok(await issueChild(h, t, root.id)).grant;
		await h.corruptBounds(t, root.id, "{}");
		const dependent = await h.write((s) =>
			service.revoke({
				session: s.grants,
				tenantId: t,
				trustedActor: bob,
				dispatch: direct,
				grantId: child.id,
			}),
		);
		expect(dependent.ok ? "" : `${dependent.code}:${dependent.reason}`).toBe(
			"UNAVAILABLE:corrupt_chain",
		);
		await h.corruptBounds(t, child.id, "not json");
		const leaf = await h.write((s) =>
			service.discoverChain({
				session: s.grants,
				tenantId: t,
				trustedActor: carol,
				dispatch: {
					mode: "delegated",
					representedSubject: alice,
					actor: carol,
					grantId: child.id,
					audience: "aud",
				},
				profile: "managed.update",
			}),
		);
		expect(leaf.ok ? "" : `${leaf.code}:${leaf.reason}`).toBe("REFUSED:unknown");
	});

	test("seal clock advances across grant AND outcome sessions of one attempt", async () => {
		const h = harness();
		const readings = await h.write(async (s) => [
			await s.grants.sealInstant(),
			await s.outcomes.sealInstant(),
			await s.grants.sealInstant(),
			await s.outcomes.sealInstant(),
		]);
		expect(readings.every((r) => Number.isSafeInteger(r))).toBe(true);
		for (let i = 1; i < readings.length; i += 1)
			expect((readings[i] as number) >= (readings[i - 1] as number)).toBe(true);
		expect(Math.abs((readings[0] as number) - Date.now())).toBeLessThan(120_000);
	});

	test("a clock that regresses between the grant and outcome sessions poisons the attempt", async () => {
		const h = harness();
		try {
			const observed = await h.write(async (s) => {
				const first = await s.grants.sealInstant();
				h.clockFault.offsetMs = 5_000;
				const crossSession = await s.outcomes.sealInstant().then(
					() => "accepted",
					(error: unknown) => (error as Error).name,
				);
				h.clockFault.offsetMs = 0;
				// Even a recovered clock is refused for the rest of this attempt, via either session.
				const afterwards = await Promise.all([
					s.grants.sealInstant().then(
						() => "accepted",
						(error: unknown) => (error as Error).name,
					),
					s.outcomes.sealInstant().then(
						() => "accepted",
						(error: unknown) => (error as Error).name,
					),
				]);
				return { first, crossSession, afterwards };
			});
			expect(observed.crossSession).toBe("ConsistencyUnavailableError");
			expect(observed.afterwards).toEqual([
				"ConsistencyUnavailableError",
				"ConsistencyUnavailableError",
			]);
			// A new attempt starts with a fresh floor.
			const fresh = await h.write((s) => s.outcomes.sealInstant());
			expect(fresh >= observed.first).toBe(true);
		} finally {
			h.clockFault.offsetMs = 0;
		}
	});

	test("a receipt cannot seal below the resolved start instant, even before its deadline", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const child = ok(await issueChild(h, t, root.id)).grant;
		const identity = {
			tenantId: t,
			idempotencyKey: "k-clock",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		const before = await h.outcomeCount();
		try {
			await expect(
				h.writeOnce(async (s) => {
					const handle = prepareDelegatedOutcome({ identity, intent });
					const empty = await lookupDelegatedOutcome({ session: s.outcomes, gate, handle });
					if (empty.status !== "none") throw new Error("expected empty");
					const dispatch = {
						mode: "delegated",
						representedSubject: alice,
						actor: carol,
						grantId: child.id,
						audience: "aud",
					};
					const found = await service.discoverChain({
						session: s.grants,
						tenantId: t,
						trustedActor: carol,
						dispatch,
						profile: "managed.update",
					});
					if (!found.ok) throw new Error(found.reason);
					const locked = await service.lockChain({
						session: s.grants,
						selection: found.selection,
						tuples: [tuple],
						policy,
						resolveAnchor,
					});
					if (!locked.ok) throw new Error(locked.reason);
					await s.effect("k-clock");
					// Seal clock steps back 5 s: still far before the deadline, but before start.
					h.clockFault.offsetMs = 5_000;
					await recordDelegatedReceipt({
						session: s.outcomes,
						gate,
						handle,
						proof: empty.proof,
						receipt: {},
						witness: locked.witness,
						startedAt: locked.startedAt,
						deadline: locked.startedAt + 60_000,
					});
				}),
			).rejects.toMatchObject({ name: "ConsistencyUnavailableError" });
		} finally {
			h.clockFault.offsetMs = 0;
		}
		// The whole effect rolled back: no business write and no outcome row.
		expect(await h.effectCount("k-clock")).toBe(0);
		expect(await h.outcomeCount()).toBe(before);
	});

	test("child issue racing a root revoke never leaves a live child under a revoked root", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const locked = barrier();
		const proceed = barrier();
		const issuing = h.write(async (s) => {
			const grants: DelegationGrantSession = {
				...s.grants,
				lockGrants: async (...args) => {
					const rows = await s.grants.lockGrants(...args);
					locked.release();
					await proceed.promise;
					return rows;
				},
			};
			return service.issueChild({
				session: grants,
				tenantId: t,
				trustedActor: bob,
				dispatch: direct,
				policy,
				eligible,
				resolveAnchor,
				parentId: root.id,
				request: { delegate: carol, bounds: bounds() },
			});
		});
		await locked.promise;
		const revoking = h.write((s) =>
			service.revoke({
				session: s.grants,
				tenantId: t,
				trustedActor: alice,
				dispatch: direct,
				grantId: root.id,
			}),
		);
		await pause(h.concurrent ? 150 : 0);
		proceed.release();
		await Promise.allSettled([issuing, revoking]);
		ok(await revoking);
		const rows = await h.rows(t);
		expect(rows.find((r) => r.id === root.id)?.revoked_at).not.toBeNull();
		expect(rows.filter((r) => r.revoked_at === null)).toEqual([]);
	});

	test("narrowing racing a child issue never commits a child wider than the committed parent", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		const locked = barrier();
		const proceed = barrier();
		// The narrower drops document:delete while the issuer still asks for it.
		const narrowing = h.write(async (s) => {
			const grants: DelegationGrantSession = {
				...s.grants,
				lockGrants: async (...args) => {
					const rows = await s.grants.lockGrants(...args);
					locked.release();
					await proceed.promise;
					return rows;
				},
			};
			return service.narrow({
				session: grants,
				tenantId: t,
				trustedActor: alice,
				dispatch: direct,
				policy,
				grantId: root.id,
				expectedRevision: 1,
				request: {
					bounds: bounds([
						{ profile: "managed.update", permission: "document:update", fields: RW },
					]),
				},
			});
		});
		await locked.promise;
		const issuing = issueChild(h, t, root.id);
		await pause(h.concurrent ? 150 : 0);
		proceed.release();
		ok(await narrowing);
		const child = await issuing;
		expect(child.ok ? "" : `${child.code}:${child.reason}`).toBe("REFUSED:widening");
		expect((await h.rows(t)).length).toBe(1);
	});

	test("concurrent double revoke: one revocation event, both callers succeed", async () => {
		const h = harness();
		const t = tenant();
		const root = await issueRoot(h, t);
		ok(await issueChild(h, t, root.id));
		const revoke = () =>
			h.write((s) =>
				service.revoke({
					session: s.grants,
					tenantId: t,
					trustedActor: alice,
					dispatch: direct,
					grantId: root.id,
				}),
			);
		const [a, b] = await Promise.all([revoke(), revoke()]);
		expect(a.ok && b.ok).toBe(true);
		expect(await h.auditKinds(t, root.id)).toEqual(["grant.issued", "grant.revoked"]);
		expect((await h.rows(t)).filter((r) => r.revoked_at === null)).toEqual([]);
	});

	const gate: RestoreEpochGate = { epoch: "epoch-1", admitted: async () => true };
	const witness = {
		schema: "rolebook/delegation-witness/v1",
		chain: [{ id: "g-root", incarnation: "i-1", revision: 1, expiresAt: now + 3_600_000 }],
		chainExpiresAt: now + 3_600_000,
	} as const;
	const intent = { resource: { type: "document", id: "d1" }, payload: { title: "x" } };

	/** One effect attempt: handle → empty lookup → business write → receipt at seal. */
	const runEffect = (
		h: DelegationStoreHarness,
		identity: Parameters<typeof prepareDelegatedOutcome>[0]["identity"],
		key: string,
		hooks: { afterEffect?: () => Promise<void> } = {},
	) =>
		h.writeOnce(async (s) => {
			const startedAt = await s.grants.sealInstant();
			const handle = prepareDelegatedOutcome({ identity, intent });
			const prior = await lookupDelegatedOutcome({ session: s.outcomes, gate, handle });
			if (prior.status !== "none") return prior;
			assertEmptyOutcomeProof({ session: s.outcomes, handle, proof: prior.proof });
			await s.effect(key);
			await hooks.afterEffect?.();
			await recordDelegatedReceipt({
				session: s.outcomes,
				gate,
				handle,
				proof: prior.proof,
				receipt: { done: key },
				witness,
				startedAt,
				deadline: startedAt + 60_000,
			});
			return { status: "written" as const };
		});

	test("receipt replays; a terminal void stops every later effect before it writes", async () => {
		const h = harness();
		const identity = {
			tenantId: tenant(),
			idempotencyKey: "k-receipt",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		expect(await runEffect(h, identity, "k-receipt")).toEqual({ status: "written" });
		expect(await runEffect(h, identity, "k-receipt")).toMatchObject({
			status: "found",
			kind: "receipt",
			receipt: { done: "k-receipt" },
		});
		expect(await h.effectCount("k-receipt")).toBe(1);
		const runFresh = <T>(work: (s: DelegatedOutcomeSession) => Promise<T>) =>
			h.writeOnce((s) => work(s.outcomes));
		const voided = { ...identity, idempotencyKey: "k-void" };
		const resolve = () =>
			resolveDelegatedOutcome({
				trustedActor: carol,
				identity: voided,
				intent,
				gate,
				runFresh,
				eligible: async () => true,
			});
		expect(await resolve()).toEqual({ status: "void" });
		// The void is terminal: the effect sees it before any callback/business write.
		expect(await runEffect(h, voided, "k-void")).toMatchObject({ status: "found", kind: "void" });
		expect(await h.effectCount("k-void")).toBe(0);
		expect(await resolve()).toEqual({ status: "void" });
	});

	test("void racing an in-flight effect: exactly one (key,0) row and no orphaned effect", async () => {
		const h = harness();
		const identity = {
			tenantId: tenant(),
			idempotencyKey: "k-race",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		const before = await h.outcomeCount();
		const effected = barrier();
		const proceed = barrier();
		const effect = runEffect(h, identity, "k-race", {
			afterEffect: async () => {
				effected.release();
				await proceed.promise;
			},
		}).catch((error: unknown) => error);
		await effected.promise;
		const runFresh = <T>(work: (s: DelegatedOutcomeSession) => Promise<T>) =>
			h.write((s) => work(s.outcomes));
		const resolving = resolveDelegatedOutcome({
			trustedActor: carol,
			identity,
			intent,
			gate,
			runFresh,
			eligible: async () => true,
		});
		await pause(h.concurrent ? 150 : 0);
		proceed.release();
		const [effectResult, resolved] = await Promise.all([effect, resolving]);
		expect(await h.outcomeCount()).toBe(before + 1);
		if ((effectResult as { status?: string }).status === "written") {
			expect(resolved).toEqual({ status: "receipt", receipt: { done: "k-race" } });
			expect(await h.effectCount("k-race")).toBe(1);
		} else {
			expect(effectResult).toBeInstanceOf(Error);
			expect(resolved).toEqual({ status: "void" });
			expect(await h.effectCount("k-race")).toBe(0);
		}
	});

	test("O2 real store: a rolled-back attempt's proof cannot authorize the retry; an intervening void is found", async () => {
		const h = harness();
		const identity = {
			tenantId: tenant(),
			idempotencyKey: "k-retry",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		const handle = prepareDelegatedOutcome({ identity, intent });
		let stale: unknown;
		const rolledBack = new Error("roll back attempt 1");
		await expect(
			h.writeOnce(async (s) => {
				const empty = await lookupDelegatedOutcome({ session: s.outcomes, gate, handle });
				if (empty.status !== "none") throw new Error("expected empty");
				stale = empty.proof;
				await s.effect("k-retry");
				throw rolledBack;
			}),
		).rejects.toBe(rolledBack);
		expect(await h.effectCount("k-retry")).toBe(0);
		// A terminal void commits between the attempts.
		const runFresh = <T>(work: (s: DelegatedOutcomeSession) => Promise<T>) =>
			h.writeOnce((s) => work(s.outcomes));
		expect(
			await resolveDelegatedOutcome({
				trustedActor: carol,
				identity,
				intent,
				gate,
				runFresh,
				eligible: async () => true,
			}),
		).toEqual({ status: "void" });
		const retried = await h.writeOnce(async (s) => {
			// The stale proof is rejected on the new attempt before any protected work ...
			const rejected = (() => {
				try {
					assertEmptyOutcomeProof({ session: s.outcomes, handle, proof: stale as never });
					return "accepted";
				} catch (error) {
					return (error as Error).name;
				}
			})();
			const recorded = await recordDelegatedReceipt({
				session: s.outcomes,
				gate,
				handle,
				proof: stale as never,
				receipt: {},
				witness,
				startedAt: await s.grants.sealInstant(),
				deadline: (await s.grants.sealInstant()) + 60_000,
			}).then(
				() => "recorded",
				(error: unknown) => (error as Error).name,
			);
			// ... and the fresh lookup finds the terminal void.
			const fresh = await lookupDelegatedOutcome({ session: s.outcomes, gate, handle });
			return { rejected, recorded, fresh: fresh.status === "found" ? fresh.kind : fresh.status };
		});
		expect(retried).toEqual({ rejected: "TypeError", recorded: "TypeError", fresh: "void" });
		expect(await h.effectCount("k-retry")).toBe(0);
	});

	test("every grant and outcome read binds the trusted tenant: another tenant sees nothing", async () => {
		const h = harness();
		const home = tenant();
		const other = tenant();
		const root = await issueRoot(h, home);
		const identity = {
			tenantId: home,
			idempotencyKey: "k-tenant",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		expect(await runEffect(h, identity, "k-tenant")).toEqual({ status: "written" });
		const lookupKey = prepareDelegatedOutcome({ identity, intent }).identity.lookupKey;
		const seen = await h.write(async (s) => ({
			homeOutcome: (await s.outcomes.readOutcome(home, lookupKey)) !== undefined,
			otherOutcome: await s.outcomes.readOutcome(other, lookupKey),
			otherSlotOccupied: await s.outcomes.isOutcomeSlotOccupiedByOtherTenant(other, lookupKey),
			homeSlotOccupied: await s.outcomes.isOutcomeSlotOccupiedByOtherTenant(home, lookupKey),
			homeGrant: (await s.grants.lockGrants(home, [root.id], "share"))[0] !== undefined,
			otherGrant: await s.grants.lockGrants(other, [root.id], "share"),
			otherRead: await s.grants.readGrant(other, root.id),
			otherRevoked: await s.grants.revokeSubtree(other, root.id, await s.grants.sealInstant()),
		}));
		expect(seen).toEqual({
			homeOutcome: true,
			otherOutcome: undefined,
			otherSlotOccupied: true,
			homeSlotOccupied: false,
			homeGrant: true,
			otherGrant: [undefined],
			otherRead: undefined,
			otherRevoked: 0,
		});
		expect((await h.row(home, root.id))?.revoked_at ?? null).toBeNull();
	});

	test("a second receipt for the same key reports false from insertOutcome (both unique keys)", async () => {
		const h = harness();
		const identity = {
			tenantId: tenant(),
			idempotencyKey: "k-dup",
			actor: carol,
			representedSubject: alice,
			profile: "check",
		} as const;
		expect(await runEffect(h, identity, "k-dup")).toEqual({ status: "written" });
		const before = await h.outcomeCount();
		const inserted = await h.writeOnce(async (s) => {
			const existing = (await s.outcomes.readOutcome(
				identity.tenantId,
				prepareDelegatedOutcome({ identity, intent }).identity.lookupKey,
			)) as Record<string, unknown>;
			return s.outcomes.insertOutcome({
				...existing,
				recordedAt: (existing.recordedAt as number) + 1,
			} as never);
		});
		expect(inserted).toBe(false);
		expect(await h.outcomeCount()).toBe(before);
	});
}
