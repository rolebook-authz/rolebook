/**
 * Executable counterexample corpus for bounded secondary scope links. Test-only research: no
 * production module is changed or imported besides the built Core. Every case id (`ssl-*`) is
 * unique and accounted for by the corpus governance test below.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createAuthorizer,
	type DecisionExplanation,
	definePolicy,
	PolicyError,
	type ResourceRef,
	trustedResource,
} from "@rolebook/core";
import {
	activate,
	admitted,
	ancestorSpliceInput,
	attach,
	attachCheckedNowOnly,
	BOUNDS,
	beginBuilding,
	boundedAttach,
	boundedDecision,
	boundedDetach,
	boundedWitness,
	type Lock,
	cachedDecision,
	canDeadlock,
	chain,
	cloneWorld,
	codeUnitCompare,
	collapsingPreflight,
	core,
	detach,
	grant,
	inventory,
	key,
	type LinkedDecision,
	liftedDenies,
	mutateScope,
	naiveAttachDisclosing,
	naiveAttachScopeOnly,
	naiveChain,
	naiveDetachByClaimedEndpoints,
	naiveWitness,
	partialDecision,
	type Permission,
	perChannelCapDecision,
	policy,
	rankedPlan,
	reconfigure,
	recreate,
	ref,
	type Request,
	type Role,
	S,
	selfOverloadInput,
	stored,
	structuralDecision,
	structuralExplanation,
	structurallyVisible,
	targetRevision,
	tkey,
	transitiveScopes,
	universePreflight,
	usedRowsWitness,
	user,
	validatedChain,
	visible,
	type World,
	witnessCurrent,
	world,
	Xl,
} from "./secondary-scope-links-model.js";

const T1 = "tenant-1";
const T2 = "tenant-2";
const R = ref("space", "root");
const P = ref("space", "p");
const L = ref("space", "l");
const L2 = ref("space", "l2");
const R2 = ref("space", "root-2");
const X = ref("space", "foreign");
const d = ref("document", "d");
const alice = user("alice");
const bob = user("bob");
const carol = user("carol");
const eve = user("eve");
const mallory = user("mallory");
const owner = user("owner");

/**
 * Tenant 1: `root > p > d`; `root-2 > l`, `root-2 > l2` (a branch unrelated to `d`).
 * Tenant 2: `foreign`.
 */
function fixture(): World {
	return world([
		{ ref: R, tenant: T1 },
		{ ref: P, tenant: T1, parent: R },
		{ ref: d, tenant: T1, parent: P },
		{ ref: R2, tenant: T1 },
		{ ref: L, tenant: T1, parent: R2 },
		{ ref: L2, tenant: T1, parent: R2 },
		{ ref: X, tenant: T2 },
	]);
}

const req = (
	subject: ResourceRef,
	permission: Permission = "document:read",
	now = 0,
	target: ResourceRef = d,
): Request => ({ tenant: T1, subject, permission, target, now });

const attachReq = (
	actor: ResourceRef,
	target: ResourceRef,
	scope: ResourceRef,
	mask: readonly ("read" | "update" | "link" | "delete")[],
	extra: { now?: number; expiresAt?: number; tenant?: string } = {},
) => ({ actor, tenant: extra.tenant ?? T1, target, scope, mask, now: extra.now ?? 0, ...extra });

function decided(result: LinkedDecision) {
	if (result.status !== "decided") throw new Error(`expected a decision, got ${result.reason}`);
	return result;
}

const code = (result: LinkedDecision) =>
	result.status === "decided" ? result.decision.code : result.reason;

/** A mutation that deletes one membership row. */
const revokeRow = (id: string) => (w: World) => {
	w.memberships = w.memberships.filter((m) => m.id !== id);
};

function coreCheck(w: World, request: Request, build = ancestorSpliceInput) {
	const input = build(w, request);
	return core.check({ subject: request.subject, permission: request.permission, ...input });
}

