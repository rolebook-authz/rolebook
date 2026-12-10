/**
 * Logic tests for the grant service and outcome module over an in-process session. Locking and
 * isolation are NOT exercised here; the real PostgreSQL and SQLite store suites cover them.
 */
import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import { ConsistencyUnavailableError } from "../src/decision-metadata.js";
import { bindDecisionSession } from "../src/decision-store.js";
import type { DelegationTuple } from "../src/delegated-authority-types.js";
import { captureOutcomeProposal } from "../src/delegated-capture.js";
import {
	checkDelegated,
	evaluateDelegated,
	DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
} from "../src/delegated-check.js";
import { DelegatedExpiry } from "../src/delegated-expiry.js";
import {
	createDelegationGrantService,
	createInternalDelegationGrantService,
	revokeDelegationGrantOfAnyAudience,
	type DelegationAnchorResolver,
	type DelegationAuditEvent,
	type DelegationGrantSession,
	type DelegationGrantPageQuery,
} from "../src/delegated-grant-service.js";
import {
	createDelegationGrantModel,
	decodeDelegationGrantRow,
	encodeDelegationGrantRow,
	type DelegationGrantRow,
} from "../src/delegated-grants.js";
import {
	captureOutcomeIdentity,
	DelegatedOutcomeLostError,
	DelegatedOutcomeUnavailableError,
	effectDeadline,
	assertEmptyOutcomeProof,
	lookupDelegatedOutcome,
	prepareDelegatedOutcome,
	recordDelegatedReceipt,
	resolveDelegatedOutcome,
	type DelegatedOutcomeRow,
	type DelegatedOutcomeSession,
	type RestoreEpochGate,
} from "../src/delegated-outcome.js";
import { createDelegationFactRegistry } from "../src/delegation-fact-registry.js";
import * as sharingRoot from "../src/index.js";
import * as sharingInternalDelegation from "../src/internal/delegation.js";
import {
	strictDelegatedCheck,
	delegatedCheckWithTelemetry,
} from "../src/strict-delegated-check.js";
import { memoryGrantPage } from "./memory-grant-page.js";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		// Separate roles: the gate walks the WHOLE closure of any role that can match a tuple, so a
		// session-gated rule in the same role as the delegated allow would block it too.
		editor: { scope: "workspace", rules: [{ effect: "allow", permission: "document:update" }] },
		remover: {
			scope: "workspace",
			rules: [
				{
					effect: "deny",
					permission: "document:delete",
					where: { fact: "subject.session.mfa", operator: "exists", value: false },
				},
			],
		},
	},
});
const registry = createDelegationFactRegistry({
	version: "r1",
	entries: [{ prefix: "subject.session", class: "session" }],
});
const model = createDelegationGrantModel({
	delegableOperations: [
		{ profile: "managed.update", permission: "document:update" },
		{ profile: "managed.delete", permission: "document:delete" },
	],
});
const service = createInternalDelegationGrantService({ model, registry, receivingAudience: "aud" });
const alice: ResourceRef = { type: "user", id: "alice" };
const bob: ResourceRef = { type: "user", id: "bob" };
const carol: ResourceRef = { type: "agent", id: "carol" };
const T0 = 1_800_000_000_000;
const RW = { resourceWide: true, exact: [] };
const defaultIncarnations: Readonly<Record<string, string>> = {
	"workspace:w1": "inc-w1",
	"document:d1": "inc-d1",
	"document:d2": "inc-d2",
};
const resolveAnchorFor =
	(
		map: Readonly<Record<string, string | undefined>> = defaultIncarnations,
	): DelegationAnchorResolver =>
	async (resource) => {
		const id = map[`${resource.type}:${resource.id}`];
		return id === undefined ? undefined : { incarnationId: id };
	};
const resolveDefaultAnchor = resolveAnchorFor();
const bounds = (
	operations = [{ profile: "managed.update", permission: "document:update", fields: RW }],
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
	notBefore: T0,
	expiresAt: T0 + 3_600_000,
});
const tuple: DelegationTuple = {
	permission: "document:update",
	resource: { type: "document", id: "d1" },
	incarnationId: "inc-d1",
	ancestry: [{ type: "workspace", id: "w1", incarnationId: "inc-w1" }],
};

class MemorySession implements DelegationGrantSession {
	rows = new Map<string, DelegationGrantRow>();
	audit: DelegationAuditEvent[] = [];
	locks: [readonly string[], string][] = [];
	now = T0 + 10;
	async sealInstant() {
		return this.now;
	}
	async listGrants(page: DelegationGrantPageQuery) {
		return memoryGrantPage(this.rows.values(), page);
	}
	async readGrant(tenantId: string, id: string) {
		const row = this.rows.get(`${tenantId}/${id}`);
		return row ? { ...row } : undefined;
	}
	async lockGrants(tenantId: string, ids: readonly string[], mode: "share" | "update") {
		this.locks.push([ids, mode]);
		return ids.map((id) => {
			const row = this.rows.get(`${tenantId}/${id}`);
			return row ? { ...row } : undefined;
		});
	}
	async insertGrant(row: DelegationGrantRow) {
		this.rows.set(`${row.tenantId}/${row.id}`, row);
	}
	async updateGrant(row: DelegationGrantRow, expectedRevision: number) {
		const current = this.rows.get(`${row.tenantId}/${row.id}`);
		if (current?.revision !== expectedRevision) return false;
		this.rows.set(`${row.tenantId}/${row.id}`, row);
		return true;
	}
	async revokeSubtree(tenantId: string, grantId: string, at: number) {
		let count = 0;
		for (const [key, row] of this.rows)
			if (
				row.tenantId === tenantId &&
				row.revokedAt === null &&
				(row.id === grantId || row.parentId === grantId || row.rootId === grantId)
			) {
				this.rows.set(key, { ...row, revokedAt: at });
				count += 1;
			}
		return count;
	}
	async revokeDeeperThan(tenantId: string, rootId: string, depth: number, at: number) {
		let count = 0;
		for (const [key, row] of this.rows)
			if (
				row.tenantId === tenantId &&
				row.rootId === rootId &&
				row.depth > depth &&
				row.revokedAt === null
			) {
				this.rows.set(key, { ...row, revokedAt: at });
				count += 1;
			}
		return count;
	}
	async appendAudit(event: DelegationAuditEvent) {
		this.audit.push(event);
	}
}

const direct = { mode: "direct" } as const;
const eligibleAll = async () => true;

async function issueChain(session: MemorySession) {
	const top = await service.issueRoot({
		session,
		tenantId: "t1",
		trustedActor: alice,
		dispatch: direct,
		policy,
		eligible: eligibleAll,
		resolveAnchor: resolveDefaultAnchor,
		request: { delegate: bob, audience: "aud", bounds: bounds(), maxOnwardHops: 1 },
	});
	if (!top.ok) throw new Error(top.reason);
	const leaf = await service.issueChild({
		session,
		tenantId: "t1",
		trustedActor: bob,
		dispatch: direct,
		policy,
		eligible: eligibleAll,
		resolveAnchor: resolveDefaultAnchor,
		parentId: top.grant.id,
		request: { delegate: carol, bounds: bounds() },
	});
	if (!leaf.ok) throw new Error(leaf.reason);
	return { top: top.grant, leaf: leaf.grant };
}

test("grant inspection captures the page and refuses unrelated, out-of-order or corrupt storage results", async () => {
	const session = new MemorySession();
	await issueChain(session);
	const input = {
		session,
		tenantId: "t1",
		trustedActor: alice,
		dispatch: direct,
		request: { limit: 1 },
	};
	for (const request of [
		{ limit: 1, extra: true },
		{
			get limit() {
				throw new Error("getter");
			},
		},
		{ limit: 1, includeInactive: null },
		{ limit: 1, cursor: undefined },
	]) {
		expect(await service.listGrants({ ...input, request: request as never })).toMatchObject({
			ok: false,
			code: "INVALID_REQUEST",
		});
	}
	const page = await service.listGrants(input);
	expect(page.ok && page.grants.length).toBe(1);
	const row = [...session.rows.values()].find((grant) => grant.depth === 0);
	if (!row) throw new Error("Missing grant");
	for (const now of [-1, Number.MAX_SAFE_INTEGER + 1]) {
		session.now = now;
		expect(await service.listGrants(input)).toMatchObject({
			ok: false,
			code: "UNAVAILABLE",
			reason: "invalid_clock",
		});
	}
	session.now = T0 + 10;
	const ordered = ["a", "b", "c"].map((id) => ({ ...row, id, rootId: id }));
	for (const rows of [
		ordered,
		null,
		[{ ...row, audience: "other" }],
		[{ ...row, revokedAt: session.now }],
		[ordered[0], { ...ordered[1], bounds: "{}" }],
		[row, row],
		[{ ...row, tenantId: "other" }],
		[{ ...row, rootSubjectId: "other", issuerId: "other" }],
		[{ ...row, bounds: "{}" }],
	]) {
		session.listGrants = async () => rows as DelegationGrantRow[];
		expect(await service.listGrants(input)).toMatchObject({
			ok: false,
			code: "UNAVAILABLE",
			reason: "invalid_page",
		});
	}
	for (const unavailable of [undefined, true]) {
		Object.defineProperty(session, "listGrants", { configurable: true, value: unavailable });
		expect(await service.listGrants(input)).toMatchObject({
			ok: false,
			code: "UNAVAILABLE",
			reason: "listing_unavailable",
		});
	}
});

test("public grant inspection opens cursors across configured instances and key rotation", async () => {
	const session = new MemorySession();
	await issueChain(session);
	const oldKey = sharingRoot.generateListingCursorKey();
	const newKey = sharingRoot.generateListingCursorKey();
	const model = createDelegationGrantModel({
		delegableOperations: [{ profile: "check", permission: "document:read" }],
	});
	const inspector = (listingCursorKey: readonly string[], receivingAudience = "aud") =>
		createDelegationGrantService({ model, registry, receivingAudience, listingCursorKey });
	const input = {
		session,
		tenantId: "t1",
		trustedActor: alice,
		dispatch: direct,
		request: { limit: 1 },
	};
	expect(await inspector([oldKey], "other").listGrants(input)).toEqual({ ok: true, grants: [] });
	const first = await inspector([oldKey]).listGrants(input);
	if (!first.ok || !first.nextCursor) throw new Error("Missing first page");
	const next = { ...input, request: { limit: 1, cursor: first.nextCursor } };
	const last = await inspector([newKey, oldKey]).listGrants(next);
	expect(last.ok && last.grants.length).toBe(1);
	expect(last.ok && last.nextCursor).toBeUndefined();
	for (const other of [inspector([newKey]), inspector([oldKey], "other")])
		expect(await other.listGrants(next)).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
});

describe("row codec", () => {
	test("round-trips and rejects any non-canonical or tampered row", async () => {
		const session = new MemorySession();
		const { top } = await issueChain(session);
		const row = encodeDelegationGrantRow(top);
		expect(decodeDelegationGrantRow({ ...row })).toEqual(top);
		const bad: Record<string, unknown>[] = [
			{ ...row, extra: 1 },
			{ ...row, depth: 2 },
			{ ...row, maxOnwardHops: 3 },
			{ ...row, revision: 0 },
			{ ...row, parentId: "" },
			{ ...row, revokedAt: -1 },
			{ ...row, createdAt: 1.5 },
			{ ...row, audience: "" },
			{ ...row, issuerId: "" },
			{ ...row, bounds: "not json" },
			{ ...row, bounds: JSON.stringify({ ...JSON.parse(row.bounds), modes: ["write", "write"] }) },
			{ ...row, bounds: row.bounds.replace("{", "{ ") },
			{ ...row, bounds: JSON.stringify({ ...JSON.parse(row.bounds), modes: ["check"] }) },
			{ ...row, bounds: JSON.stringify({ ...JSON.parse(row.bounds), anchors: [{}] }) },
			{ ...row, bounds: JSON.stringify({ ...JSON.parse(row.bounds), extra: 1 }) },
			{ ...row, expiresAt: row.expiresAt + 1 },
		];
		for (const value of bad) expect(decodeDelegationGrantRow(value)).toBeUndefined();
		expect(decodeDelegationGrantRow(undefined)).toBeUndefined();
	});
});