// =============================================================================================
describe("proof obligation 1: explicit scope provenance", () => {
	test("ssl-p1-self-overload-fails-binding: a linked scope's own role cannot be rewritten as self", () => {
		const w = fixture();
		grant(w, "m1", bob, "space_reader", L);
		attach(w, d, L, ["read"]);
		const overloaded = core.check({
			subject: bob,
			permission: "document:read",
			...selfOverloadInput(w, req(bob)),
		});
		expect(overloaded.code).toBe("INVALID_ASSIGNMENT");
		const bounded = decided(boundedDecision(w, req(bob)));
		expect(bounded.decision.code).toBe("ALLOWED");
		expect(bounded.provenance).toEqual({ kind: "link", linkId: expect.any(String), scope: L });
	});

	test("ssl-p1-self-overload-shadow-role-erases-provenance: a linked grant explains exactly like a direct grant", () => {
		const linked = fixture();
		grant(linked, "m1", bob, "space_reader", L);
		attach(linked, d, L, ["read"]);
		const direct = fixture();
		grant(direct, "m1", bob, "shadow_space_reader", d, { appliesTo: "self" });

		const shadow = { space_reader: "shadow_space_reader" } as const;
		const viaLink = core.explain({
			subject: bob,
			permission: "document:read",
			...selfOverloadInput(linked, req(bob), { shadow }),
		});
		const viaDirect = core.explain({
			subject: bob,
			permission: "document:read",
			...selfOverloadInput(direct, req(bob)),
		});
		expect(viaLink.code).toBe("ALLOWED");
		// Core's whole answer, trace included, is byte-identical: nothing names the link to revoke.
		expect(viaLink).toEqual(viaDirect);

		const boundedLinked = decided(boundedDecision(linked, req(bob)));
		const boundedDirect = decided(boundedDecision(direct, req(bob)));
		expect(boundedLinked.provenance?.kind).toBe("link");
		expect(boundedDirect.provenance?.kind).toBe("structural");
	});

	test("ssl-p1-self-overload-escapes-owner-recovery: a linked deny rewritten as self is dropped by recovery", () => {
		// Owner recovery (contract OR-2) leaves out memberships stored on the resource itself;
		// a deny stored on an ancestor, or on a linked scope, must still bind the owner.
		const w = fixture();
		grant(w, "m1", owner, "space_blocked", L);
		attach(w, d, L, ["read"]);
		const recoveryAssignments = (
			assignments: ReturnType<typeof selfOverloadInput>["assignments"],
		) =>
			assignments.filter(
				(a) => !(key(a.scope.resource) === key(d) && a.scope.appliesTo === "self"),
			);
		const overloaded = selfOverloadInput(w, req(owner), {
			shadow: { space_blocked: "shadow_space_blocked" },
		});
		expect(core.check({ subject: owner, permission: "document:read", ...overloaded }).code).toBe(
			"EXPLICIT_DENY",
		);
		const recovered = core.check({
			subject: owner,
			permission: "document:read",
			resource: overloaded.resource,
			assignments: recoveryAssignments(overloaded.assignments),
		});
		expect(recovered.code).not.toBe("EXPLICIT_DENY");
		// Bounded: the deny lives in the link channel, which recovery does not touch.
		const bounded = decided(boundedDecision(w, req(owner)));
		expect(bounded.decision.code).toBe("EXPLICIT_DENY");
		expect(bounded.provenance?.kind).toBe("link");
	});

	test("ssl-p1-cross-type-link-needs-policy: a scope type outside the declared chain cannot carry the permission", () => {
		expect(() =>
			definePolicy({
				resources: {
					project: { actions: ["read"] },
					space: { recursive: true, actions: ["read"] },
					document: { parent: "space", actions: ["read"] },
				},
				roles: {
					project_reader: {
						scope: "project",
						rules: [{ effect: "allow", permission: "document:read" }],
					},
				},
			}),
		).toThrow(PolicyError);
		const q = ref("project", "q");
		const w = fixture();
		w.resources.set(tkey(T1, q), { ref: q, tenant: T1, incarnation: 1, revision: 1 });
		attach(w, d, q, ["read"]);
		expect(coreCheck(w, req(bob)).code).toBe("RESOURCE_MISMATCH");
		// The reference composition covers the one declared pair (document -> space) only.
		grant(w, "admin", alice, "space_admin", R);
		expect(boundedAttach(w, attachReq(alice, d, q, ["read"]))).toEqual({
			status: "refused",
			code: "LINK_TYPE",
		});
	});

	test("ssl-p1-splice-repeats-structural-ancestor: linking to an existing ancestor breaks the request", () => {
		const w = fixture();
		grant(w, "m1", bob, "space_reader", R);
		attach(w, d, R, ["read"]);
		expect(coreCheck(w, req(bob)).code).toBe("RESOURCE_MISMATCH");
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("ALLOWED");
	});

	test("ssl-p1-splice-exceeds-ancestry-limit: one link pushes a full-depth chain past 16", () => {
		const spaces = Array.from({ length: 16 }, (_, i) => ref("space", `s${i}`));
		const w = world([
			...spaces.map((s, i) => ({
				ref: s,
				tenant: T1,
				...(i === 0 ? {} : { parent: spaces[i - 1] as ResourceRef }),
			})),
			{ ref: d, tenant: T1, parent: spaces[15] as ResourceRef },
			{ ref: L, tenant: T1 },
		]);
		expect(chain(w, T1, d)).toHaveLength(16);
		grant(w, "m1", bob, "space_reader", L);
		expect(structuralDecision(w, req(bob)).code).toBe("NOT_GRANTED");
		attach(w, d, L, ["read"]);
		expect(coreCheck(w, req(bob)).code).toBe("RESOURCE_MISMATCH");
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("ALLOWED");
	});

	test("ssl-p1-splice-forges-structure: an accepted splice is indistinguishable from a real parent", () => {
		const linked = fixture();
		grant(linked, "m1", bob, "space_reader", L);
		attach(linked, d, L, ["read"]);
		// The world the splice claims: l really sits between p and d.
		const claimed = world([
			{ ref: R, tenant: T1 },
			{ ref: P, tenant: T1, parent: R },
			{ ref: L, tenant: T1, parent: P },
			{ ref: d, tenant: T1, parent: L },
		]);
		grant(claimed, "m1", bob, "space_reader", L);
		const spliced = ancestorSpliceInput(linked, req(bob));
		expect(spliced.resource).toEqual({ ...trustedResource(d, chain(claimed, T1, d)) });
		expect(core.explain({ subject: bob, permission: "document:read", ...spliced })).toEqual(
			core.explain({
				subject: bob,
				permission: "document:read",
				...ancestorSpliceInput(claimed, req(bob)),
			}),
		);
	});

	test("ssl-p1-splice-order-is-arbitrary: two links splice in either order and both orders are accepted", () => {
		const a = fixture();
		attach(a, d, L, ["read"]);
		attach(a, d, L2, ["read"]);
		const b = fixture();
		attach(b, d, L2, ["read"]);
		attach(b, d, L, ["read"]);
		const ra = ancestorSpliceInput(a, req(bob)).resource;
		const rb = ancestorSpliceInput(b, req(bob)).resource;
		expect(ra.ancestors).not.toEqual(rb.ancestors);
		// Each claims the other link is its parent; Core accepts both contradictory chains.
		expect(coreCheck(a, req(bob)).code).toBe("NOT_GRANTED");
		expect(coreCheck(b, req(bob)).code).toBe("NOT_GRANTED");
	});

	test("ssl-p1-multi-parent-flattening-is-transitive: splicing the linked scope's chain leaks its ancestors' grants", () => {
		const w = fixture();
		grant(w, "m1", bob, "space_reader", R2);
		attach(w, d, L, ["read"]);
		const multiParent = core.check({
			subject: bob,
			permission: "document:read",
			assignments: [
				{ subject: bob, role: "space_reader", scope: { resource: R2, appliesTo: "descendants" } },
			],
			resource: trustedResource(d, [L, R2, P, R]),
		});
		expect(multiParent.code).toBe("ALLOWED");
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("NOT_GRANTED");
	});

	test("ssl-p1-bounded-equals-splice-when-accepted: provenance is the only thing the accepted splice loses", () => {
		const roles: (Role | undefined)[] = [
			undefined,
			"space_reader",
			"space_editor",
			"space_blocked",
		];
		let compared = 0;
		for (const onL of roles)
			for (const onP of roles)
				for (const permission of ["document:read", "document:update"] as const) {
					const w = fixture();
					if (onL) grant(w, "on-l", bob, onL, L);
					if (onP) grant(w, "on-p", bob, onP, P);
					attach(w, d, L, ["read", "update", "link", "delete"]);
					const splice = coreCheck(w, req(bob, permission));
					const bounded = decided(boundedDecision(w, req(bob, permission)));
					expect(bounded.decision.code).toBe(splice.code);
					compared++;
				}
		expect(compared).toBe(32);
	});

	test("ssl-p1-assignment-cap-is-shared-across-channels: 256 across all channels decides, 257 is unavailable", () => {
		const build = (linked: number) => {
			const w = fixture();
			for (let i = 0; i < 200; i++) grant(w, `s${i}`, bob, "doc_reader", d);
			for (let i = 0; i < linked; i++) grant(w, `l${i}`, bob, "space_reader", L);
			attach(w, d, L, ["read"]);
			return w;
		};
		expect(BOUNDS.assignments).toBe(256);
		const at256 = decided(boundedDecision(build(56), req(bob)));
		expect(at256.decision.code).toBe("ALLOWED");
		expect(at256.channels).toHaveLength(2);
		const w257 = build(57);
		expect(boundedDecision(w257, req(bob))).toEqual({
			status: "unavailable",
			reason: "assignment_cap_exceeded",
		});
		// Each channel alone is within Core's cap, so per-channel caps alone accept 257.
		expect(decided(perChannelCapDecision(w257, req(bob))).decision.code).toBe("ALLOWED");
		// Core itself refuses the same 257 assignments as one flat input.
		const flat = core.check({
			subject: bob,
			permission: "document:read",
			assignments: [
				...Array.from({ length: 200 }, () => ({
					subject: bob,
					role: "doc_reader" as const,
					scope: { resource: d, appliesTo: "self" as const },
				})),
				...Array.from({ length: 57 }, () => ({
					subject: bob,
					role: "doc_reader" as const,
					scope: { resource: d, appliesTo: "self" as const },
				})),
			],
			resource: trustedResource(d, [P, R]),
		});
		expect(flat.allowed).toBe(false);
		expect(["ALLOWED", "NOT_GRANTED", "EXPLICIT_DENY"]).not.toContain(flat.code);
	});
});

// =============================================================================================
describe("proof obligation 2: bounded reverse-index fencing", () => {
	function linkedReader(expiresAt?: number) {
		const w = fixture();
		grant(w, "m1", bob, "space_reader", L, expiresAt === undefined ? {} : { expiresAt });
		attach(w, d, L, ["read"]);
		return w;
	}

	function stalenessAfter(
		w: World,
		change: (w: World) => void,
		later = 0,
	): { fresh: string; naive: boolean; bounded: boolean } {
		const naive = naiveWitness(w, req(bob));
		const bounded = boundedWitness(w, req(bob));
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("ALLOWED");
		change(w);
		const at = req(bob, "document:read", later);
		return {
			fresh: code(boundedDecision(w, at)),
			naive: witnessCurrent(w, naive, later, (x) => naiveWitness(x, at)),
			bounded: witnessCurrent(w, bounded, later, (x) => boundedWitness(x, at)),
		};
	}

	test("ssl-p2-revocation-on-linked-scope-is-stale-without-fence", () => {
		const w = linkedReader();
		const result = stalenessAfter(w, (x) => mutateScope(x, T1, L, revokeRow("m1"), "none"));
		expect(result).toEqual({ fresh: "NOT_GRANTED", naive: true, bounded: false });
	});

	test("ssl-p2-deny-on-linked-scope-is-stale-without-fence", () => {
		const w = linkedReader();
		const result = stalenessAfter(w, (x) =>
			mutateScope(x, T1, L, (y) => void grant(y, "m2", bob, "space_blocked", L), "none"),
		);
		expect(result).toEqual({ fresh: "EXPLICIT_DENY", naive: true, bounded: false });
	});

	test("ssl-p2-empty-linked-membership-set-is-fenced: a deny inserted into an empty linked set", () => {
		// bob's access is structural; the linked scope l holds zero rows for him (or anyone).
		const w = fixture();
		grant(w, "direct", bob, "doc_reader", d);
		attach(w, d, L, ["read"]);
		const r = req(bob);
		expect(decided(boundedDecision(w, r)).decision.code).toBe("ALLOWED");
		const used = usedRowsWitness(w, r);
		const bounded = boundedWitness(w, r);
		// Used rows record nothing about l; the bounded witness records its empty set and fence.
		expect([...used.revisions.keys()].some((k) => k.endsWith(tkey(T1, L)))).toBe(false);
		expect(bounded.revisions.get(`set:${tkey(T1, L)}`)).toBe("");
		expect(bounded.revisions.has(`scope:${tkey(T1, L)}`)).toBe(true);

		mutateScope(w, T1, L, (y) => void grant(y, "deny", bob, "space_blocked", L), "none");
		expect(decided(boundedDecision(w, r)).decision.code).toBe("EXPLICIT_DENY");
		expect(witnessCurrent(w, used, 0, (x) => boundedWitness(x, r))).toBe(true);
		expect(witnessCurrent(w, bounded, 0, (x) => boundedWitness(x, r))).toBe(false);
	});

	test("ssl-p2-expiry-on-linked-scope-is-stale-without-fence", () => {
		const w = linkedReader(100);
		const result = stalenessAfter(w, () => {}, 150);
		expect(result).toEqual({ fresh: "NOT_GRANTED", naive: true, bounded: false });
		expect(boundedWitness(linkedReader(100), req(bob)).validUntil).toBe(100);
	});

	test("ssl-p2-expiry-boundary-across-linked-targets: an allow disappears and a deny lifts at exactly expiresAt", () => {
		const targets = [ref("document", "d1"), ref("document", "d2")];
		const w = world([
			{ ref: R2, tenant: T1 },
			{ ref: L, tenant: T1, parent: R2 },
			...targets.map((t) => ({ ref: t, tenant: T1, parent: R2 })),
		]);
		grant(w, "bob-l", bob, "space_reader", L, { expiresAt: 100 });
		grant(w, "carol-blocked", carol, "space_blocked", L, { expiresAt: 100 });
		for (const t of targets) {
			grant(w, `carol-${t.id}`, carol, "doc_reader", t);
			attach(w, t, L, ["read"]);
		}
		const at = (subject: ResourceRef, t: ResourceRef, now: number) =>
			req(subject, "document:read", now, t);
		const revisionsBefore = targets.map((t) => targetRevision(w, T1, t));
		const revisionOnly = new Map();
		const withDeadline = new Map();
		for (const t of targets) {
			expect(code(boundedDecision(w, at(bob, t, 99)))).toBe("ALLOWED");
			expect(code(boundedDecision(w, at(carol, t, 99)))).toBe("EXPLICIT_DENY");
			for (const s of [bob, carol]) {
				cachedDecision(revisionOnly, w, at(s, t, 99), { honorDeadline: false });
				cachedDecision(withDeadline, w, at(s, t, 99), { honorDeadline: true });
				expect(boundedWitness(w, at(s, t, 99)).validUntil).toBe(100);
			}
		}
		// now === expiresAt: no write happened and no target revision moved.
		expect(targets.map((t) => targetRevision(w, T1, t))).toEqual(revisionsBefore);
		for (const t of targets) {
			expect(code(boundedDecision(w, at(bob, t, 100)))).toBe("NOT_GRANTED");
			expect(code(boundedDecision(w, at(carol, t, 100)))).toBe("ALLOWED");
			// The revision-only cache keeps the expired allow and the lifted deny.
			expect(cachedDecision(revisionOnly, w, at(bob, t, 100), { honorDeadline: false })).toBe(true);
			expect(cachedDecision(revisionOnly, w, at(carol, t, 100), { honorDeadline: false })).toBe(
				false,
			);
			expect(cachedDecision(withDeadline, w, at(bob, t, 100), { honorDeadline: true })).toBe(false);
			expect(cachedDecision(withDeadline, w, at(carol, t, 100), { honorDeadline: true })).toBe(
				true,
			);
			for (const s of [bob, carol]) {
				const witness = boundedWitness(w, at(s, t, 99));
				expect(witnessCurrent(w, witness, 99, (x) => boundedWitness(x, at(s, t, 99)))).toBe(true);
				expect(witnessCurrent(w, witness, 100, (x) => boundedWitness(x, at(s, t, 100)))).toBe(
					false,
				);
			}
		}
	});

	test("ssl-p2-incarnation-of-linked-scope-is-stale-without-fence", () => {
		const w = linkedReader();
		const result = stalenessAfter(w, (x) => recreate(x, T1, L));
		// Equal row ids and versions; only the incarnation changed. The link names the old one.
		expect(result).toEqual({ fresh: "stale_link", naive: true, bounded: false });
	});

	test("ssl-p2-id-only-link-silently-reattaches-to-new-incarnation", () => {
		// Pinned: the link records incarnation 1 and is valid until the scope is recreated.
		const pinned = fixture();
		grant(pinned, "old", bob, "space_reader", L);
		const { link } = attach(pinned, d, L, ["read"]);
		expect(link.scopeIncarnation).toBe(1);
		expect(code(boundedDecision(pinned, req(bob)))).toBe("ALLOWED");
		recreate(pinned, T1, L);
		expect(stored(pinned, T1, L)?.incarnation).toBe(2);
		grant(pinned, "new-member", eve, "space_reader", L);
		expect(boundedDecision(pinned, req(eve))).toEqual({
			status: "unavailable",
			reason: "stale_link",
		});
		// Id-only: the link answers for a scope nobody linked; eve was never in the old audience.
		const idOnly = fixture();
		attach(idOnly, d, L, ["read"], { naiveStore: true });
		recreate(idOnly, T1, L);
		grant(idOnly, "new-member", eve, "space_reader", L);
		expect(partialDecision(idOnly, req(eve)).code).toBe("ALLOWED");
	});

	test("ssl-p2-recreated-target-does-not-inherit-links", () => {
		const w = fixture();
		grant(w, "m1", bob, "space_reader", L);
		const { link } = attach(w, d, L, ["read"]);
		expect(link.targetIncarnation).toBe(1);
		expect(code(boundedDecision(w, req(bob)))).toBe("ALLOWED");
		// The document is deleted and a new one is created under the same id.
		recreate(w, T1, d);
		expect(boundedDecision(w, req(bob))).toEqual({ status: "unavailable", reason: "stale_link" });
		// A link pinned only to the scope would hand l's audience to the new document.
		const scopeOnly = fixture();
		grant(scopeOnly, "m1", bob, "space_reader", L);
		attach(scopeOnly, d, L, ["read"], { naiveStore: true });
		recreate(scopeOnly, T1, d);
		expect(partialDecision(scopeOnly, req(bob)).code).toBe("ALLOWED");
	});

	test("ssl-p2-target-revision-consumers-need-reverse-fan-out", () => {
		const targets = Array.from({ length: 5 }, (_, i) => ref("document", `t${i}`));
		const build = () => {
			const w = world([
				{ ref: R2, tenant: T1 },
				{ ref: L, tenant: T1, parent: R2 },
				...targets.map((t) => ({ ref: t, tenant: T1, parent: R2 })),
			]);
			for (const t of targets) attach(w, t, L, ["read"]);
			return w;
		};
		const revoke = (y: World) => void grant(y, "deny", bob, "space_blocked", L);
		for (const [fanOut, expectedBumped] of [
			["none", 0],
			["truncated", 2],
			["bounded", 5],
		] as const) {
			const w = build();
			const before = targets.map((t) => targetRevision(w, T1, t));
			const { bumped } = mutateScope(w, T1, L, revoke, fanOut);
			const after = targets.map((t) => targetRevision(w, T1, t));
			expect(bumped).toBe(expectedBumped);
			const stale = targets.filter((_, i) => after[i] === before[i]);
			expect(stale).toHaveLength(5 - expectedBumped);
		}
	});

	test("ssl-p2-fan-out-bounded-by-refusing-attach", () => {
		const docs = Array.from({ length: BOUNDS.inboundLinks + 1 }, (_, i) =>
			ref("document", `n${i}`),
		);
		const w = world([
			{ ref: R2, tenant: T1 },
			{ ref: L, tenant: T1, parent: R2 },
			...docs.map((t) => ({ ref: t, tenant: T1, parent: R2 })),
		]);
		grant(w, "admin", alice, "space_admin", R2);
		const outcomes = docs.map((t) => boundedAttach(w, attachReq(alice, t, L, ["read"])).status);
		expect(outcomes.filter((s) => s === "attached")).toHaveLength(BOUNDS.inboundLinks);
		expect(boundedAttach(w, attachReq(alice, docs.at(-1) as ResourceRef, L, ["read"]))).toEqual({
			status: "refused",
			code: "BOUND",
		});
		expect(mutateScope(w, T1, L, () => {}, "bounded").bumped).toBe(BOUNDS.inboundLinks);
	});

	test("ssl-p2-outbound-read-bound-refuses-not-truncates", () => {
		const w = fixture();
		const scopes = Array.from({ length: BOUNDS.outboundLinks + 1 }, (_, i) =>
			ref("space", `o${i}`),
		);
		for (const s of scopes)
			w.resources.set(tkey(T1, s), { ref: s, tenant: T1, incarnation: 1, revision: 1 });
		grant(w, "allow", bob, "space_reader", scopes[0] as ResourceRef);
		grant(w, "deny", bob, "space_blocked", scopes.at(-1) as ResourceRef);
		for (const s of scopes) attach(w, d, s, ["read"]);
		expect(partialDecision(w, req(bob)).code).toBe("ALLOWED");
		expect(boundedDecision(w, req(bob))).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
	});

	test("ssl-p2-unranked-locks-deadlock: the shared tenant barrier does not order rows", () => {
		const barrier = S("tenant");
		// A mutation on l locks l, then fans out to d; a target-first attach locks d, then l.
		const mutate: Lock[] = [barrier, Xl("space:l"), Xl("document:d")];
		const attachTargetFirst: Lock[] = [barrier, Xl("document:d"), Xl("space:l")];
		// Both hold tenant:S at once (S-S is compatible), then wait on each other's rows.
		expect(canDeadlock(mutate, attachTargetFirst)).toBe(true);
		// A decision reading in the inverted order with share locks still deadlocks a writer.
		const decideInverted: Lock[] = [barrier, S("document:d"), S("space:l")];
		expect(canDeadlock(mutate, decideInverted)).toBe(true);
		// Share locks alone never conflict.
		expect(canDeadlock(decideInverted, [barrier, S("space:l"), S("document:d")])).toBe(false);
		// Only an exclusive barrier serializes, and it serializes everything in the tenant.
		expect(canDeadlock([Xl("tenant"), Xl("space:l"), Xl("document:d")], attachTargetFirst)).toBe(
			false,
		);
		// The type-stratified rank removes the cycle under the same shared barrier.
		expect(canDeadlock(rankedPlan(mutate), rankedPlan(attachTargetFirst))).toBe(false);
		expect(canDeadlock(rankedPlan(mutate), rankedPlan(decideInverted))).toBe(false);
	});

	test("ssl-p2-ranked-locks-never-deadlock", () => {
		const operations: Record<string, Lock[]> = {
			mutateL: [Xl("space:l"), Xl("document:d1"), Xl("document:d2")],
			mutateM: [Xl("space:m"), Xl("document:d2"), Xl("document:d3")],
			attachD1L: [Xl("document:d1"), S("space:l")],
			attachD2M: [Xl("document:d2"), S("space:m")],
			detachAllD2: [Xl("document:d2"), S("space:m"), S("space:l")],
			recreateL: [Xl("space:l"), Xl("document:d1"), Xl("document:d2")],
			decideD2: [S("document:d2"), S("space:l"), S("space:m")],
			upgradeD1: [S("document:d1"), S("space:l"), Xl("document:d1")],
		};
		// Lifecycle (activation, policy publish) takes the barrier exclusively.
		const lifecycle: Record<string, Lock[]> = {
			activate: [Xl("tenant")],
			publish: [Xl("tenant"), Xl("space:l"), Xl("document:d2")],
		};
		const plans = (ranked: boolean) => [
			...Object.values(operations).map((p) =>
				ranked ? rankedPlan([S("tenant"), ...p]) : [S("tenant"), ...p],
			),
			...Object.values(lifecycle).map((p) => (ranked ? rankedPlan(p) : p)),
		];
		let naiveDeadlocks = 0;
		let pairs = 0;
		for (const a of plans(false))
			for (const b of plans(false)) if (canDeadlock(a, b)) naiveDeadlocks++;
		for (const a of plans(true))
			for (const b of plans(true)) {
				pairs++;
				expect(canDeadlock(a, b)).toBe(false);
			}
		expect(pairs).toBe(100);
		expect(naiveDeadlocks).toBeGreaterThan(0);
	});

	test("ssl-p2-lock-rank-uses-code-unit-order", () => {
		const plan = rankedPlan([
			Xl("space:a"),
			Xl("document:é"),
			Xl("space:B"),
			S("tenant"),
			Xl("document:z"),
		]);
		expect(plan.map((l) => l.resource)).toEqual([
			"tenant",
			"space:B",
			"space:a",
			"document:z",
			"document:é",
		]);
		expect(codeUnitCompare("space:B", "space:a")).toBeLessThan(0);
		// Locale order disagrees, so a peer ordering by locale inverts two rows of one class.
		expect("space:a".localeCompare("space:B")).toBeLessThan(0);
		const byLocale = [S("tenant"), Xl("space:a"), Xl("space:B")];
		expect(canDeadlock(byLocale, rankedPlan(byLocale))).toBe(true);
	});

	test("ssl-p2-split-transaction-attach-outlives-revoked-authority", () => {
		const w = fixture();
		grant(w, "owner", alice, "doc_manager", d);
		grant(w, "admin", alice, "space_admin", L);
		const snapshot = cloneWorld(w);
		expect(boundedAttach(snapshot, attachReq(alice, d, L, ["read"])).status).toBe("attached");
		// Authorized in one transaction, written in another: the revocation commits in between.
		mutateScope(w, T1, L, revokeRow("admin"), "bounded");
		attach(w, d, L, ["read"]);
		expect(w.links).toHaveLength(1);
		const fresh = fixture();
		grant(fresh, "owner", alice, "doc_manager", d);
		expect(boundedAttach(fresh, attachReq(alice, d, L, ["read"]))).toEqual({
			status: "refused",
			code: "NOT_FOUND",
		});
	});
});