describe("grant service", () => {
	test("issues root and child with redacted audit; never through delegated dispatch", async () => {
		const session = new MemorySession();
		const { top, leaf } = await issueChain(session);
		expect(session.audit.map((e) => [e.kind, e.grantId, e.actorId])).toEqual([
			["grant.issued", top.id, "alice"],
			["grant.issued", leaf.id, "bob"],
		]);
		expect(Object.keys(session.audit[0] ?? {}).sort()).toEqual([
			"actorId",
			"actorType",
			"eventId",
			"grantId",
			"kind",
			"occurredAt",
			"revision",
			"rootId",
			"tenantId",
		]);
		expect(session.locks).toEqual([[[top.id], "update"]]);
		const delegated = {
			mode: "delegated",
			representedSubject: alice,
			actor: bob,
			grantId: top.id,
			audience: "aud",
		};
		for (const dispatch of [delegated, { mode: "direct", extra: 1 }, null]) {
			const result = await service.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: dispatch as never,
				policy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: {},
			});
			expect(result.ok ? "" : `${result.code}:${result.reason}`).toBe("REFUSED:never_delegated");
			for (const write of [
				service.narrow({
					session,
					tenantId: "t1",
					trustedActor: alice,
					dispatch: dispatch as never,
					policy,
					grantId: top.id,
					expectedRevision: 1,
					request: {},
				}),
				service.revoke({
					session,
					tenantId: "t1",
					trustedActor: alice,
					dispatch: dispatch as never,
					grantId: top.id,
				}),
				service.issueChild({
					session,
					tenantId: "t1",
					trustedActor: bob,
					dispatch: dispatch as never,
					policy,
					eligible: eligibleAll,
					resolveAnchor: resolveDefaultAnchor,
					parentId: top.id,
					request: {},
				}),
			]) {
				const r = await write;
				expect(r.ok ? "" : r.code).toBe("REFUSED");
			}
		}
		const scope = await service.issueRoot({
			session,
			tenantId: "",
			trustedActor: alice,
			dispatch: direct,
			policy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			request: {},
		});
		expect(scope.ok ? "" : scope.code).toBe("INVALID_REQUEST");
	});
	test("issuance enforces eligibility (false refuses, anything else unavailable) and the fact gate", async () => {
		const session = new MemorySession();
		const request = { delegate: bob, audience: "aud", bounds: bounds(), maxOnwardHops: 0 };
		const base = {
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy,
			resolveAnchor: resolveDefaultAnchor,
			request,
		} as const;
		const code = async (eligible: () => Promise<boolean>) => {
			const r = await service.issueRoot({ ...base, eligible });
			return r.ok ? "ok" : r.code;
		};
		expect(await code(async () => false)).toBe("REFUSED");
		expect(await code(async () => "yes" as never)).toBe("UNAVAILABLE");
		expect(
			await code(async () => {
				throw new Error("down");
			}),
		).toBe("UNAVAILABLE");
		for (const [earliest, code] of [
			[session.now, "REFUSED"],
			[Number.POSITIVE_INFINITY, "UNAVAILABLE"],
		] as const) {
			expect(
				await service.issueRoot({ ...base, eligible: eligibleAll, expiry: { earliest } }),
			).toMatchObject({ ok: false, code });
		}
		const sessionGated = await service.issueRoot({
			...base,
			eligible: eligibleAll,
			request: {
				...request,
				bounds: bounds([{ profile: "managed.delete", permission: "document:delete", fields: RW }]),
			},
		});
		expect(sessionGated.ok ? "" : `${sessionGated.code}:${sessionGated.reason}`).toBe(
			"UNAVAILABLE:fact_gate",
		);
		expect(session.rows.size).toBe(0);
		const malformed = await service.issueRoot({
			...base,
			eligible: eligibleAll,
			request: { ...request, maxOnwardHops: 5 },
		});
		expect(malformed.ok ? "" : malformed.code).toBe("INVALID_REQUEST");
	});
	test("child issuance: unknown parent refused, corrupt chain unavailable, gate and eligibility enforced", async () => {
		const session = new MemorySession();
		const { top, leaf } = await issueChain(session);
		const child = (parentId: string, extra: Record<string, unknown> = {}) =>
			service.issueChild({
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch: direct,
				policy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				parentId,
				request: { delegate: { type: "agent", id: "erin" }, bounds: bounds() },
				...extra,
			});
		const codeOf = async (p: ReturnType<typeof child>) => {
			const r = await p;
			return r.ok ? "ok" : `${r.code}:${r.reason}`;
		};
		expect(await codeOf(child("missing"))).toBe("REFUSED:unknown");
		expect(await codeOf(child(""))).toBe("INVALID_REQUEST:malformed_request");
		expect(await codeOf(child(top.id, { tenantId: "t2" }))).toBe("REFUSED:unknown");
		expect(await codeOf(child(leaf.id, { trustedActor: carol }))).toBe("REFUSED:hops");
		expect(await codeOf(child(top.id, { eligible: async () => false }))).toBe(
			"REFUSED:eligibility",
		);
		expect(
			await codeOf(
				child(top.id, {
					request: {
						delegate: { type: "agent", id: "erin" },
						bounds: bounds([
							{ profile: "managed.delete", permission: "document:delete", fields: RW },
						]),
					},
				}),
			),
		).toBe("REFUSED:widening");
		session.rows.set(`t1/${top.id}`, { ...encodeDelegationGrantRow(top), bounds: "{}" });
		expect(await codeOf(child(leaf.id, { trustedActor: carol }))).toBe("UNAVAILABLE:corrupt_chain");
		session.rows.delete(`t1/${top.id}`);
		expect(await codeOf(child(leaf.id, { trustedActor: carol }))).toBe("UNAVAILABLE:corrupt_chain");
	});
	test("child gate: a policy change that makes the operation session-dependent blocks issuance", async () => {
		const session = new MemorySession();
		const { top } = await issueChain(session);
		const gated = definePolicy({
			resources: policy.resources,
			roles: {
				r: {
					scope: "workspace",
					rules: [
						{
							effect: "allow",
							permission: "document:update",
							where: { not: { fact: "subject.session.x", operator: "exists" } },
						},
					],
				},
			},
		});
		const r = await service.issueChild({
			session,
			tenantId: "t1",
			trustedActor: bob,
			dispatch: direct,
			policy: gated,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			parentId: top.id,
			request: { delegate: { type: "agent", id: "erin" }, bounds: bounds() },
		});
		expect(r.ok ? "" : `${r.code}:${r.reason}`).toBe("UNAVAILABLE:fact_gate");
	});
	test("narrowing increments revision; lowering hops cascades; stale revision conflicts", async () => {
		const session = new MemorySession();
		const { top, leaf } = await issueChain(session);
		const narrow = (request: unknown, expectedRevision = 1, grantId = top.id, actor = alice) =>
			service.narrow({
				session,
				tenantId: "t1",
				trustedActor: actor,
				dispatch: direct,
				policy,
				grantId,
				expectedRevision,
				request,
			});
		const lowered = await narrow({ maxOnwardHops: 0 });
		expect(lowered.ok && [lowered.grant.revision, lowered.revoked]).toEqual([2, 1]);
		expect(session.rows.get(`t1/${leaf.id}`)?.revokedAt).toBe(session.now);
		const stale = await narrow({ bounds: { ...bounds(), expiresAt: T0 + 60_000 } });
		expect(stale.ok ? "" : stale.code).toBe("CONFLICT");
		const shortened = await narrow({ bounds: { ...bounds(), expiresAt: T0 + 60_000 } }, 2);
		expect(shortened.ok && [shortened.grant.revision, shortened.revoked]).toEqual([3, 0]);
		expect(session.audit.filter((e) => e.kind === "grant.narrowed").map((e) => e.revision)).toEqual(
			[2, 3],
		);
		const childNarrow = await narrow(
			{ bounds: { ...bounds(), expiresAt: T0 + 30_000 } },
			1,
			leaf.id,
			bob,
		);
		expect(childNarrow.ok ? "" : childNarrow.reason).toBe("revoked");
		session.updateGrant = async () => false;
		const lost = await narrow({ bounds: { ...bounds(), expiresAt: T0 + 20_000 } }, 3);
		expect(lost.ok ? "" : lost.reason).toBe("lost_lock");
	});
	test("revocation cascades, is idempotent and limited to root subject or issuer", async () => {
		const session = new MemorySession();
		const { top, leaf } = await issueChain(session);
		const revoke = (grantId: string, actor: ResourceRef) =>
			service.revoke({ session, tenantId: "t1", trustedActor: actor, dispatch: direct, grantId });
		// An actor with no issuer/root-subject relation to the target is refused exactly like an
		// unknown id, before any FOR UPDATE lock is taken on the chain.
		const locksBefore = session.locks.length;
		const denied = await revoke(top.id, carol);
		expect(denied.ok ? "" : `${denied.code}:${denied.reason}`).toBe("REFUSED:unknown");
		const deniedNarrow = await service.narrow({
			session,
			tenantId: "t1",
			trustedActor: carol,
			dispatch: direct,
			policy,
			grantId: top.id,
			expectedRevision: 1,
			request: { maxOnwardHops: 0 },
		});
		expect(deniedNarrow.ok ? "" : `${deniedNarrow.code}:${deniedNarrow.reason}`).toBe(
			"REFUSED:unknown",
		);
		const deniedChild = await service.issueChild({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			parentId: top.id,
			request: { delegate: { type: "agent", id: "erin" }, bounds: bounds() },
		});
		expect(deniedChild.ok ? "" : `${deniedChild.code}:${deniedChild.reason}`).toBe(
			"REFUSED:unknown",
		);
		expect(session.locks.length).toBe(locksBefore);
		const done = await revoke(top.id, alice);
		expect(done.ok && done.revoked).toBe(2);
		expect(session.rows.get(`t1/${leaf.id}`)?.revokedAt).toBe(session.now);
		const again = await revoke(top.id, alice);
		expect(again.ok && [again.revoked, again.grant.revokedAt]).toEqual([0, session.now]);
		expect(session.audit.filter((e) => e.kind === "grant.revoked")).toHaveLength(1);
		const missing = await revoke("nope", alice);
		expect(missing.ok ? "" : missing.reason).toBe("unknown");
		// A corrupt chain is unavailable evidence, never an ordinary authority refusal.
		const fresh = new MemorySession();
		const chain = await issueChain(fresh);
		fresh.rows.set(`t1/${chain.leaf.id}`, {
			...encodeDelegationGrantRow(chain.leaf),
			issuerId: "mallory",
		});
		const corrupt = await service.revoke({
			session: fresh,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			grantId: chain.leaf.id,
		});
		expect(corrupt.ok ? "" : `${corrupt.code}:${corrupt.reason}`).toBe("UNAVAILABLE:corrupt_chain");
	});
	test("the four grant writes are bound to receivingAudience; trusted cleanup is not", async () => {
		const elsewhere = createInternalDelegationGrantService({
			model,
			registry,
			receivingAudience: "elsewhere",
		});
		const session = new MemorySession();
		const { top, leaf } = await issueChain(session);
		const answer = (result: {
			readonly ok: boolean;
			readonly code?: string;
			readonly reason?: string;
		}) => (result.ok ? "ok" : `${result.code}:${result.reason}`);
		const snapshot = () => JSON.stringify([[...session.rows], session.audit, session.locks]);
		const before = snapshot();
		// A root for another audience is refused, and nothing is stored.
		const foreignRoot = { delegate: bob, audience: "aud", bounds: bounds(), maxOnwardHops: 1 };
		const issue = { session, tenantId: "t1", trustedActor: alice, dispatch: direct, policy };
		const facts = { eligible: eligibleAll, resolveAnchor: resolveDefaultAnchor };
		expect(answer(await elsewhere.issueRoot({ ...issue, ...facts, request: foreignRoot }))).toBe(
			"REFUSED:audience",
		);
		// The related parties, at a service for another audience, are answered like strangers,
		// before any row lock: the delegate issuing a child, the issuer narrowing and revoking.
		expect(
			answer(
				await elsewhere.issueChild({
					...issue,
					...facts,
					trustedActor: bob,
					parentId: top.id,
					request: { delegate: carol, bounds: bounds() },
				}),
			),
		).toBe("REFUSED:unknown");
		expect(
			answer(
				await elsewhere.narrow({
					...issue,
					grantId: top.id,
					// A stale revision too: no CONFLICT discloses that the grant exists.
					expectedRevision: 7,
					request: { maxOnwardHops: 0 },
				}),
			),
		).toBe("REFUSED:unknown");
		for (const grantId of [top.id, leaf.id])
			expect(answer(await elsewhere.revoke({ ...issue, grantId }))).toBe("REFUSED:unknown");
		expect(snapshot()).toBe(before);
		// An audience that differs only once the rows are locked is corrupt evidence.
		const read = session.readGrant.bind(session);
		session.readGrant = async (tenantId, id) => {
			const row = await read(tenantId, id);
			return row ? { ...row, audience: "elsewhere" } : row;
		};
		expect(answer(await elsewhere.revoke({ ...issue, grantId: top.id }))).toBe(
			"UNAVAILABLE:corrupt_chain",
		);
		expect(
			answer(
				await elsewhere.issueChild({
					...issue,
					...facts,
					trustedActor: bob,
					parentId: top.id,
					request: { delegate: carol, bounds: bounds() },
				}),
			),
		).toBe("UNAVAILABLE:corrupt_chain");
		session.readGrant = read;
		// Trusted host cleanup revokes across audiences, with revoke's relation check and audit.
		const stranger = await revokeDelegationGrantOfAnyAudience(elsewhere, {
			...issue,
			trustedActor: carol,
			grantId: top.id,
		});
		expect(answer(stranger)).toBe("REFUSED:unknown");
		const cleaned = await revokeDelegationGrantOfAnyAudience(elsewhere, {
			...issue,
			grantId: top.id,
		});
		expect(cleaned.ok && cleaned.revoked).toBe(2);
		expect(session.audit.filter((event) => event.kind === "grant.revoked")).toHaveLength(1);
		await expect(
			revokeDelegationGrantOfAnyAudience({} as never, { ...issue, grantId: top.id }),
		).rejects.toThrow(TypeError);
		// The same through the public factory, the service an application builds.
		const publicElsewhere = createDelegationGrantService({
			model,
			registry,
			receivingAudience: "elsewhere",
			listingCursorKey: sharingRoot.generateListingCursorKey(),
		});
		const other = new MemorySession();
		const chain = await issueChain(other);
		const otherIssue = { ...issue, session: other };
		expect(answer(await publicElsewhere.revoke({ ...otherIssue, grantId: chain.top.id }))).toBe(
			"REFUSED:unknown",
		);
		const publicCleaned = await revokeDelegationGrantOfAnyAudience(publicElsewhere, {
			...otherIssue,
			grantId: chain.top.id,
		});
		expect(publicCleaned.ok && publicCleaned.revoked).toBe(2);
		expect(other.rows.get(`t1/${chain.leaf.id}`)?.revokedAt).toBe(other.now);
	});
	describe("chain discovery and locking", () => {
		const dispatch = (grantId: string, overrides: Record<string, unknown> = {}) => ({
			mode: "delegated",
			representedSubject: alice,
			actor: carol,
			grantId,
			audience: "aud",
			...overrides,
		});
		const discover = (
			session: MemorySession,
			d: unknown,
			actor: ResourceRef = carol,
			tenantId = "t1",
			profile: "managed.update" | "managed.delete" = "managed.update",
		) => service.discoverChain({ session, tenantId, trustedActor: actor, dispatch: d, profile });
		test("discovery refuses before dependent rows; lock re-validates at the start instant", async () => {
			const session = new MemorySession();
			const { top, leaf } = await issueChain(session);
			const discovered = await discover(session, dispatch(leaf.id));
			if (!discovered.ok) throw new Error(discovered.reason);
			const selection = discovered.selection;
			expect(selection.ids).toEqual([top.id, leaf.id]);
			expect(Object.isFrozen(selection) && Object.isFrozen(selection.dispatch)).toBe(true);
			for (const [d, actor, tenant] of [
				[dispatch("missing"), carol, "t1"],
				[dispatch(leaf.id), bob, "t1"],
				[dispatch(leaf.id, { representedSubject: bob }), carol, "t1"],
				[dispatch(leaf.id), carol, "t2"],
				[{ mode: "direct" }, carol, "t1"],
			] as const) {
				const r = await discover(session, d, actor, tenant);
				expect(r.ok ? "" : r.code).toBe("REFUSED");
			}
			const lock = (overrides: Record<string, unknown> = {}) =>
				service.lockChain({
					session,
					selection,
					tuples: [tuple],
					policy,
					resolveAnchor: resolveDefaultAnchor,
					...overrides,
				});
			const locked = await lock();
			expect(locked.ok && locked.startedAt).toBe(session.now);
			// The reachable rules read no facts; the gate's evidence is carried to the runtime anyway.
			expect(locked.ok && locked.facts).toEqual({
				classes: [],
				loaders: [],
				registryDigest: registry.digest,
			});
			expect(session.locks.at(-1)).toEqual([[top.id, leaf.id], "share"]);
			// Only a selection produced by discoverChain is accepted: a look-alike copy is refused.
			const forged = await lock({ selection: { ...selection } });
			expect(forged.ok ? "" : `${forged.code}:${forged.reason}`).toBe("REFUSED:malformed");
			// Rows come back in another order than the root-to-leaf ids: corrupt, not a refusal.
			const reorderedSession = Object.assign(
				Object.create(Object.getPrototypeOf(session)),
				session,
			) as MemorySession;
			reorderedSession.lockGrants = async (tenantId, ids, mode) =>
				(await session.lockGrants(tenantId, [...ids].reverse(), mode)).slice();
			const reordered = await service.lockChain({
				session: reorderedSession,
				selection,
				tuples: [tuple],
				policy,
				resolveAnchor: resolveDefaultAnchor,
			});
			expect(reordered.ok ? "" : reordered.code).toBe("UNAVAILABLE");
			const notDelegable = await discover(
				session,
				dispatch(leaf.id),
				carol,
				"t1",
				"managed.delete",
			);
			expect(notDelegable.ok ? "" : notDelegable.reason).toBe("profile");
			const wrongTuple = await lock({ tuples: [{ ...tuple, permission: "document:delete" }] });
			expect(wrongTuple.ok ? "" : wrongTuple.reason).toBe("operation_not_delegable");
			session.now = T0 + 3_600_000;
			const expired = await lock();
			expect(expired.ok ? "" : expired.reason).toBe("time");
			session.now = T0 + 10;
			const gated = definePolicy({
				resources: policy.resources,
				roles: {
					r: {
						scope: "workspace",
						rules: [
							{
								effect: "deny",
								permission: "document:update",
								where: { none: [{ fact: "subject.session.x", operator: "exists" }] },
							},
						],
					},
				},
			});
			const gate = await lock({ policy: gated });
			expect(gate.ok ? "" : `${gate.code}:${gate.reason}`).toBe("UNAVAILABLE:fact_gate");
			await service.revoke({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				grantId: top.id,
			});
			const revoked = await lock();
			expect(revoked.ok ? "" : revoked.reason).toBe("revoked");
		});
		test("the dispatch is captured once: a flipping getter or proxy cannot change discover vs lock", async () => {
			const session = new MemorySession();
			const { leaf } = await issueChain(session);
			let reads = 0;
			const flipping = {
				mode: "delegated",
				representedSubject: alice,
				actor: carol,
				audience: "aud",
				get grantId() {
					reads += 1;
					return reads === 1 ? leaf.id : "other";
				},
			};
			// Accessor properties are refused outright rather than read.
			const viaGetter = await discover(session, flipping);
			expect(viaGetter.ok ? "" : viaGetter.reason).toBe("malformed");
			expect(reads).toBe(0);
			const proxied = new Proxy(dispatch(leaf.id), {});
			const viaProxy = await discover(session, proxied);
			expect(viaProxy.ok ? "" : viaProxy.reason).toBe("malformed");
			const throwing = new Proxy(dispatch(leaf.id), {
				ownKeys() {
					throw new Error("trap");
				},
			});
			const viaThrow = await discover(session, throwing);
			expect(viaThrow.ok ? "" : viaThrow.reason).toBe("malformed");
			// After capture, mutating the caller's object changes nothing the lock step sees.
			const mutable = dispatch(leaf.id) as Record<string, unknown>;
			const discovered = await discover(session, mutable);
			if (!discovered.ok) throw new Error(discovered.reason);
			mutable.grantId = "other";
			mutable.actor = bob;
			const locked = await service.lockChain({
				session,
				selection: discovered.selection,
				tuples: [tuple],
				policy,
				resolveAnchor: resolveDefaultAnchor,
			});
			expect(locked.ok).toBe(true);
		});
	});
});