// =============================================================================================
describe("proof obligation 3: independent link-mutation authorization", () => {
	test("ssl-p3-scope-side-only-attach-escalates", () => {
		const w = fixture();
		grant(w, "admin", mallory, "space_admin", L);
		expect(structuralDecision(w, req(mallory, "document:delete")).code).toBe("NOT_GRANTED");
		expect(naiveAttachScopeOnly(w, mallory, T1, d, L, 0).status).toBe("attached");
		const after = decided(boundedDecision(w, req(mallory, "document:delete")));
		expect(after.decision.code).toBe("ALLOWED");
		expect(after.provenance?.kind).toBe("link");

		const guarded = fixture();
		grant(guarded, "admin", mallory, "space_admin", L);
		expect(boundedAttach(guarded, attachReq(mallory, d, L, ["read"]))).toEqual({
			status: "refused",
			code: "NOT_FOUND",
		});
	});

	test("ssl-p3-mask-must-fit-actor-structural-authority", () => {
		const w = fixture();
		grant(w, "owner", owner, "doc_manager", d);
		grant(w, "admin", owner, "space_admin", L);
		expect(boundedAttach(w, attachReq(owner, d, L, ["read", "delete"]))).toEqual({
			status: "refused",
			code: "FORBIDDEN",
		});
		expect(boundedAttach(w, attachReq(owner, d, L, ["read", "update"])).status).toBe("attached");
	});

	test("ssl-p3-expiring-authority-cannot-store-permanent-link", () => {
		const build = () => {
			const w = fixture();
			grant(w, "owner", alice, "doc_manager", d, { expiresAt: 100 });
			grant(w, "admin", alice, "space_admin", L);
			grant(w, "reader", bob, "space_reader", L);
			return w;
		};
		// Checked at `now` only: alice's authority ends at 100, the link she stored does not.
		const nowOnly = build();
		expect(attachCheckedNowOnly(nowOnly, attachReq(alice, d, L, ["read"])).status).toBe("attached");
		expect(structuralDecision(nowOnly, req(alice, "document:link", 150)).code).toBe("NOT_GRANTED");
		expect(code(boundedDecision(nowOnly, req(bob, "document:read", 150)))).toBe("ALLOWED");

		const bounded = build();
		expect(boundedAttach(bounded, attachReq(alice, d, L, ["read"]))).toEqual({
			status: "refused",
			code: "FORBIDDEN",
		});
		expect(boundedAttach(bounded, attachReq(alice, d, L, ["read"], { expiresAt: 101 }))).toEqual({
			status: "refused",
			code: "FORBIDDEN",
		});
		expect(
			boundedAttach(bounded, attachReq(alice, d, L, ["read"], { expiresAt: 100 })).status,
		).toBe("attached");
		expect(code(boundedDecision(bounded, req(bob, "document:read", 99)))).toBe("ALLOWED");
		expect(code(boundedDecision(bounded, req(bob, "document:read", 100)))).toBe("NOT_GRANTED");
		expect(boundedWitness(bounded, req(bob, "document:read", 0)).validUntil).toBe(100);
	});

	test("ssl-p3-ceiling-over-current-members-is-outgrown", () => {
		// Rejected: check only the roles L's members hold at attach time. A later grant on L,
		// needing no authority over d, then reaches d with every action the role carries.
		const naive = fixture();
		grant(naive, "reader", bob, "space_reader", L);
		attach(naive, d, L, ["read", "update", "link", "delete"]);
		grant(naive, "late-admin", eve, "space_admin", L);
		expect(decided(boundedDecision(naive, req(eve, "document:delete"))).decision.code).toBe(
			"ALLOWED",
		);

		const masked = fixture();
		grant(masked, "reader", bob, "space_reader", L);
		attach(masked, d, L, ["read"]);
		grant(masked, "late-admin", eve, "space_admin", L);
		expect(decided(boundedDecision(masked, req(eve, "document:delete"))).decision.code).toBe(
			"NOT_GRANTED",
		);
		expect(decided(boundedDecision(masked, req(eve, "document:read"))).decision.code).toBe(
			"ALLOWED",
		);
	});

	test("ssl-p3-deny-is-never-masked", () => {
		const w = fixture();
		grant(w, "direct", bob, "doc_reader", d);
		grant(w, "blocked", bob, "space_blocked", L);
		attach(w, d, L, []);
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("EXPLICIT_DENY");
	});

	test("ssl-p3-link-derived-authority-cannot-relink", () => {
		const w = fixture();
		grant(w, "admin1", mallory, "space_admin", L);
		grant(w, "admin2", mallory, "space_admin", L2);
		attach(w, d, L, ["read", "update", "link", "delete"]);
		// Through the link channel mallory holds document:link on d (and may read it)...
		expect(decided(boundedDecision(w, req(mallory, "document:link"))).decision.code).toBe(
			"ALLOWED",
		);
		// ...but link authority is decided on the structural channel only.
		expect(boundedAttach(w, attachReq(mallory, d, L2, ["read"]))).toEqual({
			status: "refused",
			code: "FORBIDDEN",
		});
	});

	test("ssl-p3-refusals-do-not-disclose-existence-or-tenant", () => {
		const w = fixture();
		grant(w, "owner", owner, "doc_manager", d);
		const missing = ref("space", "missing");
		const disclosing = [missing, X, L].map((s) =>
			naiveAttachDisclosing(cloneWorld(w), owner, T1, d, s, 0),
		);
		expect(new Set(disclosing.map((o) => JSON.stringify(o))).size).toBe(3);
		const bounded = [missing, X, L].map((s) =>
			boundedAttach(cloneWorld(w), attachReq(owner, d, s, ["read"])),
		);
		expect(bounded).toEqual([
			{ status: "refused", code: "NOT_FOUND" },
			{ status: "refused", code: "NOT_FOUND" },
			{ status: "refused", code: "NOT_FOUND" },
		]);
	});

	test("ssl-p3-cross-tenant-link-refuses-whole-decision", () => {
		const w = fixture();
		grant(w, "direct", bob, "doc_reader", d);
		grant(w, "foreign", bob, "space_blocked", X);
		attach(w, d, X, ["read"], { tenant: T1, scopeTenant: T2 });
		expect(partialDecision(w, req(bob)).code).toBe("ALLOWED");
		expect(boundedDecision(w, req(bob))).toEqual({
			status: "unavailable",
			reason: "cross_tenant_link",
		});
	});

	test("ssl-p3-tenant-local-id-collision-stays-isolated", () => {
		// Both tenants hold a `space:l`; resources are keyed by (tenant, type, id).
		const w = world([
			{ ref: R, tenant: T1 },
			{ ref: P, tenant: T1, parent: R },
			{ ref: d, tenant: T1, parent: P },
			{ ref: L, tenant: T1 },
			{ ref: L, tenant: T2 },
		]);
		grant(w, "t2-reader", bob, "space_reader", L, { tenant: T2 });
		attach(w, d, L, ["read"], { tenant: T1 });
		expect(stored(w, T1, L)).not.toBe(stored(w, T2, L));
		expect(code(boundedDecision(w, req(bob)))).toBe("NOT_GRANTED");
		// Matching rows by `type:id` alone hands tenant 2's grant to tenant 1's document.
		expect(code(boundedDecision(w, req(bob), { tenantBlind: true }))).toBe("ALLOWED");
		// The authenticated tenant is part of every request: tenant 2 cannot name tenant 1's d.
		expect(boundedDecision(w, { ...req(bob), tenant: T2 })).toEqual({
			status: "unavailable",
			reason: "not_found",
		});
	});

	test("ssl-p3-foreign-structural-parent-is-unavailable", () => {
		const f = ref("document", "f");
		const w = world([
			{ ref: X, tenant: T2 },
			{ ref: f, tenant: T1, parent: X, parentTenant: T2 },
			{ ref: L, tenant: T1 },
		]);
		grant(w, "foreign-reader", bob, "space_reader", X);
		grant(w, "admin", alice, "space_admin", L);
		// An unvalidated chain follows the pointer into tenant 2 and binds its grant.
		const followed = naiveChain(w, T1, f);
		expect(followed.map((r) => r.tenant)).toEqual([T2]);
		expect(
			core.check({
				subject: bob,
				permission: "document:read",
				assignments: [
					{ subject: bob, role: "space_reader", scope: { resource: X, appliesTo: "descendants" } },
				],
				resource: trustedResource(
					f,
					followed.map((r) => r.ref),
				),
			}).code,
		).toBe("ALLOWED");
		expect(validatedChain(w, T1, f)).toEqual({ ok: false, reason: "foreign_parent" });
		expect(boundedDecision(w, req(bob, "document:read", 0, f))).toEqual({
			status: "unavailable",
			reason: "structure_invalid",
		});
		// The diagnostic never reaches the actor: link mutation sees an unreadable target.
		expect(boundedAttach(w, attachReq(alice, f, L, ["read"]))).toEqual({
			status: "refused",
			code: "NOT_FOUND",
		});
	});

	test("ssl-p3-linked-read-deny-hides-target-from-link-mutation", () => {
		const w = fixture();
		grant(w, "owner", alice, "doc_manager", d);
		grant(w, "blocked", alice, "space_blocked", L);
		grant(w, "admin", alice, "space_admin", L2);
		attach(w, d, L, ["read"]);
		// Structurally alice reads d and holds document:link; a linked deny forbids the read.
		expect(structurallyVisible(w, alice, T1, d, "document:read", 0)).toBe(true);
		expect(structuralDecision(w, req(alice, "document:link")).allowed).toBe(true);
		expect(code(boundedDecision(w, req(alice)))).toBe("EXPLICIT_DENY");
		expect(visible(w, alice, T1, d, "document:read", 0)).toBe(false);
		expect(boundedAttach(w, attachReq(alice, d, L2, ["read"]))).toEqual({
			status: "refused",
			code: "NOT_FOUND",
		});
	});

	test("ssl-p3-detach-widens-beyond-declared-universe", () => {
		const w = fixture();
		grant(w, "carol-direct", carol, "doc_reader", d);
		grant(w, "carol-blocked", carol, "space_blocked", L);
		grant(w, "owner", owner, "doc_manager", d);
		const { link } = attach(w, d, L, ["read"]);
		const before = cloneWorld(w);
		expect(decided(boundedDecision(w, req(carol))).decision.code).toBe("EXPLICIT_DENY");

		// The target side alone may not detach: it would lift a deny it has no authority over.
		const detachReq = { actor: owner, tenant: T1, linkId: link.id, now: 0 };
		expect(boundedDetach(w, detachReq)).toEqual({ status: "refused", code: "NOT_FOUND" });
		const after = cloneWorld(w);
		detach(after, link);
		expect(decided(boundedDecision(after, req(carol))).decision.code).toBe("ALLOWED");
		const preflight = { tenant: T1, permission: "document:read", target: d, now: 0 } as const;
		// A preflight over a declared universe that omits carol reports no widening at all.
		expect(universePreflight(before, after, [bob], preflight)).toEqual({
			status: "decided",
			widened: [],
		});
		expect(universePreflight(before, after, [bob, carol], preflight)).toEqual({
			status: "decided",
			widened: [carol],
		});

		grant(w, "owner-l", owner, "space_admin", L);
		expect(boundedDetach(w, detachReq)).toMatchObject({ status: "detached" });
	});

	test("ssl-p3-preflight-unavailable-is-not-no-widening", () => {
		const before = fixture();
		grant(before, "carol-direct", carol, "doc_reader", d);
		grant(before, "carol-blocked", carol, "space_blocked", L);
		attach(before, d, L, ["read"]);
		const after = cloneWorld(before);
		after.resources.delete(tkey(T1, L));
		const preflight = { tenant: T1, permission: "document:read", target: d, now: 0 } as const;
		expect(code(boundedDecision(after, req(carol)))).toBe("dangling_link");
		// Collapsing unavailable into "not allowed" reports no widening for a world it cannot read.
		expect(collapsingPreflight(before, after, [bob, carol], preflight)).toEqual([]);
		expect(universePreflight(before, after, [bob, carol], preflight)).toEqual({
			status: "unavailable",
		});
		// ...and an unavailable "before" world is unavailable too, never "everyone widened".
		expect(universePreflight(after, before, [carol], preflight)).toEqual({ status: "unavailable" });
	});

	test("ssl-p3-detach-must-cover-every-lifted-deny", () => {
		const w = fixture();
		grant(w, "doc-owner", alice, "doc_manager", d);
		grant(w, "l-admin", alice, "space_admin", L);
		grant(w, "eve-admin", eve, "space_admin", R);
		grant(w, "eve-no-delete", eve, "space_no_delete", L);
		const { link } = attach(w, d, L, ["read"]);
		// The deny is outside the read-only mask, yet the link carries it to d.
		expect(code(boundedDecision(w, req(eve, "document:delete")))).toBe("EXPLICIT_DENY");
		expect(liftedDenies(w, link)).toEqual(["delete"]);
		// alice holds both link permissions but not document:delete, which detaching would release.
		expect(structuralDecision(w, req(alice, "document:link")).allowed).toBe(true);
		expect(structuralDecision(w, req(alice, "document:delete")).allowed).toBe(false);
		const widened = cloneWorld(w);
		detach(widened, link);
		expect(code(boundedDecision(widened, req(eve, "document:delete")))).toBe("ALLOWED");
		expect(boundedDetach(w, { actor: alice, tenant: T1, linkId: link.id, now: 0 })).toEqual({
			status: "refused",
			code: "FORBIDDEN",
		});
		// An actor who structurally holds every released action may detach.
		grant(w, "owner-r", owner, "space_admin", R);
		grant(w, "owner-l", owner, "space_admin", L);
		expect(boundedDetach(w, { actor: owner, tenant: T1, linkId: link.id, now: 0 })).toMatchObject({
			status: "detached",
		});
	});

	test("ssl-p3-detach-resolves-stored-link-not-claimed-endpoints", () => {
		const build = () => {
			const w = fixture();
			grant(w, "carol-direct", carol, "doc_reader", d);
			grant(w, "carol-blocked", carol, "space_blocked", L);
			grant(w, "m-doc", mallory, "doc_manager", d);
			grant(w, "m-l2", mallory, "space_admin", L2);
			const { link } = attach(w, d, L, ["read"]);
			return { w, link };
		};
		// Rejected: authorize the claimed pair (d, l2), then delete the row by id: (d, l).
		const naive = build();
		expect(
			naiveDetachByClaimedEndpoints(
				naive.w,
				mallory,
				T1,
				{ id: naive.link.id, target: d, scope: L2 },
				0,
			),
		).toEqual({ status: "detached" });
		expect(naive.w.links).toHaveLength(0);
		expect(code(boundedDecision(naive.w, req(carol)))).toBe("ALLOWED");

		const bounded = build();
		const revision = targetRevision(bounded.w, T1, d);
		expect(
			boundedDetach(bounded.w, { actor: mallory, tenant: T1, linkId: bounded.link.id, now: 0 }),
		).toEqual({ status: "refused", code: "NOT_FOUND" });
		expect(
			boundedDetach(bounded.w, { actor: mallory, tenant: T2, linkId: bounded.link.id, now: 0 }),
		).toEqual({ status: "refused", code: "NOT_FOUND" });
		expect(bounded.w.links).toHaveLength(1);
		expect(targetRevision(bounded.w, T1, d)).toBe(revision);
		expect(code(boundedDecision(bounded.w, req(carol)))).toBe("EXPLICIT_DENY");
	});

	test("ssl-p3-type-stratification-refuses-scope-to-scope-links", () => {
		const w = fixture();
		grant(w, "admin", alice, "space_admin", R2);
		expect(boundedAttach(w, attachReq(alice, L, L2, ["read"]))).toEqual({
			status: "refused",
			code: "LINK_TYPE",
		});
	});

	test("ssl-p3-structure-only-inventory-misses-link-scope-allow", () => {
		const build = () => {
			const w = fixture();
			grant(w, "pre-existing", bob, "space_reader", L);
			grant(w, "doc-owner", alice, "doc_manager", d);
			grant(w, "linker", alice, "space_linker", L);
			beginBuilding(w, T1);
			return w;
		};
		// l has no structural children, so a structure-only inventory never reads it.
		const naive = build();
		const structureOnly = inventory(naive, T1, 0, { structureOnly: true });
		expect(structureOnly.blocking).toEqual([]);
		expect(activate(naive, structureOnly)).toEqual({ status: "active" });
		expect(boundedAttach(naive, attachReq(alice, d, L, ["read"])).status).toBe("attached");
		const reached = decided(boundedDecision(naive, req(bob)));
		expect(reached.decision.code).toBe("ALLOWED");
		expect(reached.provenance?.kind).toBe("link");

		const bounded = build();
		const inv = inventory(bounded, T1, 0);
		expect(inv.blocking).toEqual(["pre-existing"]);
		expect(activate(bounded, inv)).toEqual({ status: "refused", code: "REACHING_ALLOW" });
		expect(admitted(bounded, T1)).toBe(false);
		expect(boundedAttach(bounded, attachReq(alice, d, L, ["read"]))).toEqual({
			status: "refused",
			code: "UNAVAILABLE",
		});
	});

	test("ssl-p3-inventory-includes-expired-renewable-link-rows", () => {
		const w = fixture();
		const row = grant(w, "renewable", bob, "space_reader", L, { expiresAt: 50 });
		beginBuilding(w, T1);
		expect(inventory(w, T1, 100, { liveOnly: true }).blocking).toEqual([]);
		expect(inventory(w, T1, 100).blocking).toEqual(["renewable"]);
		// Renewal brings the row back without an insert; a live-only inventory approved nothing.
		delete row.expiresAt;
		row.version++;
		attach(w, d, L, ["read"]);
		expect(code(boundedDecision(w, req(bob, "document:read", 100)))).toBe("ALLOWED");
	});

	test("ssl-p3-generation-change-invalidates-inventory", () => {
		const w = fixture();
		grant(w, "doc-owner", alice, "doc_manager", d);
		grant(w, "linker", alice, "space_linker", L);
		grant(w, "linker-2", alice, "space_linker", L2);
		expect(admitted(w, T1)).toBe(true);
		beginBuilding(w, T1);
		const inv = inventory(w, T1, 0);
		expect(inv.blocking).toEqual([]);
		// A policy publish or custom-role change between inventory and activation.
		reconfigure(w);
		expect(activate(w, inv)).toEqual({ status: "refused", code: "STALE_INVENTORY" });
		expect(activate(w, inventory(w, T1, 0))).toEqual({ status: "active" });
		expect(boundedAttach(w, attachReq(alice, d, L, ["read"])).status).toBe("attached");
		// An active tenant is no longer admitted once the generation moves on.
		reconfigure(w);
		expect(admitted(w, T1)).toBe(false);
		expect(boundedAttach(w, attachReq(alice, d, L2, ["read"]))).toEqual({
			status: "refused",
			code: "UNAVAILABLE",
		});
	});
});

// =============================================================================================
describe("non-goals: no transitive links, no partial results", () => {
	test("ssl-ng-transitive-closure-is-unbounded", () => {
		const links = [
			{ from: d, to: L },
			{ from: L, to: L2 },
			{ from: L2, to: L },
		];
		expect(transitiveScopes(links, d, 1000, { visited: false }).exhausted).toBe(true);
		const visited = transitiveScopes(links, d, 1000, { visited: true });
		expect(visited.scopes.map(key)).toEqual(["space:l", "space:l2"]);
		// l2 reaches d although nobody linked d to l2. A bounded read examines d's own links only.
		const w = fixture();
		attach(w, d, L, ["read"]);
		grant(w, "l2", bob, "space_reader", L2);
		expect(decided(boundedDecision(w, req(bob))).channels).toHaveLength(2);
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("NOT_GRANTED");
	});

	test("ssl-ng-dangling-link-is-not-a-flat-fallback", () => {
		const w = fixture();
		grant(w, "direct", bob, "doc_reader", d);
		grant(w, "blocked", bob, "space_blocked", L);
		attach(w, d, L, ["read"]);
		expect(decided(boundedDecision(w, req(bob))).decision.code).toBe("EXPLICIT_DENY");
		w.resources.delete(tkey(T1, L));
		expect(partialDecision(w, req(bob)).code).toBe("ALLOWED");
		expect(boundedDecision(w, req(bob))).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
	});

	test("ssl-ng-today-core-is-unchanged: no-link explain() output is preserved whole", () => {
		const fresh = createAuthorizer(policy);
		const fields = (e: DecisionExplanation) => ({
			allowed: e.allowed,
			code: e.code,
			matched: e.matched,
			trace: e.trace,
			traceTruncated: e.traceTruncated,
		});
		const reader = {
			subject: bob,
			role: "doc_reader" as const,
			scope: { resource: d, appliesTo: "self" as const },
		};
		const blocked = {
			subject: bob,
			role: "space_blocked" as const,
			scope: { resource: P, appliesTo: "descendants" as const },
		};
		const allowWorld = fixture();
		grant(allowWorld, "reader", bob, "doc_reader", d);
		const denyWorld = fixture();
		grant(denyWorld, "reader", bob, "doc_reader", d);
		grant(denyWorld, "blocked", bob, "space_blocked", P);
		for (const [w, assignments, expected] of [
			[allowWorld, [reader], "ALLOWED"],
			[denyWorld, [reader, blocked], "EXPLICIT_DENY"],
		] as const) {
			const today = core.explain({
				subject: bob,
				permission: "document:read",
				assignments: [...assignments],
				resource: trustedResource(d, [P, R]),
			});
			expect(today.code).toBe(expected);
			expect(today.matched).toBeDefined();
			expect(Array.isArray(today.trace)).toBe(true);
			expect(typeof today.traceTruncated).toBe("boolean");
			// A fresh Core over the same policy explains identically, whole.
			expect(
				fresh.explain({
					subject: bob,
					permission: "document:read",
					assignments: [...assignments],
					resource: trustedResource(d, [P, R]),
				}),
			).toEqual(today);
			// The model's structural channel and the no-link composition reproduce it exactly.
			expect(structuralExplanation(w, req(bob))).toEqual(today);
			const composed = decided(boundedDecision(w, req(bob)));
			expect(composed.channels).toEqual([
				{ provenance: { kind: "structural" }, explanation: today },
			]);
			expect(
				fields({ ...composed.decision, trace: today.trace, traceTruncated: today.traceTruncated }),
			).toEqual(fields(today));
		}
		// Malformed ancestry (a chain that skips back to the target type) is refused identically.
		const malformed = {
			subject: bob,
			permission: "document:read" as const,
			assignments: [reader],
			resource: { ref: d, ancestors: [P, d], attributes: {} },
		};
		const refused = core.explain(malformed);
		expect(refused.allowed).toBe(false);
		expect(refused.code).toBe("RESOURCE_MISMATCH");
		expect(fields(fresh.explain(malformed))).toEqual(fields(refused));
		expect(fresh.explain(malformed)).toEqual(refused);
		expect(stored(fixture(), T1, d)?.parent).toEqual(P);
	});
});