class MemoryOutcomes implements DelegatedOutcomeSession {
	rows = new Map<string, DelegatedOutcomeRow>();
	now = T0;
	async sealInstant() {
		return this.now;
	}
	async readOutcome(tenantId: string, key: string) {
		if (!this.rows.has(key)) return undefined;
		const row = this.rows.get(key);
		if (row !== null && typeof row === "object" && row.tenantId !== tenantId) return undefined;
		// A stored but undecodable value (including `null`) is returned as-is, never as "absent".
		return row !== null && typeof row === "object" ? { ...row } : row;
	}
	async isOutcomeSlotOccupiedByOtherTenant(tenantId: string, key: string) {
		const row = this.rows.get(key);
		return (
			row !== undefined && (row === null || typeof row !== "object" || row.tenantId !== tenantId)
		);
	}
	async insertOutcome(row: DelegatedOutcomeRow) {
		if (this.rows.has(row.lookupKey)) return false;
		this.rows.set(row.lookupKey, row);
		return true;
	}
}

describe("delegated outcomes", () => {
	const identity = {
		tenantId: "t1",
		idempotencyKey: "k1",
		actor: carol,
		representedSubject: alice,
		profile: "check",
	} as const;
	const gate: RestoreEpochGate = { epoch: "epoch-1", admitted: async () => true };
	const intent = { resource: { type: "document", id: "d1" }, payload: { title: "x" } };
	const witness = {
		schema: "rolebook/delegation-witness/v1",
		chain: [{ id: "g-root", incarnation: "i-1", revision: 1, expiresAt: T0 + 100 }],
		chainExpiresAt: T0 + 100,
	} as const;
	const handleFor = (overrides: Record<string, unknown> = {}) =>
		prepareDelegatedOutcome({ identity, intent, ...overrides } as Parameters<
			typeof prepareDelegatedOutcome
		>[0]);
	const lookup = (session: MemoryOutcomes, handle = handleFor(), g: RestoreEpochGate = gate) =>
		lookupDelegatedOutcome({ session, gate: g, handle });
	test("write engine binds durable facts, the full batch and paired decision to one attempt", async () => {
		const grants = Object.assign(new MemorySession(), {
			decisionEvents: {
				async append(event: import("@rolebook/core").DecisionEvent) {
					expect(event.subject).toEqual(alice);
				},
			},
		});
		const { leaf } = await issueChain(grants);
		const session = Object.assign(new MemoryOutcomes(), {
			now: grants.now,
			readProtectedSlot: async () => undefined,
			markRollbackOnly: () => {},
		});
		const attempts = sharingRoot.createDelegatedAttemptSealer({
			authority: { application: "app", environment: "prod", tenant: "t1", authoritySet: "main" },
			key: sharingRoot.generateListingCursorKey(),
			now: () => T0,
			source: {
				async admitLease({ authority }) {
					return {
						authority,
						restoreEpoch: "epoch-1",
						epochSequence: "1",
						generation: "0",
						observedAtMs: T0,
						expiresAtMs: T0 + 100,
					};
				},
			},
		});
		const scope = { tenantId: "t1", actor: carol };
		const dispatch = {
			mode: "delegated" as const,
			actor: carol,
			representedSubject: alice,
			audience: "aud",
			grantId: leaf.id,
		};
		for (const options of [
			{
				get dispatch() {
					throw new Error("unexpected getter");
				},
			},
			{ dispatch, attemptHandle: {} },
			{ dispatch, extra: true },
		]) {
			const result = sharingInternalDelegation.prepareWriteAttempt(
				attempts,
				scope,
				"epoch-1",
				"managed.update",
				"k1",
				intent,
				options as never,
			);
			await expect(result).rejects.toMatchObject({
				name: "DelegatedWriteError",
				attemptHandle: undefined,
			});
		}
		const attempt = await sharingInternalDelegation.prepareWriteAttempt(
			attempts,
			scope,
			"epoch-1",
			"managed.update",
			"k1",
			intent,
			{ dispatch },
		);
		const durablePolicy = definePolicy({
			resources: policy.resources,
			roles: {
				editor: {
					scope: "workspace",
					rules: [
						{
							effect: "allow",
							permission: "document:update",
							where: { fact: "context.region", operator: "equals", value: "west" },
						},
					],
				},
			},
		});
		const authority = {
			service: createDelegationGrantService({
				model,
				registry: createDelegationFactRegistry({
					version: "region",
					entries: [{ prefix: "context.region", class: "durableContext", loader: "region" }],
				}),
				receivingAudience: "aud",
			}),
			resolveAnchor: async (_tx: unknown, _tenant: string, ref: ResourceRef) =>
				resolveDefaultAnchor(ref),
			loadDurableContext: async () => ({ region: "west" }),
		};
		const write = await sharingInternalDelegation.beginWriteTransaction(
			{},
			authority,
			scope,
			attempt,
			session,
			async () => grants,
		);
		if (write.status !== "new") throw new Error("Missing admission");
		const root = { type: "workspace", id: "w1" };
		const resource = trustedResource(tuple.resource, [root], {});
		const parent = { resource: trustedResource(root, [], {}), incarnationId: "inc-w1" };
		const access = {
			authorizer: createAuthorizer(durablePolicy),
			policy: durablePolicy,
			resources: {
				document: {
					actions: { update: "document:update" },
					memberRoles: {},
					ownershipRole: "editor",
				},
			},
		} as unknown as import("../src/access.js").SharingAccess;
		expect(() =>
			sharingInternalDelegation.delegatedTargetPermission(access, "document", "unmapped"),
		).toThrow(sharingRoot.DelegatedWriteError);
		const permission = sharingInternalDelegation.delegatedTargetPermission(
			access,
			"document",
			"update",
		);
		const checks = sharingInternalDelegation.targetWriteChecks(resource, "inc-d1", permission, [
			undefined,
		]);
		expect(
			sharingInternalDelegation.targetWriteChecks(
				resource,
				"inc-d1",
				permission,
				[undefined],
				{ source: parent, destination: parent },
				{ sourceAction: "remove", destinationAction: "add" },
			),
		).toHaveLength(4);
		const structural = sharingInternalDelegation.structuralWriteDelegation({
			target: tuple.resource,
			delegates: [carol],
			targetAction: "update",
			move: true,
			async lock(tuples) {
				expect(tuples).toHaveLength(2);
				return { chainExpiresAt: T0 + 100 };
			},
		});
		await structural.lockChain({
			checks: [{ kind: "resource", at: tuple.resource, permission }],
			position: { oldChain: [root], newChain: [root] },
			policy: durablePolicy,
		} as unknown as Parameters<typeof structural.lockChain>[0]);
		const state = {
			resource,
			tenantId: "t1",
			sharingRevision: "1",
			ownership: { subject: bob },
			memberships: [],
		} as unknown as sharingRoot.SharingAccessSnapshot;
		const parties = [
			{
				principal: {
					eligible: true,
					tenantScope: root,
					subject: alice,
					assignments: [
						{
							subject: alice,
							role: "editor",
							scope: { resource: root, appliesTo: "descendants" as const },
						},
					],
				},
				state,
			},
			{ principal: { eligible: true, tenantScope: root, subject: carol, assignments: [] }, state },
		];
		const results = await sharingInternalDelegation.applyWriteBatch(
			[
				{
					policy: durablePolicy,
					checks,
					apply: async (context) => {
						write.assertEmpty();
						sharingInternalDelegation.authorizeWriteParties({
							access,
							parties,
							permission,
							fields: [undefined],
							context,
						});
						return 1;
					},
				},
			],
			write.lock,
		);
		expect(results).toEqual([1]);
		expect(
			await write.commit({
				receipt: { receiptId: "test" },
				resources: [tuple.resource],
				maxLifetimeMs: 50,
				seal: async () => new Date(grants.now).toISOString(),
				record: async (_, binding) => {
					expect(binding.profile).toBe("managed.update");
				},
			}),
		).toMatchObject({ receiptId: "test" });
	});
	test("the write chain lock uses its admitted transaction and rejects a superseded empty proof", async () => {
		const grants = new MemorySession();
		const { top, leaf } = await issueChain(grants);
		const session = Object.assign(new MemoryOutcomes(), {
			now: grants.now,
			readProtectedSlot: async () => undefined,
			markRollbackOnly: () => {},
		});
		const attempts = sharingRoot.createDelegatedAttemptSealer({
			authority: { application: "app", environment: "prod", tenant: "t1", authoritySet: "main" },
			key: sharingRoot.generateListingCursorKey(),
			now: () => T0,
			source: {
				async admitLease({ authority }) {
					return {
						authority,
						restoreEpoch: "epoch-1",
						epochSequence: "1",
						generation: "0",
						observedAtMs: T0,
						expiresAtMs: T0 + 100,
					};
				},
			},
		});
		const writeIdentity = { ...identity, profile: "managed.update" as const };
		const token = await attempts.issue(writeIdentity, intent);
		const opened = token && (await attempts.openForExecution(token, writeIdentity, intent));
		if (!opened) throw new Error("Missing attempt");
		const admission = await sharingInternalDelegation.beginDelegatedWrite({
			...opened,
			session,
			grantSession: async () => grants,
			service,
			dispatch: {
				mode: "delegated",
				actor: carol,
				representedSubject: alice,
				audience: "aud",
				grantId: leaf.id,
			},
		});
		if (admission.status !== "new") throw new Error("Expected new write");
		const checks = { policy, tuples: [tuple], resolveAnchor: resolveDefaultAnchor };
		expect(await admission.lockChain(checks)).toMatchObject({
			ok: true,
			representedSubject: alice,
			delegates: [bob, carol],
		});
		expect(grants.locks.at(-1)).toEqual([[top.id, leaf.id], "share"]);
		session.now = T0 + 100;
		await expect(admission.lockChain(checks)).rejects.toThrow("unavailable");
		session.now = grants.now;
		await lookupDelegatedOutcome({ ...opened, session });
		const count = grants.locks.length;
		await expect(admission.lockChain(checks)).rejects.toThrow("empty outcome lookup");
		expect(grants.locks.length).toBe(count);
	});

	/** The effect sequence: one handle, an empty lookup, then the receipt at seal. */
	const effect = async (
		session: MemoryOutcomes,
		overrides: {
			receipt?: unknown;
			startedAt?: number;
			deadline?: number;
			handle?: ReturnType<typeof handleFor>;
		} = {},
	) => {
		const handle = overrides.handle ?? handleFor();
		const found = await lookup(session, handle);
		if (found.status !== "none") return found;
		return recordDelegatedReceipt({
			session,
			gate,
			handle,
			proof: found.proof,
			receipt: overrides.receipt ?? {},
			witness,
			startedAt: overrides.startedAt ?? T0,
			deadline: overrides.deadline ?? T0 + 50,
		});
	};
	const resolve = (session: MemoryOutcomes, overrides: Record<string, unknown> = {}) =>
		resolveDelegatedOutcome({
			trustedActor: carol,
			identity,
			intent,
			gate,
			runFresh: (work) => work(session),
			eligible: async () => true,
			...overrides,
		});

	test("a receipt cannot carry a deadline past the witness's earliest chain expiry", async () => {
		const late = await effect(new MemoryOutcomes(), { deadline: witness.chainExpiresAt + 1 }).then(
			() => "sealed",
			(error: unknown) => (error as Error).name,
		);
		expect(late).toBe("DelegatedOutcomeUnavailableError");
		const atExpiry = await effect(new MemoryOutcomes(), { deadline: witness.chainExpiresAt });
		expect(atExpiry).toMatchObject({ sealedAt: T0 });
	});

	test("the receipt bound is derived from the witness chain, never its stated expiry alone", async () => {
		const seal = (w: unknown, deadline = T0 + 50) => {
			const session = new MemoryOutcomes();
			const handle = handleFor();
			return lookup(session, handle).then((found) =>
				found.status !== "none"
					? "found"
					: recordDelegatedReceipt({
							session,
							gate,
							handle,
							proof: found.proof,
							receipt: {},
							witness: w as never,
							startedAt: T0,
							deadline,
						}).then(
							() => "sealed",
							(error: unknown) => (error as Error).name,
						),
			);
		};
		const entry = (expiresAt: number, id = "g") => ({
			id,
			incarnation: "i",
			revision: 1,
			expiresAt,
		});
		const unavailable = "DelegatedOutcomeUnavailableError";
		// A stated expiry later than the chain's own earliest entry.
		expect(await seal({ ...witness, chain: [entry(T0 + 10)], chainExpiresAt: T0 + 100 })).toBe(
			unavailable,
		);
		// A stated expiry that disagrees with the entries fails even when the deadline is below both.
		expect(
			await seal({ ...witness, chain: [entry(T0 + 60)], chainExpiresAt: T0 + 100 }, T0 + 50),
		).toBe(unavailable);
		expect(
			await seal({ ...witness, chain: [entry(T0 + 60)], chainExpiresAt: T0 + 60 }, T0 + 50),
		).toBe("sealed");
		// An empty chain authorizes nothing.
		expect(await seal({ ...witness, chain: [], chainExpiresAt: T0 + 100 })).toBe(unavailable);
		// Null and array witnesses, and an entry without an expiry.
		expect(await seal(null)).toBe(unavailable);
		expect(await seal([])).toBe(unavailable);
		expect(await seal({ ...witness, chain: [{ id: "g" }] })).toBe(unavailable);
		// The earliest of several entries bounds the deadline.
		const two = {
			...witness,
			chain: [entry(T0 + 100, "g-root"), entry(T0 + 60, "g-child")],
			chainExpiresAt: T0 + 60,
		};
		expect(await seal(two, T0 + 60)).toBe("sealed");
		expect(await seal(two, T0 + 61)).toBe(unavailable);
	});

	test("identity capture validates and the key ignores everything volatile", () => {
		expect(captureOutcomeIdentity(identity).lookupKey).toMatch(/^sha256:/);
		expect(() => captureOutcomeIdentity({ ...identity, profile: "check2" as never })).toThrow(
			TypeError,
		);
		expect(() => captureOutcomeIdentity(null as never)).toThrow(TypeError);
		// Unknown members anywhere in the identity fail closed instead of being ignored.
		expect(() => captureOutcomeIdentity({ ...identity, extra: "x" } as never)).toThrow(TypeError);
		expect(() =>
			captureOutcomeIdentity({ ...identity, actor: { ...identity.actor, tenant: "t2" } } as never),
		).toThrow(TypeError);
		expect(() =>
			captureOutcomeIdentity({
				...identity,
				representedSubject: { ...identity.representedSubject, role: "owner" },
			} as never),
		).toThrow(TypeError);
		expect(() => handleFor({ intent: new Proxy({}, {}) })).toThrow(TypeError);
		expect(() =>
			handleFor({
				identity: {
					...identity,
					get tenantId() {
						return "t1";
					},
				},
			}),
		).toThrow(TypeError);
	});
	test("receipt then replay; another intent conflicts; void is terminal and replayed", async () => {
		const session = new MemoryOutcomes();
		expect((await lookup(session)).status).toBe("none");
		const sealed = await effect(session, { receipt: { version: "2" } });
		expect(sealed).toEqual({ sealedAt: T0 });
		expect(await lookup(session)).toEqual({
			status: "found",
			kind: "receipt",
			receipt: { version: "2" },
			recordedAt: T0,
		});
		expect(
			await lookup(session, handleFor({ intent: { ...intent, payload: { title: "y" } } })),
		).toEqual({ status: "conflict" });
		expect(await resolve(session)).toEqual({ status: "receipt", receipt: { version: "2" } });
		expect(await resolve(session, { intent: { other: true } })).toEqual({ status: "conflict" });
		const voidSession = new MemoryOutcomes();
		expect(await resolve(voidSession)).toEqual({ status: "void" });
		expect(await resolve(voidSession)).toEqual({ status: "void" });
		expect(await lookup(voidSession)).toMatchObject({ status: "found", kind: "void" });
	});
	test("one captured handle: intent mutation after lookup cannot change the recorded key or digest", async () => {
		const session = new MemoryOutcomes();
		const mutableIntent = { resource: { type: "document", id: "d1" }, payload: { title: "x" } };
		const handle = prepareDelegatedOutcome({ identity: { ...identity }, intent: mutableIntent });
		const empty = await lookupDelegatedOutcome({ session, gate, handle });
		if (empty.status !== "none") throw new Error("expected empty");
		mutableIntent.payload.title = "mutated";
		await recordDelegatedReceipt({
			session,
			gate,
			handle,
			proof: empty.proof,
			receipt: { ok: 1 },
			witness,
			startedAt: T0,
			deadline: T0 + 50,
		});
		// The original intent replays; the mutated one is a conflict under the SAME key.
		expect(await lookup(session)).toMatchObject({ status: "found", kind: "receipt" });
		expect(await lookup(session, handleFor({ intent: mutableIntent }))).toEqual({
			status: "conflict",
		});
		// Recording needs this handle's own empty lookup; a fresh or reused handle is refused.
		const fresh = new MemoryOutcomes();
		const unlooked = handleFor();
		await expect(
			recordDelegatedReceipt({
				session: fresh,
				gate,
				handle: unlooked,
				proof: empty.proof,
				receipt: {},
				witness,
				startedAt: T0,
				deadline: T0 + 50,
			}),
		).rejects.toThrow(TypeError);
		await expect(
			recordDelegatedReceipt({
				session: fresh,
				gate,
				handle,
				proof: empty.proof,
				receipt: {},
				witness,
				startedAt: T0,
				deadline: T0 + 50,
			}),
		).rejects.toThrow(TypeError);
		await expect(
			recordDelegatedReceipt({
				session: fresh,
				gate,
				handle: { ...handle },
				proof: empty.proof,
				receipt: {},
				witness,
				startedAt: T0,
				deadline: T0 + 50,
			}),
		).rejects.toThrow(TypeError);
		expect(fresh.rows.size).toBe(0);
	});
	test("a void recorded first makes the effect lose its row", async () => {
		const session = new MemoryOutcomes();
		const handle = handleFor();
		const empty = await lookup(session, handle);
		if (empty.status !== "none") throw new Error("expected empty");
		expect(await resolve(session)).toEqual({ status: "void" });
		await expect(
			recordDelegatedReceipt({
				session,
				gate,
				handle,
				proof: empty.proof,
				receipt: {},
				witness,
				startedAt: T0,
				deadline: T0 + 50,
			}),
		).rejects.toBeInstanceOf(DelegatedOutcomeLostError);
	});
	test("seal window: startedAt <= sealedAt < deadline; a regressed seal clock is unavailable", async () => {
		expect(effectDeadline(T0, 5_000, witness)).toBe(T0 + 100);
		expect(effectDeadline(T0, 50, witness)).toBe(T0 + 50);
		expect(() => effectDeadline(T0, 0, witness)).toThrow(DelegatedOutcomeUnavailableError);
		expect(() => effectDeadline(Number.NaN, 5, witness)).toThrow(DelegatedOutcomeUnavailableError);
		const late = new MemoryOutcomes();
		late.now = T0 + 50;
		await expect(effect(late)).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
		// The seal clock reads BELOW the attempt's start instant: refused even though < deadline.
		const regressed = new MemoryOutcomes();
		regressed.now = T0 - 1;
		await expect(effect(regressed, { startedAt: T0 })).rejects.toBeInstanceOf(
			DelegatedOutcomeUnavailableError,
		);
		const inverted = new MemoryOutcomes();
		await expect(effect(inverted, { startedAt: T0, deadline: T0 })).rejects.toBeInstanceOf(
			DelegatedOutcomeUnavailableError,
		);
		for (const s of [late, regressed, inverted]) expect(s.rows.size).toBe(0);
	});
	test("restore epoch admission precedes every lookup, replay and insert", async () => {
		const session = new MemoryOutcomes();
		await effect(session);
		for (const bad of [
			{ epoch: "epoch-1", admitted: async () => false },
			{ epoch: "epoch-1", admitted: async () => "true" as never },
			{
				epoch: "epoch-1",
				admitted: async () => {
					throw new Error("x");
				},
			},
			{ epoch: "", admitted: async () => true },
		]) {
			await expect(lookup(session, handleFor(), bad)).rejects.toBeInstanceOf(
				DelegatedOutcomeUnavailableError,
			);
			expect(await resolve(session, { gate: bad })).toEqual({ status: "unavailable" });
		}
		// A row written under another (restored) epoch is never replayed or voided over.
		const restored = { epoch: "epoch-2", admitted: async () => true };
		await expect(lookup(session, handleFor(), restored)).rejects.toBeInstanceOf(
			DelegatedOutcomeUnavailableError,
		);
		expect(await resolve(session, { gate: restored })).toEqual({ status: "unavailable" });
		// The epoch is read once: a gate whose epoch flips after admission cannot stamp another.
		let epochReads = 0;
		const flipping = {
			get epoch() {
				epochReads += 1;
				return epochReads === 1 ? "epoch-9" : "epoch-1";
			},
			admitted: async () => true,
		};
		const fresh = new MemoryOutcomes();
		const handle = handleFor();
		const empty = await lookupDelegatedOutcome({ session: fresh, gate: gate, handle });
		if (empty.status !== "none") throw new Error("expected empty");
		await recordDelegatedReceipt({
			session: fresh,
			gate: flipping,
			handle,
			proof: empty.proof,
			receipt: {},
			witness,
			startedAt: T0,
			deadline: T0 + 50,
		});
		expect([...fresh.rows.values()].map((row) => row.authorityEpoch)).toEqual(["epoch-9"]);
		expect(epochReads).toBe(1);
	});
	test("cross-identity and ineligible callers get unknown; corrupt rows are unavailable", async () => {
		const session = new MemoryOutcomes();
		expect(await resolve(session, { trustedActor: bob })).toEqual({ status: "unknown" });
		expect(await resolve(session, { trustedActor: null })).toEqual({ status: "unknown" });
		expect(await resolve(session, { identity: { ...identity, tenantId: "" } })).toEqual({
			status: "unknown",
		});
		expect(await resolve(session, { eligible: async () => false })).toEqual({ status: "unknown" });
		expect(session.rows.size).toBe(0);
		await effect(session);
		const key = captureOutcomeIdentity(identity).lookupKey;
		const good = session.rows.get(key) as DelegatedOutcomeRow;
		for (const corrupt of [
			{ ...good, actorId: "mallory" },
			{ ...good, attempt: 1 },
			{ ...good, receipt: "{" },
			{ ...good, witness: null },
			{ ...good, kind: "maybe" },
			{ ...good, kind: "void" },
			{ ...good, recordedAt: -1 },
			null,
		]) {
			session.rows.set(key, corrupt as DelegatedOutcomeRow);
			await expect(lookup(session)).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
			expect(await resolve(session)).toEqual({ status: "unavailable" });
		}
	});
	test("a void loser re-reads the winner; a vanished winner is unavailable; bad clock unavailable", async () => {
		const winner = new MemoryOutcomes();
		await effect(winner, { receipt: { won: true } });
		const racing = new MemoryOutcomes();
		let reads = 0;
		racing.readOutcome = async (tenantId, key) =>
			reads++ === 0 ? undefined : winner.readOutcome(tenantId, key);
		racing.insertOutcome = async () => false;
		expect(await resolve(racing)).toEqual({ status: "receipt", receipt: { won: true } });
		const vanished = new MemoryOutcomes();
		vanished.insertOutcome = async () => false;
		expect(await resolve(vanished)).toEqual({ status: "unavailable" });
		const clock = new MemoryOutcomes();
		clock.now = Number.NaN;
		expect(await resolve(clock)).toEqual({ status: "unavailable" });
	});
	describe("O2: the empty-outcome proof is consumable and bound to one attempt/session", () => {
		const record = (
			session: MemoryOutcomes,
			handle: ReturnType<typeof handleFor>,
			proof: unknown,
		) =>
			recordDelegatedReceipt({
				session,
				gate,
				handle,
				proof: proof as never,
				receipt: {},
				witness,
				startedAt: T0,
				deadline: T0 + 50,
			});
		const emptyProof = async (session: MemoryOutcomes, handle: ReturnType<typeof handleFor>) => {
			const found = await lookup(session, handle);
			if (found.status !== "none") throw new Error(`expected empty, got ${found.status}`);
			return found.proof;
		};
		test("same handle, rolled-back attempt then retry: the old proof is rejected on the new session", async () => {
			const store = new Map<string, DelegatedOutcomeRow>();
			const attempt = () => {
				const session = new MemoryOutcomes();
				session.rows = store;
				return session;
			};
			const handle = handleFor();
			const first = attempt();
			const oldProof = await emptyProof(first, handle);
			// Attempt 1 rolls back (nothing written). Attempt 2 is a new session object.
			const second = attempt();
			expect(() => assertEmptyOutcomeProof({ session: second, handle, proof: oldProof })).toThrow(
				TypeError,
			);
			await expect(record(second, handle, oldProof)).rejects.toThrow(TypeError);
			expect(store.size).toBe(0);
			// Only attempt 2's own empty lookup authorizes work and sealing.
			const newProof = await emptyProof(second, handle);
			expect(() =>
				assertEmptyOutcomeProof({ session: second, handle, proof: newProof }),
			).not.toThrow();
			await record(second, handle, newProof);
			expect(store.size).toBe(1);
			// Consumed: it cannot authorize a second record or more protected work.
			expect(() => assertEmptyOutcomeProof({ session: second, handle, proof: newProof })).toThrow(
				TypeError,
			);
			await expect(record(second, handle, newProof)).rejects.toThrow(TypeError);
		});
		test("a throwing lookup after a prior empty one leaves no usable proof", async () => {
			const session = new MemoryOutcomes();
			const handle = handleFor();
			const proof = await emptyProof(session, handle);
			const failing = {
				epoch: "epoch-1",
				admitted: async () => {
					throw new Error("gate down");
				},
			};
			await expect(
				lookupDelegatedOutcome({ session, gate: failing, handle }),
			).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
			expect(() => assertEmptyOutcomeProof({ session, handle, proof })).toThrow(TypeError);
			await expect(record(session, handle, proof)).rejects.toThrow(TypeError);
			session.readOutcome = async () => {
				throw new Error("read failed");
			};
			const again = new MemoryOutcomes();
			const proof2 = await emptyProof(again, handle);
			again.readOutcome = async () => {
				throw new Error("read failed");
			};
			await expect(lookup(again, handle)).rejects.toThrow("read failed");
			expect(() => assertEmptyOutcomeProof({ session: again, handle, proof: proof2 })).toThrow(
				TypeError,
			);
			expect(session.rows.size + again.rows.size).toBe(0);
		});
		test("an intervening committed void: the retry finds the void and the stale proof cannot record", async () => {
			const store = new Map<string, DelegatedOutcomeRow>();
			const first = new MemoryOutcomes();
			first.rows = store;
			const handle = handleFor();
			const stale = await emptyProof(first, handle);
			// Between attempts the resolver commits a terminal void.
			const resolver = new MemoryOutcomes();
			resolver.rows = store;
			expect(await resolve(resolver)).toEqual({ status: "void" });
			const retry = new MemoryOutcomes();
			retry.rows = store;
			// Without a fresh lookup the stale proof is rejected before protected work ...
			expect(() => assertEmptyOutcomeProof({ session: retry, handle, proof: stale })).toThrow(
				TypeError,
			);
			// ... and the fresh lookup reports the terminal void, minting no proof.
			expect(await lookup(retry, handle)).toMatchObject({ status: "found", kind: "void" });
			expect(() => assertEmptyOutcomeProof({ session: first, handle, proof: stale })).toThrow(
				TypeError,
			);
			await expect(record(first, handle, stale)).rejects.toThrow(TypeError);
			expect([...store.values()].map((row) => row.kind)).toEqual(["void"]);
		});
		test("a proof is bound to its handle and cannot be forged", async () => {
			const session = new MemoryOutcomes();
			const a = handleFor();
			const b = handleFor({ identity: { ...identity, idempotencyKey: "k2" } });
			const proofA = await emptyProof(session, a);
			await emptyProof(session, b);
			await expect(record(session, b, proofA)).rejects.toThrow(TypeError);
			await expect(
				record(session, a, { kind: "rolebook/delegated-empty-outcome-proof/v1" }),
			).rejects.toThrow(TypeError);
			expect(session.rows.size).toBe(0);
		});
	});

	describe("review preconditions: replay witness-deadline verification and foreign slot collision", () => {
		test("replay fails closed when a stored receipt deadline exceeds its decoded witness or recordedAt >= effectDeadline", async () => {
			const session = new MemoryOutcomes();
			await effect(session, { receipt: { ok: true }, deadline: T0 + 50 });
			const key = captureOutcomeIdentity(identity).lookupKey;
			const good = session.rows.get(key) as DelegatedOutcomeRow;
			const badRows: DelegatedOutcomeRow[] = [
				{ ...good, intentDigest: "damaged" },
				// Deadline past the witness chain's earliest expiry.
				{ ...good, effectDeadline: witness.chainExpiresAt + 1 },
				// Witness chain disagrees with stated chainExpiresAt.
				{
					...good,
					witness: JSON.stringify({
						...witness,
						chain: [{ id: "g-root", incarnation: "i-1", revision: 1, expiresAt: T0 + 10 }],
					}),
				},
				// Empty chain in stored witness.
				{ ...good, witness: JSON.stringify({ ...witness, chain: [] }) },
				// recordedAt at or past effectDeadline.
				{ ...good, recordedAt: T0 + 50 },
			];
			for (const bad of badRows) {
				session.rows.set(key, bad);
				await expect(lookup(session)).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
				expect(await resolve(session)).toEqual({ status: "unavailable" });
			}
		});

		test("a lookup key occupied under another tenant fails closed before protected work runs", async () => {
			const session = new MemoryOutcomes();
			const handle = handleFor();
			// Plant a row under the exact lookup key belonging to a different tenant.
			session.rows.set(handle.identity.lookupKey, {
				lookupKey: handle.identity.lookupKey,
				attempt: 0,
				tenantId: "t-other",
				actorType: carol.type,
				actorId: carol.id,
				subjectType: alice.type,
				subjectId: alice.id,
				mode: "delegated",
				profile: "check",
				intentDigest: handle.intentDigest,
				kind: "void",
				authorityEpoch: gate.epoch,
				receipt: null,
				witness: null,
				effectDeadline: null,
				recordedAt: T0,
			});
			// Direct tenant-scoped read returns nothing (never leaks foreign row).
			expect(await session.readOutcome("t1", handle.identity.lookupKey)).toBeUndefined();
			// Lookup and resolve fail closed BEFORE minting a proof or running protected work.
			await expect(lookup(session, handle)).rejects.toBeInstanceOf(
				DelegatedOutcomeUnavailableError,
			);
			expect(await resolve(session)).toEqual({ status: "unavailable" });
			// Non-boolean or throwing occupancy check also fails closed.
			const broken = new MemoryOutcomes();
			broken.isOutcomeSlotOccupiedByOtherTenant = async () => "no" as never;
			await expect(lookup(broken, handle)).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
			broken.isOutcomeSlotOccupiedByOtherTenant = async () => {
				throw new Error("db error");
			};
			await expect(lookup(broken, handle)).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
		});
	});
});