// =============================================================================================
describe("corpus governance", () => {
	const repositoryRoot = join(import.meta.dir, "../../..");
	const source = readFileSync(import.meta.path, "utf8");
	const testIds = [...source.matchAll(/test\("(ssl-(?:p[123]|ng)-[a-z0-9-]+[a-z0-9])(?::|")/g)].map(
		(match) => match[1],
	);

	test("the corpus contains the expected 48 unique ssl-* counterexample cases", () => {
		const unique = new Set(testIds);
		expect(testIds.length).toBe(48);
		expect(unique.size).toBe(48);
	});

	test("the model is test-only: no source file and no package entry point reaches it", () => {
		const roots = [
			join(repositoryRoot, "src"),
			...readdirSync(join(repositoryRoot, "packages")).map((p) =>
				join(repositoryRoot, "packages", p, "src"),
			),
		];
		for (const root of roots) {
			if (!existsSync(root)) continue;
			for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
				if (!entry.isFile()) continue;
				expect(readFileSync(join(entry.parentPath, entry.name), "utf8")).not.toContain(
					"secondary-scope-links",
				);
			}
		}
		const manifest = readFileSync(join(import.meta.dir, "../package.json"), "utf8");
		expect(manifest).not.toContain("secondary-scope-links");
	});
});