describe("I-4 and I-2: trusted receivingAudience and checkDelegated", () => {
	const checkPolicy = definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			document: { parent: "workspace", actions: ["read", "update", "delete"] },
		},
		roles: {
			reader: {
				scope: "workspace",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			regional_reader: {
				scope: "workspace",
				rules: [
					{
						effect: "allow",
						permission: "document:read",
						where: { fact: "context.durable.region", operator: "equals", value: "eu" },
					},
				],
			},
			blocked: {
				scope: "workspace",
				rules: [{ effect: "deny", permission: "document:read" }],
			},
			session_gated: {
				scope: "workspace",
				rules: [
					{
						effect: "deny",
						permission: "document:delete",
						where: { fact: "subject.session.mfa", operator: "exists", value: false },
					},
				],
			},
		},
	});
	const checkRegistry = createDelegationFactRegistry({
		version: "check-r1",
		entries: [
			{ prefix: "subject.session", class: "session" },
			{ prefix: "context.durable.region", class: "durableContext", loader: "tenant-region" },
		],
	});
	const checkModel = createDelegationGrantModel({
		delegableOperations: [
			{ profile: "check", permission: "document:read" },
			{ profile: "check", permission: "document:update" },
			{ profile: "check", permission: "document:delete" },
		],
	});
	const checkService = createDelegationGrantService({
		model: checkModel,
		registry: checkRegistry,
		receivingAudience: "docs-api",
	});
	const checkBounds = (permission = "document:read") => ({
		operations: [{ profile: "check", permission, fields: RW }],
		modes: ["check"],
		anchors: [
			{
				resource: { type: "workspace", id: "w1" },
				incarnationId: "inc-w1",
				appliesTo: "descendants",
			},
		],
		notBefore: T0,
		expiresAt: T0 + 3_600_000,
	});
	const docResource = trustedResource(
		{ type: "document", id: "d1" },
		[{ type: "workspace", id: "w1" }],
		{},
	);
	const checkTuple: DelegationTuple = {
		permission: "document:read",
		resource: { type: "document", id: "d1" },
		incarnationId: "inc-d1",
		ancestry: [{ type: "workspace", id: "w1", incarnationId: "inc-w1" }],
	};
	const wsScope = { resource: { type: "workspace", id: "w1" }, appliesTo: "descendants" as const };

	test("strict entry points commit refusals and roll back audit or commit failures", async () => {
		let failAppend = false,
			failCommit = false,
			rollback = false;
		const captured: import("@rolebook/core").DecisionEvent[] = [];
		const session = Object.assign(new MemorySession(), {
			decisionEvents: {
				async append(event: import("@rolebook/core").DecisionEvent) {
					if (failAppend) throw new Error("storage offline");
					captured.push(event);
				},
			},
		});
		bindDecisionSession(session, session.decisionEvents, () => {
			rollback = true;
		});
		const adapter = {
			checkDelegatedStrict: strictDelegatedCheck<null>(
				async (run) => {
					const result = await run(null);
					if (failCommit || rollback) throw new Error("rolled back");
					return result;
				},
				async () => session,
			),
		};
		const load = () => ({
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: async () => true,
			resolveAnchor: resolveDefaultAnchor,
			loadPartyBinding: async () => undefined,
		});
		let committed = false;
		const telemetryCheck = delegatedCheckWithTelemetry<null>(
			async (run) => {
				const result = await run(null);
				committed = true;
				return result;
			},
			async () => session,
		);
		const observed: boolean[] = [];
		const result = await telemetryCheck(() => ({ ...load(), service: checkService }), {
			append() {
				observed.push(committed);
				throw new Error("offline");
			},
		});
		expect(result.code).toBe("REFUSED");
		expect(observed).toEqual([true]);
		for (const grants of [checkService, service]) {
			expect((await grants.checkStrict(adapter, load)).code).toBe("REFUSED");
		}
		const lostCommit = {
			checkDelegatedStrict: strictDelegatedCheck<null>(
				async (run) => {
					await run(null);
					return new Promise(() => {});
				},
				async () => session,
			),
		};
		expect((await checkService.checkStrict(lostCommit, load, { deadlineMs: 10 })).code).toBe(
			"UNAVAILABLE",
		);
		expect(captured.map((e) => e.code)).toEqual(["REFUSED", "REFUSED", "REFUSED"]);
		const acknowledged = {
			checkDelegatedStrict: strictDelegatedCheck<null>(
				async (run) => {
					const result = await run(null);
					Bun.sleepSync(55);
					return result;
				},
				async () => session,
			),
		};
		expect((await checkService.checkStrict(acknowledged, load, { deadlineMs: 50 })).code).toBe(
			"REFUSED",
		);
		failCommit = true;
		for (const onInternalError of [
			() => {
				throw Error("report");
			},
			async () => {
				throw Error("report");
			},
		]) {
			expect(await checkService.checkStrict(adapter, load, { onInternalError })).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});
		}
		await Bun.sleep(0);
		expect((await checkService.checkStrict(adapter, load)).code).toBe("UNAVAILABLE");
		failCommit = false;
		failAppend = true;
		expect((await checkService.checkStrict(adapter, load)).code).toBe("UNAVAILABLE");
		expect(rollback).toBe(true);
		bindDecisionSession(session, session.decisionEvents, () => {
			throw new TypeError("Expected a transaction created by withSerializableRetry");
		});
		expect((await checkService.checkStrict(adapter, load)).code).toBe("UNAVAILABLE");
		expect(
			(
				await checkDelegated({
					...load(),
					service: checkService,
					session,
					decisionAudit: { mode: "strict", session: session.decisionEvents },
				})
			).code,
		).toBe("UNAVAILABLE");
		expect(
			(
				await checkService.checkStrict(
					adapter,
					async () => {
						await Bun.sleep(15);
						return load();
					},
					{ deadlineMs: 5 },
				)
			).code,
		).toBe("UNAVAILABLE");
	});

	test("createDelegationGrantService rejects missing or invalid receivingAudience", () => {
		expect(() =>
			createDelegationGrantService({
				model: checkModel,
				registry: checkRegistry,
				receivingAudience: "",
			}),
		).toThrow(TypeError);
		expect(() => createDelegationGrantService(null as never)).toThrow(TypeError);
	});

	test("I-4: service refuses a grant issued for another audience even when dispatch matches the grant", async () => {
		const session = new MemorySession();
		const otherService = createDelegationGrantService({
			model: checkModel,
			registry: checkRegistry,
			receivingAudience: "billing-api",
		});
		const issued = await checkService.issueRoot({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy: checkPolicy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
		});
		if (!issued.ok) throw new Error(issued.reason);
		const replayed = await checkDelegated({
			service: otherService,
			session,
			tenantId: "t1",
			trustedActor: bob,
			dispatch: {
				mode: "delegated",
				representedSubject: alice,
				actor: bob,
				grantId: issued.grant.id,
				audience: "docs-api",
			},
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
		});
		expect(replayed).toEqual({ allowed: false, code: "REFUSED" });
	});

	test("the grant, party deadlines and decision event use one seal instant", async () => {
		const session = new MemorySession();
		const starts = session.now + 10;
		const grant = await checkService.issueRoot({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy: checkPolicy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			request: {
				delegate: bob,
				audience: "docs-api",
				bounds: { ...checkBounds(), notBefore: starts },
				maxOnwardHops: 0,
			},
		});
		if (!grant.ok) throw Error(grant.reason);
		let seals = 0;
		session.sealInstant = async () => starts + seals++;
		for (const [deadline, code] of [
			[starts - 1, "REFUSED"],
			[starts, "REFUSED"],
			[starts + 1, "ALLOWED"],
			[Number.NaN, "UNAVAILABLE"],
		] as const) {
			seals = 0;
			const expiry = new DelegatedExpiry();
			let captured: import("@rolebook/core").DecisionEvent | undefined;
			const decision = await evaluateDelegated(
				{
					service: checkService,
					session,
					tenantId: "t1",
					trustedActor: bob,
					dispatch: {
						mode: "delegated",
						actor: bob,
						representedSubject: alice,
						grantId: grant.grant.id,
						audience: "docs-api",
					},
					policy: checkPolicy,
					tuple: checkTuple,
					resource: docResource,
					expiry,
					eligible: async () => {
						expiry.addInstants([new Date(starts + 20).toISOString()]);
						return true;
					},
					resolveAnchor: resolveDefaultAnchor,
					loadDurableContext: async () => ({ durable: { region: "eu" } }),
					loadPartyBinding: async (party) => {
						const assignments =
							party.id === alice.id
								? [{ subject: alice, role: "regional_reader", scope: wsScope }]
								: [];
						expiry.addPrincipal({
							subject: party,
							tenantScope: { type: "tenant", id: "t1" },
							eligible: true,
							assignments,
							assignmentExpiries: assignments.map(() => deadline),
							authorizationFacts: [
								{
									type: "group",
									subject: party,
									tenantId: "t1",
									values: {},
									expiresAt: starts + 10,
								},
							],
						});
						return { subject: party, assignments };
					},
				},
				(event) => {
					captured = event;
				},
			);
			expect(decision.code).toBe(code);
			expect(captured).toMatchObject({ evaluatedAt: starts, code });
			expect(seals).toBe(1);
		}
	});

	test("I-2: checkDelegated enforces deny-only delegate composition, durable context loaders, fact gate, eligibility, and fail-closed errors", async () => {
		const session = new MemorySession();
		const rootRes = await checkService.issueRoot({
			session,
			tenantId: "t1",
			trustedActor: alice,
			dispatch: direct,
			policy: checkPolicy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 1 },
		});
		if (!rootRes.ok) throw new Error(rootRes.reason);
		const childRes = await checkService.issueChild({
			session,
			tenantId: "t1",
			trustedActor: bob,
			dispatch: direct,
			policy: checkPolicy,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			parentId: rootRes.grant.id,
			request: { delegate: carol, bounds: checkBounds() },
		});
		if (!childRes.ok) throw new Error(childRes.reason);

		const dispatch = {
			mode: "delegated",
			representedSubject: alice,
			actor: carol,
			grantId: childRes.grant.id,
			audience: "docs-api",
		};

		// 1. Allowed: represented subject holds reader (regional_reader requires durable context),
		// delegates hold nothing (NOT_GRANTED continues).
		const loaderCalls: (readonly string[])[] = [];
		const allowed = await checkDelegated({
			service: checkService,
			session,
			tenantId: "t1",
			trustedActor: carol,
			dispatch,
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: async (subjects) => {
				expect(subjects).toEqual([alice, bob, carol]);
				return true;
			},
			resolveAnchor: resolveDefaultAnchor,
			loadDurableContext: async (loaders) => {
				loaderCalls.push(loaders);
				return { durable: { region: "eu" } };
			},
			loadPartyBinding: async (party) => ({
				subject: party,
				assignments:
					party.id === "alice" ? [{ subject: alice, role: "regional_reader", scope: wsScope }] : [],
			}),
		});
		expect(allowed.allowed).toBe(true);
		expect(allowed.code).toBe("ALLOWED");
		expect(loaderCalls).toEqual([["tenant-region"]]);

		// 2. Omitting loadDurableContext when gate reports required loaders fails closed UNAVAILABLE.
		const missingLoader = await checkDelegated({
			service: checkService,
			session,
			tenantId: "t1",
			trustedActor: carol,
			dispatch,
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			loadPartyBinding: async (party) => ({
				subject: party,
				assignments: [{ subject: party, role: "reader", scope: wsScope }],
			}),
		});
		expect(missingLoader).toEqual({ allowed: false, code: "UNAVAILABLE" });

		// 3. Intermediate delegate EXPLICIT_DENY refuses even when subject is ALLOWED.
		const intermediateDenied = await checkDelegated({
			service: checkService,
			session,
			tenantId: "t1",
			trustedActor: carol,
			dispatch,
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			loadDurableContext: async () => ({ durable: { region: "eu" } }),
			loadPartyBinding: async (party) => ({
				subject: party,
				assignments:
					party.id === "alice"
						? [{ subject: alice, role: "reader", scope: wsScope }]
						: party.id === "bob"
							? [{ subject: bob, role: "blocked", scope: wsScope }]
							: [],
			}),
		});
		expect(intermediateDenied).toEqual({ allowed: false, code: "REFUSED" });

		// 4. Delegate ALLOWED never substitutes for represented subject NOT_GRANTED.
		const delegateOnly = await checkDelegated({
			service: checkService,
			session,
			tenantId: "t1",
			trustedActor: carol,
			dispatch,
			policy: checkPolicy,
			tuple: checkTuple,
			resource: docResource,
			eligible: eligibleAll,
			resolveAnchor: resolveDefaultAnchor,
			loadDurableContext: async () => ({ durable: { region: "eu" } }),
			loadPartyBinding: async (party) => ({
				subject: party,
				assignments:
					party.id === "carol" ? [{ subject: carol, role: "reader", scope: wsScope }] : [],
			}),
		});
		expect(delegateOnly).toEqual({ allowed: false, code: "REFUSED" });

		// 5. Ineligible party refuses; throwing eligibility is UNAVAILABLE.
		expect(
			await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: async () => false,
				resolveAnchor: resolveDefaultAnchor,
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).toEqual({ allowed: false, code: "REFUSED" });
		expect(
			await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: async () => {
					throw new Error("identity down");
				},
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).toEqual({ allowed: false, code: "UNAVAILABLE" });

		// 6. Resource/tuple mismatch fails closed UNAVAILABLE.
		const wrongDoc = trustedResource(
			{ type: "document", id: "d2" },
			[{ type: "workspace", id: "w1" }],
			{},
		);
		expect(
			await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: wrongDoc,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).toEqual({ allowed: false, code: "UNAVAILABLE" });

		// 7. Fact-class gate runs before Core evaluation: session rule blocks without calling loaders.
		const sessionPolicy = definePolicy({
			resources: checkPolicy.resources,
			roles: {
				r: {
					scope: "workspace",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: { fact: "subject.session.mfa", operator: "exists", value: false },
						},
					],
				},
			},
		});
		let bindingCalled = false;
		expect(
			await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: sessionPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => {
					bindingCalled = true;
					return { subject: party, assignments: [] };
				},
			}),
		).toEqual({ allowed: false, code: "UNAVAILABLE" });
		expect(bindingCalled).toBe(false);

		// 8. Direct dispatch or malformed dispatch refused, never falls back to direct.
		expect(
			await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: carol,
				dispatch: { mode: "direct" },
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).toEqual({ allowed: false, code: "REFUSED" });

		// 9. Non-retryable consistency error becomes UNAVAILABLE; retryable serialization error propagates.
		const unavailableSession = Object.assign(
			Object.create(Object.getPrototypeOf(session)),
			session,
			{
				sealInstant: async () => {
					throw new ConsistencyUnavailableError("dependency_unavailable");
				},
			},
		) as MemorySession;
		expect(
			await checkDelegated({
				service: checkService,
				session: unavailableSession,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).toEqual({ allowed: false, code: "UNAVAILABLE" });

		const retryableSession = Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
			lockGrants: async () => {
				const err = new Error("serialization failure") as Error & { code: string };
				err.code = "40001";
				throw err;
			},
		}) as MemorySession;
		await expect(
			checkDelegated({
				service: checkService,
				session: retryableSession,
				tenantId: "t1",
				trustedActor: carol,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
			}),
		).rejects.toMatchObject({ code: "40001" });
	});

	describe("PR #258 security hardening regressions", () => {
		test("Finding 1: mutating input.policy or replacing/mutating input.resource while eligible is pending cannot alter checkDelegated()", async () => {
			const session = new MemorySession();
			const rootRes = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!rootRes.ok) throw new Error(rootRes.reason);
			const dispatch = {
				mode: "delegated",
				representedSubject: alice,
				actor: bob,
				grantId: rootRes.grant.id,
				audience: "docs-api",
			};

			// Mutable policy starts with a session-gated rule (must be blocked by sessionFactFree),
			// and mutates to a plain allow while `eligible` is pending.
			const mutablePolicy: Record<string, unknown> = {
				resources: {
					workspace: { actions: ["read"] },
					document: { parent: "workspace", actions: ["read", "update", "delete"] },
				},
				roles: {
					r: {
						scope: "workspace",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "subject.session.mfa", operator: "exists", value: false },
							},
						],
					},
				},
			};
			// Mutable input container + mutable resource (starts with ownerId: "other", mutates to "alice" during eligible).
			const mutableResource: Record<string, unknown> = {
				ref: { type: "document", id: "d1" },
				ancestors: [{ type: "workspace", id: "w1" }],
				attributes: { classification: "secret" },
			};
			const ownerPolicy = definePolicy({
				resources: checkPolicy.resources,
				roles: {
					public_reader: {
						scope: "workspace",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "resource.classification", operator: "equals", value: "public" },
							},
						],
					},
				},
			});

			// Subtest A: policy mutation during pending `eligible` still hits sessionFactFree -> UNAVAILABLE.
			const policyInput: Record<string, unknown> = {
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: mutablePolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: async () => {
					mutablePolicy.roles = {
						r: {
							scope: "workspace",
							rules: [{ effect: "allow", permission: "document:read" }],
						},
					};
					policyInput.policy = ownerPolicy;
					return true;
				},
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party: ResourceRef) => ({
					subject: party,
					assignments: party.id === "alice" ? [{ subject: alice, role: "r", scope: wsScope }] : [],
				}),
			};
			expect(await checkDelegated(policyInput as never)).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});

			// Subtest B: mutating/replacing input.resource during pending `eligible` cannot turn
			// classification="secret" into classification="public" -> stays REFUSED.
			const resourceInput: Record<string, unknown> = {
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: ownerPolicy,
				tuple: checkTuple,
				resource: mutableResource,
				eligible: async () => {
					(mutableResource.attributes as Record<string, unknown>).classification = "public";
					resourceInput.resource = trustedResource(
						{ type: "document", id: "d1" },
						[{ type: "workspace", id: "w1" }],
						{ classification: "public" },
					);
					return true;
				},
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party: ResourceRef) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "public_reader", scope: wsScope }] : [],
				}),
			};
			expect(await checkDelegated(resourceInput as never)).toEqual({
				allowed: false,
				code: "REFUSED",
			});
		});

		test("Finding 2a: grant with one valid local anchor + one foreign/missing anchor is rejected at issuance and UNAVAILABLE at resolution", async () => {
			const session = new MemorySession();
			const multiAnchorBounds = {
				operations: [{ profile: "check", permission: "document:read", fields: RW }],
				modes: ["check"],
				anchors: [
					{
						resource: { type: "workspace", id: "w1" },
						incarnationId: "inc-w1",
						appliesTo: "descendants",
					},
					{
						resource: { type: "workspace", id: "w-foreign" },
						incarnationId: "inc-foreign",
						appliesTo: "descendants",
					},
				],
				notBefore: T0,
				expiresAt: T0 + 3_600_000,
			};
			// Rejected at issuance when w-foreign is absent / owned by another tenant.
			const rejectedIssue = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({ "workspace:w1": "inc-w1" }),
				request: {
					delegate: bob,
					audience: "docs-api",
					bounds: multiAnchorBounds,
					maxOnwardHops: 1,
				},
			});
			expect(rejectedIssue.ok ? "ok" : `${rejectedIssue.code}:${rejectedIssue.reason}`).toBe(
				"REFUSED:anchor_provenance",
			);
			expect(session.rows.size).toBe(0);

			// Plant a stored grant with one valid local anchor (w1) + one foreign/missing anchor (w-foreign).
			const planted = checkModel.issueRoot({
				tenantId: "t1",
				actor: alice,
				policy: checkPolicy,
				now: T0,
				request: {
					delegate: bob,
					audience: "docs-api",
					bounds: multiAnchorBounds,
					maxOnwardHops: 1,
				},
			});
			if (!planted.ok) throw new Error(planted.reason);
			await session.insertGrant(encodeDelegationGrantRow(planted.grant));

			// Resolution against the VALID local anchor w1 still returns UNAVAILABLE because
			// w-foreign is a stored foreign/missing dependency on the grant (Q10).
			const resolved = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch: {
					mode: "delegated",
					representedSubject: alice,
					actor: bob,
					grantId: planted.grant.id,
					audience: "docs-api",
				},
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({
					"workspace:w1": "inc-w1",
					"document:d1": "inc-d1",
				}),
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
				}),
			});
			expect(resolved).toEqual({ allowed: false, code: "UNAVAILABLE" });

			// Child issuance under a stored root carrying a foreign anchor also returns UNAVAILABLE.
			const childUnderForeign = await checkService.issueChild({
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({ "workspace:w1": "inc-w1" }),
				parentId: planted.grant.id,
				request: { delegate: carol, bounds: checkBounds() },
			});
			expect(
				childUnderForeign.ok ? "ok" : `${childUnderForeign.code}:${childUnderForeign.reason}`,
			).toBe("UNAVAILABLE:anchor_provenance");
		});

		test("Finding 2b: deleted & re-created resource with stale incarnationId is rejected at issuance and UNAVAILABLE at resolution", async () => {
			const session = new MemorySession();
			// Workspace w1 was deleted and re-created with incarnation "inc-w1-v2".
			const staleAtIssue = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({ "workspace:w1": "inc-w1-v2" }),
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			expect(staleAtIssue.ok ? "ok" : `${staleAtIssue.code}:${staleAtIssue.reason}`).toBe(
				"REFUSED:anchor_incarnation",
			);

			// Issue while live incarnation is inc-w1.
			const issued = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({ "workspace:w1": "inc-w1" }),
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!issued.ok) throw new Error(issued.reason);
			const dispatch = {
				mode: "delegated",
				representedSubject: alice,
				actor: bob,
				grantId: issued.grant.id,
				audience: "docs-api",
			};

			// Now w1 is deleted and re-created as inc-w1-v2. Even if caller passes stale tuple inc-w1
			// matching the grant, resolution fails closed UNAVAILABLE.
			const withStaleTuple = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({
					"workspace:w1": "inc-w1-v2",
					"document:d1": "inc-d1",
				}),
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
				}),
			});
			expect(withStaleTuple).toEqual({ allowed: false, code: "UNAVAILABLE" });

			// Now w1 stays inc-w1, but document d1 was deleted and re-created as inc-d1-v2 while
			// caller supplies stale tuple.incarnationId = "inc-d1".
			const withStaleDocTuple = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveAnchorFor({
					"workspace:w1": "inc-w1",
					"document:d1": "inc-d1-v2",
				}),
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
				}),
			});
			expect(withStaleDocTuple).toEqual({ allowed: false, code: "UNAVAILABLE" });
		});

		test("Finding 3: partial {} durable context with exists:false and oversized durable context both fail closed UNAVAILABLE", async () => {
			const session = new MemorySession();
			const existsFalsePolicy = definePolicy({
				resources: checkPolicy.resources,
				roles: {
					no_region_reader: {
						scope: "workspace",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "context.durable.region", operator: "exists", value: false },
							},
						],
					},
				},
			});
			const issued = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: existsFalsePolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!issued.ok) throw new Error(issued.reason);
			const dispatch = {
				mode: "delegated",
				representedSubject: alice,
				actor: bob,
				grantId: issued.grant.id,
				audience: "docs-api",
			};
			const runWithContext = (ctx: Record<string, unknown>) =>
				checkDelegated({
					service: checkService,
					session,
					tenantId: "t1",
					trustedActor: bob,
					dispatch,
					policy: existsFalsePolicy,
					tuple: checkTuple,
					resource: docResource,
					eligible: eligibleAll,
					resolveAnchor: resolveDefaultAnchor,
					loadDurableContext: async () => ctx,
					loadPartyBinding: async (party) => ({
						subject: party,
						assignments:
							party.id === "alice"
								? [{ subject: alice, role: "no_region_reader", scope: wsScope }]
								: [],
					}),
				});

			// Partial {} or missing registered prefix or non-object intermediate must NOT let
			// `exists: false` evaluate to true; all return UNAVAILABLE.
			expect(await runWithContext({})).toEqual({ allowed: false, code: "UNAVAILABLE" });
			expect(await runWithContext({ durable: {} })).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});
			expect(await runWithContext({ durable: "not-an-object" })).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});

			// Complete durable context evaluates normally (`exists: false` is false -> REFUSED).
			expect(await runWithContext({ durable: { region: "eu" } })).toEqual({
				allowed: false,
				code: "REFUSED",
			});

			// Oversized durable context exceeding DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES fails closed.
			const huge: Record<string, unknown> = { durable: { region: "eu" } };
			for (let i = 0; i <= DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES; i += 1) {
				huge[`k${i}`] = i;
			}
			expect(await runWithContext(huge)).toEqual({ allowed: false, code: "UNAVAILABLE" });
		});

		test("Finding 4: exact lock order discover -> eligible -> lock for both checkDelegated() and issueChild(), plus chain-change revalidation", async () => {
			const session = new MemorySession();
			const rootRes = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 1 },
			});
			if (!rootRes.ok) throw new Error(rootRes.reason);

			// 1. issueChild exact order: discover (readGrant) -> eligible -> lock (lockGrants).
			const issueEvents: string[] = [];
			const tracedIssueSession: DelegationGrantSession = {
				...session,
				sealInstant: () => session.sealInstant(),
				readGrant: async (t, id) => {
					issueEvents.push("discover");
					return session.readGrant(t, id);
				},
				lockGrants: async (t, ids, mode) => {
					issueEvents.push("lock");
					return session.lockGrants(t, ids, mode);
				},
				insertGrant: (row) => session.insertGrant(row),
				updateGrant: (row, rev) => session.updateGrant(row, rev),
				revokeSubtree: (t, id, at) => session.revokeSubtree(t, id, at),
				revokeDeeperThan: (t, id, depth, at) => session.revokeDeeperThan(t, id, depth, at),
				appendAudit: (e) => session.appendAudit(e),
			};
			const childRes = await checkService.issueChild({
				session: tracedIssueSession,
				tenantId: "t1",
				trustedActor: bob,
				dispatch: direct,
				policy: checkPolicy,
				eligible: async (subjects) => {
					issueEvents.push("eligible");
					expect(subjects).toEqual([alice, bob, carol]);
					return true;
				},
				resolveAnchor: resolveDefaultAnchor,
				parentId: rootRes.grant.id,
				request: { delegate: carol, bounds: checkBounds() },
			});
			if (!childRes.ok) throw new Error(childRes.reason);
			expect(issueEvents).toEqual(["discover", "eligible", "lock"]);

			// Ineligible issueChild refuses BEFORE taking any lock.
			const refusedIssueEvents: string[] = [];
			const refusedChild = await checkService.issueChild({
				session: {
					...tracedIssueSession,
					readGrant: async (t, id) => {
						refusedIssueEvents.push("discover");
						return session.readGrant(t, id);
					},
					lockGrants: async (t, ids, mode) => {
						refusedIssueEvents.push("lock");
						return session.lockGrants(t, ids, mode);
					},
				},
				tenantId: "t1",
				trustedActor: bob,
				dispatch: direct,
				policy: checkPolicy,
				eligible: async () => {
					refusedIssueEvents.push("eligible");
					return false;
				},
				resolveAnchor: resolveDefaultAnchor,
				parentId: rootRes.grant.id,
				request: { delegate: { type: "agent", id: "dave" }, bounds: checkBounds() },
			});
			expect(refusedChild.ok ? "ok" : `${refusedChild.code}:${refusedChild.reason}`).toBe(
				"REFUSED:eligibility",
			);
			expect(refusedIssueEvents).toEqual(["discover", "eligible"]);

			// 2. checkDelegated exact order: discover -> eligible -> lock.
			const checkEvents: string[] = [];
			const tracedCheckSession: DelegationGrantSession = {
				...tracedIssueSession,
				readGrant: async (t, id) => {
					checkEvents.push("discover");
					return session.readGrant(t, id);
				},
				lockGrants: async (t, ids, mode) => {
					checkEvents.push("lock");
					return session.lockGrants(t, ids, mode);
				},
			};
			const allowed = await checkDelegated({
				service: checkService,
				session: tracedCheckSession,
				tenantId: "t1",
				trustedActor: carol,
				dispatch: {
					mode: "delegated",
					representedSubject: alice,
					actor: carol,
					grantId: childRes.grant.id,
					audience: "docs-api",
				},
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: async (subjects) => {
					checkEvents.push("eligible");
					expect(subjects).toEqual([alice, bob, carol]);
					return true;
				},
				resolveAnchor: resolveDefaultAnchor,
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
				}),
			});
			expect(allowed.code).toBe("ALLOWED");
			expect(checkEvents).toEqual(["discover", "eligible", "lock"]);

			// 3. Chain changes between discover and lock (intermediate delegate swapped) fails closed UNAVAILABLE.
			const changed = await checkDelegated({
				service: checkService,
				session: {
					...tracedIssueSession,
					lockGrants: async (t, ids, mode) => {
						const rows = (await session.lockGrants(t, ids, mode)) as DelegationGrantRow[];
						// Swap intermediate delegate from bob -> erin in both root and child to simulate
						// a different intermediate party than what `eligible` fenced.
						const [first, second] = rows;
						if (!first || !second) return rows;
						const r0 = { ...first, delegateId: "erin" };
						const r1 = { ...second, issuerId: "erin" };
						return [r0, r1];
					},
				},
				tenantId: "t1",
				trustedActor: carol,
				dispatch: {
					mode: "delegated",
					representedSubject: alice,
					actor: carol,
					grantId: childRes.grant.id,
					audience: "docs-api",
				},
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadDurableContext: async () => ({ durable: { region: "eu" } }),
				loadPartyBinding: async (party) => ({
					subject: party,
					assignments:
						party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
				}),
			});
			expect(changed).toEqual({ allowed: false, code: "UNAVAILABLE" });
		});

		test("Finding 6: overlapping lookup generation, atomic proof consumption, required foreign-slot check, and strict v1 witness replay validation", async () => {
			const identity = {
				tenantId: "t1",
				idempotencyKey: "k-overlap",
				actor: carol,
				representedSubject: alice,
				profile: "check",
			} as const;
			const gate: RestoreEpochGate = { epoch: "epoch-1", admitted: async () => true };
			const intent = { resource: { type: "document", id: "d1" }, payload: { title: "x" } };
			const validWitness = {
				schema: "rolebook/delegation-witness/v1",
				chain: [{ id: "g-root", incarnation: "i-1", revision: 1, expiresAt: T0 + 100 }],
				chainExpiresAt: T0 + 100,
			} as const;

			// 1. Overlapping lookups: older lookup cannot revive an invalidated proof.
			let releaseFirst!: () => void;
			const firstBlocked = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			const handle = prepareDelegatedOutcome({ identity, intent });
			const session = new MemoryOutcomes();
			let readCount = 0;
			const origRead = session.readOutcome.bind(session);
			session.readOutcome = async (t, k) => {
				readCount += 1;
				if (readCount === 1) await firstBlocked;
				return origRead(t, k);
			};
			const lookup1 = lookupDelegatedOutcome({ session, gate, handle });
			// Second lookup starts and fails (invalidating handle state), bumping generation.
			await expect(
				lookupDelegatedOutcome({
					session,
					gate: { epoch: "epoch-1", admitted: async () => false },
					handle,
				}),
			).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
			releaseFirst();
			// Older lookup1 must fail closed rather than attaching a revived proof.
			await expect(lookup1).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);

			// 2. Proof consumed atomically BEFORE async receipt sealing steps: concurrent second
			// recordDelegatedReceipt throws TypeError immediately.
			const cleanSession = new MemoryOutcomes();
			let releaseAdmit!: () => void;
			const slowGate: RestoreEpochGate = {
				epoch: "epoch-1",
				admitted: () =>
					new Promise<boolean>((resolve) => {
						releaseAdmit = () => resolve(true);
					}),
			};
			const h2 = prepareDelegatedOutcome({ identity, intent });
			const empty = await lookupDelegatedOutcome({ session: cleanSession, gate, handle: h2 });
			if (empty.status !== "none") throw new Error("expected empty");
			const firstRecord = recordDelegatedReceipt({
				session: cleanSession,
				gate: slowGate,
				handle: h2,
				proof: empty.proof,
				receipt: { ok: 1 },
				witness: validWitness,
				startedAt: T0,
				deadline: T0 + 50,
			});
			// While firstRecord is still awaiting slowGate.admitted(), the proof is ALREADY consumed.
			expect(() =>
				assertEmptyOutcomeProof({ session: cleanSession, handle: h2, proof: empty.proof }),
			).toThrow(TypeError);
			await expect(
				recordDelegatedReceipt({
					session: cleanSession,
					gate,
					handle: h2,
					proof: empty.proof,
					receipt: { ok: 2 },
					witness: validWitness,
					startedAt: T0,
					deadline: T0 + 50,
				}),
			).rejects.toThrow(TypeError);
			releaseAdmit();
			expect(await firstRecord).toEqual({ sealedAt: T0 });

			// 3. Required isOutcomeSlotOccupiedByOtherTenant (compile-time and runtime check).
			type ForeignSlotCheck = DelegatedOutcomeSession["isOutcomeSlotOccupiedByOtherTenant"];
			const isRequired: undefined extends ForeignSlotCheck ? false : true = true;
			expect(isRequired).toBe(true);
			const missingSlotCheck = new MemoryOutcomes();
			(missingSlotCheck as unknown as Record<string, unknown>).isOutcomeSlotOccupiedByOtherTenant =
				undefined;
			await expect(
				lookupDelegatedOutcome({
					session: missingSlotCheck,
					gate,
					handle: prepareDelegatedOutcome({ identity, intent }),
				}),
			).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);

			// 4. Strict bounded v1 witness decoder rejects malformed witnesses on both recording & replay.
			const malformedWitnesses: unknown[] = [
				// Wrong schema version
				{ ...validWitness, schema: "rolebook/delegation-witness/v2" },
				// Chain length 3 (> maxChainLength 2)
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [
						{ id: "g1", incarnation: "i1", revision: 1, expiresAt: T0 + 100 },
						{ id: "g2", incarnation: "i2", revision: 1, expiresAt: T0 + 100 },
						{ id: "g3", incarnation: "i3", revision: 1, expiresAt: T0 + 100 },
					],
					chainExpiresAt: T0 + 100,
				},
				// Duplicate grant IDs in 2-entry chain
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [
						{ id: "g1", incarnation: "i1", revision: 1, expiresAt: T0 + 100 },
						{ id: "g1", incarnation: "i2", revision: 1, expiresAt: T0 + 100 },
					],
					chainExpiresAt: T0 + 100,
				},
				// Invalid revision (0 and non-integer)
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g1", incarnation: "i1", revision: 0, expiresAt: T0 + 100 }],
					chainExpiresAt: T0 + 100,
				},
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g1", incarnation: "i1", revision: 1.5, expiresAt: T0 + 100 }],
					chainExpiresAt: T0 + 100,
				},
				// Empty incarnation / grant ID
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "", incarnation: "i1", revision: 1, expiresAt: T0 + 100 }],
					chainExpiresAt: T0 + 100,
				},
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g1", incarnation: "", revision: 1, expiresAt: T0 + 100 }],
					chainExpiresAt: T0 + 100,
				},
				// Extra unexpected key on root or entry
				{ ...validWitness, extra: true },
				{
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g1", incarnation: "i1", revision: 1, expiresAt: T0 + 100, extra: 1 }],
					chainExpiresAt: T0 + 100,
				},
			];
			const key = captureOutcomeIdentity(identity).lookupKey;
			const goodRow = cleanSession.rows.get(key) as DelegatedOutcomeRow;
			for (const badWitness of malformedWitnesses) {
				// Rejected by effectDeadline
				expect(() => effectDeadline(T0, 50, badWitness as never)).toThrow(
					DelegatedOutcomeUnavailableError,
				);
				// Rejected at recording
				const recSession = new MemoryOutcomes();
				const recHandle = prepareDelegatedOutcome({ identity, intent });
				const recLookup = await lookupDelegatedOutcome({
					session: recSession,
					gate,
					handle: recHandle,
				});
				if (recLookup.status !== "none") throw new Error("expected empty");
				await expect(
					recordDelegatedReceipt({
						session: recSession,
						gate,
						handle: recHandle,
						proof: recLookup.proof,
						receipt: {},
						witness: badWitness as never,
						startedAt: T0,
						deadline: T0 + 50,
					}),
				).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
				// Rejected on replay
				const replaySession = new MemoryOutcomes();
				replaySession.rows.set(key, { ...goodRow, witness: JSON.stringify(badWitness) });
				await expect(
					lookupDelegatedOutcome({
						session: replaySession,
						gate,
						handle: prepareDelegatedOutcome({ identity, intent }),
					}),
				).rejects.toBeInstanceOf(DelegatedOutcomeUnavailableError);
				expect(
					await resolveDelegatedOutcome({
						trustedActor: carol,
						identity,
						intent,
						gate,
						runFresh: (work) => work(replaySession),
						eligible: async () => true,
					}),
				).toEqual({ status: "unavailable" });
			}
		});

		test("the public grant service issues and narrows every closed profile and keeps chain primitives internal", async () => {
			for (const profile of sharingInternalDelegation.DELEGATED_PROFILES) {
				const permission = "document:update";
				const lifecycle = createDelegationGrantService({
					model: createDelegationGrantModel({ delegableOperations: [{ profile, permission }] }),
					registry,
					receivingAudience: "aud",
				});
				const session = new MemorySession();
				const grantBounds = {
					...bounds([{ profile, permission, fields: RW }]),
					modes: [profile === "check" ? "check" : "write"],
				};
				const input = {
					session,
					tenantId: "t1",
					dispatch: direct,
					policy,
					eligible: eligibleAll,
					resolveAnchor: resolveDefaultAnchor,
				};
				const top = await lifecycle.issueRoot({
					...input,
					trustedActor: alice,
					request: { delegate: bob, audience: "aud", bounds: grantBounds, maxOnwardHops: 1 },
				});
				if (!top.ok) throw new Error(top.reason);
				const child = await lifecycle.issueChild({
					...input,
					trustedActor: bob,
					parentId: top.grant.id,
					request: { delegate: carol, bounds: grantBounds },
				});
				if (!child.ok) throw new Error(child.reason);
				expect(
					(
						await lifecycle.narrow({
							...input,
							trustedActor: alice,
							grantId: top.grant.id,
							expectedRevision: 1,
							request: { maxOnwardHops: 0 },
						})
					).ok,
				).toBe(true);
			}
			expect(() =>
				createDelegationGrantModel({
					delegableOperations: [{ profile: "unknown" as never, permission: "document:update" }],
				}),
			).toThrow(TypeError);
			// Public service exposes only grant lifecycle methods, NOT discoverChain / lockChain.
			expect("discoverChain" in checkService).toBe(false);
			expect("lockChain" in checkService).toBe(false);

			// Public root exports the safe composed API...
			expect(typeof sharingRoot.checkDelegated).toBe("function");
			expect(typeof sharingRoot.createDelegationGrantService).toBe("function");
			expect(typeof sharingRoot.createDelegationFactRegistry).toBe("function");
			expect(typeof sharingRoot.createDelegationGrantModel).toBe("function");

			// ...and does NOT export partial-validation or uncomposed write-outcome building blocks.
			const rootKeys = new Set(Object.keys(sharingRoot));
			for (const internalOnly of [
				"revokeDelegationGrantOfAnyAudience",
				"validateChain",
				"checkLeafSelection",
				"structuralFault",
				"grantCoversTuple",
				"encodeDelegationGrantRow",
				"decodeDelegationGrantRow",
				"combinePartyDecisions",
				"sessionFactFree",
				"lookupDelegatedOutcome",
				"recordDelegatedReceipt",
				"resolveDelegatedOutcome",
				"assertEmptyOutcomeProof",
				"prepareDelegatedOutcome",
				"createInternalDelegationGrantService",
			]) {
				expect(rootKeys.has(internalOnly)).toBe(false);
				expect(internalOnly in sharingInternalDelegation).toBe(true);
			}

			// Forged unbranded model object is rejected structurally by createDelegationGrantService.
			expect(() =>
				createDelegationGrantService({
					model: { ...checkModel },
					registry: checkRegistry,
					receivingAudience: "docs-api",
				}),
			).toThrow(TypeError);
		});

		test("Re-check fixes: grant writers capture tenant/session once, party binding rejects accessors, malformed tuple refuses, receipt captures session, and scalar durable prefix works at depth 1 & 2", async () => {
			// 1. Mutating input.tenantId / input.session while revoke() or issueRoot() is pending cannot redirect writes.
			const primarySession = new MemorySession();
			const otherSession = new MemorySession();
			let issuedInput: {
				session: DelegationGrantSession;
				tenantId: string;
				trustedActor: ResourceRef;
				dispatch: typeof direct;
				policy: typeof checkPolicy;
				eligible: typeof eligibleAll;
				resolveAnchor: DelegationAnchorResolver;
				request: unknown;
			};
			const mutatingSession: DelegationGrantSession = {
				sealInstant: async () => {
					issuedInput.tenantId = "t2";
					issuedInput.session = otherSession;
					return primarySession.sealInstant();
				},
				readGrant: (t, id) => primarySession.readGrant(t, id),
				lockGrants: (t, ids, mode) => primarySession.lockGrants(t, ids, mode),
				insertGrant: (row) => primarySession.insertGrant(row),
				updateGrant: (row, rev) => primarySession.updateGrant(row, rev),
				revokeSubtree: (t, id, at) => primarySession.revokeSubtree(t, id, at),
				revokeDeeperThan: (t, id, depth, at) => primarySession.revokeDeeperThan(t, id, depth, at),
				appendAudit: (e) => primarySession.appendAudit(e),
			};
			issuedInput = {
				session: mutatingSession,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			};
			const issued = await checkService.issueRoot(issuedInput);
			expect(issued.ok).toBe(true);
			if (!issued.ok) throw new Error(issued.reason);
			expect(issued.grant.tenantId).toBe("t1");
			expect(otherSession.rows.size).toBe(0);
			expect(primarySession.rows.has(`t1/${issued.grant.id}`)).toBe(true);

			// Mutating input.tenantId / input.session while revoke() is pending still revokes in original tenant/session.
			const revokeInput: {
				session: DelegationGrantSession;
				tenantId: string;
				trustedActor: ResourceRef;
				dispatch: typeof direct;
				grantId: string;
			} = {
				session: {
					...mutatingSession,
					sealInstant: async () => {
						revokeInput.tenantId = "t2";
						revokeInput.session = otherSession;
						return primarySession.sealInstant();
					},
				},
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				grantId: issued.grant.id,
			};
			const revoked = await checkService.revoke(revokeInput);
			expect(revoked.ok).toBe(true);
			expect(primarySession.rows.get(`t1/${issued.grant.id}`)?.revokedAt).not.toBeNull();
			expect(otherSession.audit.length).toBe(0);

			// 2. Malformed tuples (null, {}) return REFUSED (never throw) in checkDelegated().
			const session = new MemorySession();
			const liveRoot = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!liveRoot.ok) throw new Error(liveRoot.reason);
			const dispatch = {
				mode: "delegated" as const,
				representedSubject: alice,
				actor: bob,
				grantId: liveRoot.grant.id,
				audience: "docs-api",
			};
			for (const badTuple of [null, {}, []] as unknown[]) {
				expect(
					await checkDelegated({
						service: checkService,
						session,
						tenantId: "t1",
						trustedActor: bob,
						dispatch,
						policy: checkPolicy,
						tuple: badTuple as never,
						resource: docResource,
						eligible: eligibleAll,
						resolveAnchor: resolveDefaultAnchor,
						loadPartyBinding: async (party) => ({ subject: party, assignments: [] }),
					}),
				).toEqual({ allowed: false, code: "REFUSED" });
			}

			// 3. Accessor-backed or throwing party binding fails closed as UNAVAILABLE (never evaluates swapped identity).
			let subjectReads = 0;
			const getterBindingResult = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) => {
					const obj = { assignments: [{ subject: alice, role: "reader", scope: wsScope }] };
					Object.defineProperty(obj, "subject", {
						enumerable: true,
						get() {
							subjectReads += 1;
							return subjectReads === 1 ? party : { type: "user", id: "swapped" };
						},
					});
					return obj as never;
				},
			});
			expect(getterBindingResult).toEqual({ allowed: false, code: "UNAVAILABLE" });

			const throwingBindingResult = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch,
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async () => {
					const obj = { assignments: [] };
					Object.defineProperty(obj, "subject", {
						enumerable: true,
						get() {
							throw new Error("getter boom");
						},
					});
					return obj as never;
				},
			});
			expect(throwingBindingResult).toEqual({ allowed: false, code: "UNAVAILABLE" });

			// 4. recordDelegatedReceipt() captures session once so mutating input.session during gate admit cannot switch transactions.
			const outcomeSession1 = new MemoryOutcomes();
			const outcomeSession2 = new MemoryOutcomes();
			const handle = prepareDelegatedOutcome({
				identity: {
					tenantId: "t1",
					actor: bob,
					representedSubject: alice,
					profile: "check",
					idempotencyKey: "idem-session-pin",
				},
				intent: { resource: { type: "document", id: "d1" }, action: "update" },
			});
			const cleanGate: RestoreEpochGate = { epoch: "epoch-1", admitted: async () => true };
			const emptyLookup = await lookupDelegatedOutcome({
				session: outcomeSession1,
				gate: cleanGate,
				handle,
			});
			if (emptyLookup.status !== "none") throw new Error("expected none");
			const witness = Object.freeze({
				schema: "rolebook/delegation-witness/v1" as const,
				chain: Object.freeze([
					Object.freeze({
						id: liveRoot.grant.id,
						incarnation: liveRoot.grant.incarnation,
						revision: liveRoot.grant.revision,
						expiresAt: liveRoot.grant.bounds.expiresAt,
					}),
				]),
				chainExpiresAt: liveRoot.grant.bounds.expiresAt,
			});
			const recordInput: {
				session: DelegatedOutcomeSession;
				gate: RestoreEpochGate;
				handle: typeof handle;
				proof: typeof emptyLookup.proof;
				receipt: unknown;
				witness: typeof witness;
				startedAt: number;
				deadline: number;
			} = {
				session: outcomeSession1,
				gate: {
					epoch: "epoch-1",
					admitted: async () => {
						recordInput.session = outcomeSession2;
						return true;
					},
				},
				handle,
				proof: emptyLookup.proof,
				receipt: { ok: true },
				witness,
				startedAt: T0,
				deadline: T0 + 60_000,
			};
			await recordDelegatedReceipt(recordInput);
			expect(outcomeSession1.rows.size).toBe(1);
			expect(outcomeSession2.rows.size).toBe(0);

			// 5. Top-level exact scalar durable prefix (context.region) works identically to nested (context.durable.region).
			const topScalarRegistry = createDelegationFactRegistry({
				version: "1",
				entries: [{ prefix: "context.region", class: "durableContext", loader: "regionLoader" }],
			});
			const topScalarPolicy = definePolicy({
				resources: checkPolicy.resources,
				roles: {
					eu_reader: {
						scope: "workspace",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "context.region", operator: "equals", value: "eu" },
							},
						],
					},
				},
			});
			const topScalarService = createDelegationGrantService({
				model: checkModel,
				registry: topScalarRegistry,
				receivingAudience: "docs-api",
			});
			const topScalarGrant = await topScalarService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: topScalarPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!topScalarGrant.ok) throw new Error(topScalarGrant.reason);
			expect(
				await checkDelegated({
					service: topScalarService,
					session,
					tenantId: "t1",
					trustedActor: bob,
					dispatch: {
						mode: "delegated",
						representedSubject: alice,
						actor: bob,
						grantId: topScalarGrant.grant.id,
						audience: "docs-api",
					},
					policy: topScalarPolicy,
					tuple: checkTuple,
					resource: docResource,
					eligible: eligibleAll,
					resolveAnchor: resolveDefaultAnchor,
					loadDurableContext: async () => ({}),
					loadPartyBinding: async (party) => ({
						subject: party,
						assignments:
							party.id === "alice" ? [{ subject: alice, role: "eu_reader", scope: wsScope }] : [],
					}),
				}),
			).toEqual({ allowed: false, code: "UNAVAILABLE" });
			expect(
				await checkDelegated({
					service: topScalarService,
					session,
					tenantId: "t1",
					trustedActor: bob,
					dispatch: {
						mode: "delegated",
						representedSubject: alice,
						actor: bob,
						grantId: topScalarGrant.grant.id,
						audience: "docs-api",
					},
					policy: topScalarPolicy,
					tuple: checkTuple,
					resource: docResource,
					eligible: eligibleAll,
					resolveAnchor: resolveDefaultAnchor,
					loadDurableContext: async () => ({ region: "eu" }),
					loadPartyBinding: async (party) => ({
						subject: party,
						assignments:
							party.id === "alice" ? [{ subject: alice, role: "eu_reader", scope: wsScope }] : [],
					}),
				}),
			).toMatchObject({ allowed: true, code: "ALLOWED" });
		});

		test("Final edge-case regressions: single-read constructor model, proof invalidation before throwing getters, proxied party binding, and resolver error codes", async () => {
			// 1. Constructor reads options.model exactly once so a swapping getter cannot slip a write model past validation.
			let modelReads = 0;
			const writeModel = createDelegationGrantModel({
				delegableOperations: [{ permission: "document:update", profile: "protected.update" }],
			});
			const swappingOptions = {
				registry: checkRegistry,
				receivingAudience: "docs-api",
			};
			Object.defineProperty(swappingOptions, "model", {
				enumerable: true,
				get() {
					modelReads += 1;
					return modelReads === 1 ? checkModel : writeModel;
				},
			});
			const singleReadService = createDelegationGrantService(swappingOptions as never);
			expect(modelReads).toBe(1);
			expect(singleReadService).toBeDefined();

			// 2. Outer party binding Proxy is rejected via util.types.isProxy before any Proxy trap runs.
			const session = new MemorySession();
			const rootRes = await checkService.issueRoot({
				session,
				tenantId: "t1",
				trustedActor: alice,
				dispatch: direct,
				policy: checkPolicy,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				request: { delegate: bob, audience: "docs-api", bounds: checkBounds(), maxOnwardHops: 0 },
			});
			if (!rootRes.ok) throw new Error(rootRes.reason);
			let trapCalls = 0;
			const proxyResult = await checkDelegated({
				service: checkService,
				session,
				tenantId: "t1",
				trustedActor: bob,
				dispatch: {
					mode: "delegated",
					representedSubject: alice,
					actor: bob,
					grantId: rootRes.grant.id,
					audience: "docs-api",
				},
				policy: checkPolicy,
				tuple: checkTuple,
				resource: docResource,
				eligible: eligibleAll,
				resolveAnchor: resolveDefaultAnchor,
				loadPartyBinding: async (party) =>
					new Proxy(
						{
							subject: party,
							assignments:
								party.id === "alice" ? [{ subject: alice, role: "reader", scope: wsScope }] : [],
						},
						{
							getPrototypeOf(target) {
								trapCalls += 1;
								return Object.getPrototypeOf(target);
							},
							getOwnPropertyDescriptor(target, prop) {
								trapCalls += 1;
								return Object.getOwnPropertyDescriptor(target, prop);
							},
						},
					),
			});
			expect(proxyResult).toEqual({ allowed: false, code: "UNAVAILABLE" });
			expect(trapCalls).toBe(0);

			// 3. Throwing gate getter in lookupDelegatedOutcome invalidates the previous empty proof;
			//    throwing receipt/witness getter in recordDelegatedReceipt consumes the proof.
			const outcomeSession = new MemoryOutcomes();
			const cleanGate: RestoreEpochGate = { epoch: "epoch-1", admitted: async () => true };
			const handle = prepareDelegatedOutcome({
				identity: {
					tenantId: "t1",
					actor: bob,
					representedSubject: alice,
					profile: "check",
					idempotencyKey: "idem-getter-invalidation",
				},
				intent: { resource: { type: "document", id: "d1" }, action: "update" },
			});
			const witness = Object.freeze({
				schema: "rolebook/delegation-witness/v1" as const,
				chain: Object.freeze([
					Object.freeze({
						id: rootRes.grant.id,
						incarnation: rootRes.grant.incarnation,
						revision: rootRes.grant.revision,
						expiresAt: rootRes.grant.bounds.expiresAt,
					}),
				]),
				chainExpiresAt: rootRes.grant.bounds.expiresAt,
			});

			const firstLookup = await lookupDelegatedOutcome({
				session: outcomeSession,
				gate: cleanGate,
				handle,
			});
			if (firstLookup.status !== "none") throw new Error("expected none");
			const throwingGateInput: Record<string, unknown> = { session: outcomeSession, handle };
			Object.defineProperty(throwingGateInput, "gate", {
				enumerable: true,
				get() {
					throw new Error("gate getter boom");
				},
			});
			await expect(lookupDelegatedOutcome(throwingGateInput as never)).rejects.toThrow(
				"gate getter boom",
			);
			await expect(
				recordDelegatedReceipt({
					session: outcomeSession,
					gate: cleanGate,
					handle,
					proof: firstLookup.proof,
					receipt: { ok: true },
					witness,
					startedAt: T0,
					deadline: T0 + 60_000,
				}),
			).rejects.toThrow(TypeError);

			// Now test throwing receipt getter and throwing witness getter each consume the proof.
			for (const badField of ["receipt", "witness"] as const) {
				const freshLookup = await lookupDelegatedOutcome({
					session: outcomeSession,
					gate: cleanGate,
					handle,
				});
				if (freshLookup.status !== "none") throw new Error("expected none");
				const badInput: Record<string, unknown> = {
					session: outcomeSession,
					gate: cleanGate,
					handle,
					proof: freshLookup.proof,
					receipt: { ok: true },
					witness,
					startedAt: T0,
					deadline: T0 + 60_000,
				};
				Object.defineProperty(badInput, badField, {
					enumerable: true,
					get() {
						throw new Error(`${badField} getter boom`);
					},
				});
				await expect(recordDelegatedReceipt(badInput as never)).rejects.toThrow(
					`${badField} getter boom`,
				);
				await expect(
					recordDelegatedReceipt({
						session: outcomeSession,
						gate: cleanGate,
						handle,
						proof: freshLookup.proof,
						receipt: { ok: true },
						witness,
						startedAt: T0,
						deadline: T0 + 60_000,
					}),
				).rejects.toThrow(TypeError);
			}

			// 4. resolveDelegatedOutcome preserves unknown / unavailable codes when input getters throw.
			const baseResolve = {
				trustedActor: bob,
				identity: {
					tenantId: "t1",
					actor: bob,
					representedSubject: alice,
					profile: "check",
					idempotencyKey: "idem-resolve-getters",
				},
				intent: { resource: { type: "document", id: "d1" }, action: "update" },
				gate: cleanGate,
				runFresh: async <T>(work: (s: DelegatedOutcomeSession) => Promise<T>) =>
					work(outcomeSession),
				eligible: async () => true,
			};
			for (const field of ["trustedActor", "identity", "intent"] as const) {
				const inputObj: Record<string, unknown> = { ...baseResolve };
				Object.defineProperty(inputObj, field, {
					enumerable: true,
					get() {
						throw new Error(`${field} boom`);
					},
				});
				expect(await resolveDelegatedOutcome(inputObj as never)).toEqual({ status: "unknown" });
			}
			for (const field of ["gate", "runFresh", "eligible"] as const) {
				const inputObj: Record<string, unknown> = { ...baseResolve };
				Object.defineProperty(inputObj, field, {
					enumerable: true,
					get() {
						throw new Error(`${field} boom`);
					},
				});
				expect(await resolveDelegatedOutcome(inputObj as never)).toEqual({ status: "unavailable" });
			}
		});
	});
});

test("transactional memory grant receipts, rollback and narrowing", async () => {
	const store = sharingRoot.createMemoryDelegationGrantStore(() => T0 + 10);
	const base = {
		tenantId: "t",
		trustedActor: alice,
		dispatch: { mode: "direct" } as const,
		policy,
		eligible: async () => true,
		resolveAnchor: resolveDefaultAnchor,
		idempotencyKey: "first",
	};
	const request = { delegate: bob, audience: "aud", bounds: bounds(), maxOnwardHops: 1 };
	const issue = (scope = base, intent = request) =>
		store.transaction((session) => service.issueRoot({ ...scope, session, request: intent }));
	await expect(
		store.transaction(async (session) => {
			await service.issueRoot({ ...base, session, request });
			throw Error("rollback");
		}),
	).rejects.toThrow("rollback");
	await expect(
		store.transaction(async (session) => {
			session.appendAudit = async () => {
				throw Error("failed audit");
			};
			await expect(service.issueRoot({ ...base, session, request })).rejects.toThrow(
				"failed audit",
			);
		}),
	).rejects.toThrow("failed audit");
	expect(store.auditEvents()).toEqual([]);
	let factLoads = 0;
	const keyed = () =>
		store.transaction((session) =>
			service.issueRoot({
				tenantId: base.tenantId,
				session,
				trustedActor: base.trustedActor,
				dispatch: base.dispatch,
				idempotencyKey: base.idempotencyKey,
				request,
				loadAuthority: async () => {
					factLoads++;
					return base;
				},
			}),
		);
	const [a, b] = await Promise.all([keyed(), keyed()]);
	expect(factLoads).toBe(2);
	if (!a.ok || !b.ok) throw Error("issuance failed");
	expect([a.code, b.code]).toEqual(["APPLIED", "ALREADY_APPLIED"]);
	expect(await issue({ ...base, eligible: async () => false })).toMatchObject({ code: "REFUSED" });
	expect(
		await issue(base, {
			...request,
			bounds: { ...request.bounds, operations: [...request.bounds.operations].reverse() },
		}),
	).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(a.grantId).toBe(b.grantId);
	expect(await issue(base, { ...request, maxOnwardHops: 0 })).toMatchObject({ code: "CONFLICT" });
	expect(await issue({ ...base, tenantId: "other" })).toMatchObject({ code: "APPLIED" });
	expect(
		await issue({ ...base, trustedActor: bob }, { ...request, delegate: carol }),
	).toMatchObject({ code: "APPLIED" });
	const child = () =>
		store.transaction((session) =>
			service.issueChild({
				...base,
				session,
				trustedActor: bob,
				parentId: a.grantId,
				request: { delegate: carol, bounds: bounds() },
			}),
		);
	expect(await child()).toMatchObject({ code: "APPLIED" });
	expect(await child()).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(store.auditEvents()).toHaveLength(4);
	expect(
		await store.transaction((session) =>
			service.narrow({
				...base,
				session,
				grantId: a.grantId,
				expectedRevision: 1,
				request: { maxOnwardHops: 0 },
			}),
		),
	).toMatchObject({ ok: true });
	expect(
		await store.transaction((session) => service.revoke({ ...base, session, grantId: a.grantId })),
	).toMatchObject({ ok: true });
	const page = await store.transaction((session) =>
		service.listGrants({
			...base,
			session,
			request: { limit: 200, includeRevoked: true, role: "representedSubject" },
		}),
	);
	expect(page.ok && page.grants.length).toBe(2);
});

test("recovery captures one own intent and rejects accessors and proxies without inspection", () => {
	const intent = { patch: { title: "original" } };
	const captured = captureOutcomeProposal({ intent });
	intent.patch.title = "changed";
	expect(captured).toEqual({ patch: { title: "original" } });
	for (const proposal of [
		{
			get intent() {
				throw Error("accessed");
			},
		},
		new Proxy({ intent }, {}),
		{ intent, extra: 1 },
		{ intent: new Proxy(intent, {}) },
	])
		expect(captureOutcomeProposal(proposal)).toBeUndefined();
});
