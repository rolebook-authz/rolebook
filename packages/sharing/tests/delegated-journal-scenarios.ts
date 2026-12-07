import { expect, test } from "bun:test";
import type { ResourceRef, DecisionEvent } from "@rolebook/core";
import {
	createDelegatedAttemptSealer,
	type AuthorizationDecisionMetadata,
	type DelegatedAttemptHandle,
	type DelegationGrantSession,
} from "@rolebook/sharing";
import {
	beginDelegatedWrite,
	commitDelegatedWrite,
	lookupDelegatedOutcome,
	recordDelegatedReceipt,
	resolveOutcome,
	type DelegatedOutcomeIdentity,
	type DelegatedOutcomeSession,
	type DelegatedReceiptBinding,
	type ResolvedOutcome,
} from "@rolebook/sharing/internal/delegation";
import { policy, service } from "./delegation-store-scenarios.js";

function required<T>(value: T | null): T {
	if (value === null) throw new Error("Expected an admitted attempt");
	return value;
}

interface Receipt {
	readonly receiptId: string;
	readonly result: unknown;
	readonly metadata: AuthorizationDecisionMetadata;
	readonly sealedAt: string;
}
interface Transaction {
	grants: DelegationGrantSession;
	decisions: NonNullable<DelegationGrantSession["decisionEvents"]>;
	session: DelegatedOutcomeSession;
	journalCounts(): Promise<{ decisions: number; audit: number; outbox: number }>;
	corruptProtected(identity: DelegatedOutcomeIdentity): Promise<void>;
	record(
		identity: DelegatedOutcomeIdentity,
		receipt: Receipt,
		binding?: DelegatedReceiptBinding,
	): Promise<void>;
}
const receiptOperations = {
	"protected.update": "protected.update.v1",
	"managed.update": "managed.update.v1",
	"managed.updates": "managed.update.batch.v1",
	"managed.delete": "managed.delete.v1",
	"managed.move": "managed.move.v1",
} as const;
type WriteProfile = keyof typeof receiptOperations;

export function journalScope(identity: DelegatedOutcomeIdentity) {
	if (identity.profile === "check") throw new Error("Expected a write profile");
	return {
		operation: receiptOperations[identity.profile],
		environmentId: "test",
		scopeId: identity.tenantId,
		actorId: identity.actor.id,
		actorType: identity.actor.type,
		idempotencyKey: identity.idempotencyKey,
	};
}

export function delegatedJournalScenarios(
	transaction: <T>(fn: (ports: Transaction) => Promise<T>) => Promise<T>,
	options: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly authorityEpoch: string;
		readonly attempts: Parameters<typeof createDelegatedAttemptSealer>[0];
		readonly readDecisions: () => Promise<readonly DecisionEvent[]>;
		readonly resolve: (token: DelegatedAttemptHandle) => Promise<ResolvedOutcome>;
	},
) {
	const { tenantId, actor, authorityEpoch } = options;
	const attempts = createDelegatedAttemptSealer(options.attempts);
	const runFresh = <T>(fn: (session: DelegatedOutcomeSession) => Promise<T>) =>
		transaction(({ session }) => fn(session));
	const attempt = async (
		idempotencyKey: string,
		subject: string,
		intent = "a",
		profile: WriteProfile = "managed.update",
	) => {
		const identity = {
			tenantId,
			actor,
			representedSubject: { type: "user", id: subject },
			profile,
			idempotencyKey,
		} as const;
		const token = required(await attempts.issue(identity, intent));
		const open = async () => required(await attempts.open(token, { tenantId, actor }));
		const resolve = () => options.resolve(token);
		const lookup = async () => {
			const opened = await open();
			return runFresh((session) => lookupDelegatedOutcome({ ...opened, session }));
		};
		const commit = async (
			which: "both" | "protected" | "delegated" | "direct" | "lost",
			grantId?: string,
		) => {
			const opened = await open();
			return transaction(async ({ record, session: realSession, decisions, grants }) => {
				const session =
					which === "lost"
						? {
								...realSession,
								async insertOutcome() {
									return false;
								},
							}
						: realSession;
				const dispatch = {
					mode: "delegated",
					representedSubject: identity.representedSubject,
					actor,
					grantId,
					audience: "aud",
				};
				const found = grantId
					? await beginDelegatedWrite({
							...opened,
							session,
							grantSession: async () => grants,
							service,
							dispatch,
						})
					: await lookupDelegatedOutcome({ ...opened, session });
				if (found.status === "found" && found.kind === "receipt") return found.receipt as Receipt;
				if (found.status !== "new" && found.status !== "none")
					throw new Error("expected an admitted empty pair");
				const anchor = { type: "document", id: "target" };
				const clock = await session.sealInstant();
				let witness: import("../src/delegated-authority-types.js").DelegationWitness = {
					schema: "rolebook/delegation-witness/v1",
					chain: [{ id: "g", incarnation: "gi", revision: 1, expiresAt: clock + 60000 }],
					chainExpiresAt: clock + 60000,
				};
				if (found.status === "new") {
					const locked = await found.lockChain({
						policy,
						tuples: [
							{
								permission: "document:update",
								resource: anchor,
								incarnationId: "inc",
								ancestry: [],
							},
						],
						resolveAnchor: async (r) =>
							r.type === anchor.type && r.id === anchor.id ? { incarnationId: "inc" } : undefined,
					});
					if (!locked.ok) throw new Error(locked.reason);
					witness = locked.witness;
				}
				const at = await session.sealInstant();
				const sealedAt = new Date(at).toISOString();
				const receipt: Receipt = {
					receiptId: crypto.randomUUID(),
					result: { updated: true },
					sealedAt,
					metadata: {
						schemaVersion: 1,
						scopeId: tenantId,
						authorityEpoch: opened.gate.epoch,
						policyVersion: "p",
						revisions: [{ domain: "policy", scope: "prod", revision: "1" }],
						evaluatedAt: sealedAt,
						consistency: {
							mode: "consistentLocalSnapshot",
							snapshotId: "s",
							snapshotObservedAt: sealedAt,
						},
					},
				};
				const binding: DelegatedReceiptBinding = {
					dispatchMode: "delegated",
					profile: identity.profile,
					representedSubject: identity.representedSubject,
					delegatedLookupKey: opened.handle.identity.lookupKey,
					intentDigest: opened.handle.intentDigest,
				};
				const input = {
					...opened,
					session,
					receipt,
					proof: found.proof,
					startedAt: at,
					deadline: Math.min(at + 60000, witness.chainExpiresAt),
					witness,
				};
				if (which === "both" || which === "lost") {
					const { sealedAt: _initialTime, ...payload } = receipt;
					const sealed = await commitDelegatedWrite(
						{ ...input, receipt: payload },
						{
							resources:
								which === "lost"
									? Array.from({ length: 32 }, (_, i) => ({ type: "doc", id: String(i) }))
									: [{ type: "doc", id: "target" }],
							seal: session.sealInstant,
							appendDecision: (event) => decisions.append(event),
							recordProtected: (final, bound) => record(identity, final as Receipt, bound),
						},
					);
					return { ...payload, sealedAt: new Date(sealed.sealedAt).toISOString() };
				}
				if (which === "delegated") await recordDelegatedReceipt(input);
				else await record(identity, receipt, which === "direct" ? undefined : binding);
				return receipt;
			});
		};
		return { lookup, resolve, commit, token, open, identity };
	};

	test("each write profile records its native protected operation, attributed decision and replayable pair", async () => {
		const profiles = Object.keys(receiptOperations) as WriteProfile[];
		const before = await transaction(({ journalCounts }) => journalCounts());
		for (const profile of profiles) {
			const candidate = await attempt(crypto.randomUUID(), "A", "change", profile);
			const receipt = await candidate.commit("both");
			expect(await candidate.resolve()).toEqual({ status: "receipt", receipt });
			expect(await candidate.lookup()).toMatchObject({ status: "found", kind: "receipt", receipt });
		}
		expect(await transaction(({ journalCounts }) => journalCounts())).toEqual({
			decisions: before.decisions + profiles.length,
			audit: before.audit,
			outbox: before.outbox + profiles.length,
		});
		const events = await options.readDecisions();
		for (const profile of profiles) {
			expect(events).toContainEqual(
				expect.objectContaining({
					tenantId,
					actor,
					subject: { type: "user", id: "A" },
					operation: profile,
					resource: { type: "doc", id: "target" },
					surface: "sharing.protectedWrite",
					guarantee: "strict",
					outcome: "allowed",
					code: "APPLIED",
					delegationChain: [{ grantId: "g", incarnation: "gi", revision: 1 }],
				}),
			);
		}
	});
	test("losing the delegated slot rolls back its protected receipt and decision event", async () => {
		const a = await attempt(crypto.randomUUID(), "A", "change", "managed.updates");
		const before = await transaction(({ journalCounts }) => journalCounts());
		await expect(a.commit("lost")).rejects.toThrow("lost its outcome");
		expect(await transaction(({ journalCounts }) => journalCounts())).toEqual(before);
		expect((await a.lookup()).status).toBe("none");
		await a.commit("both");
		expect(await transaction(({ journalCounts }) => journalCounts())).toEqual({
			decisions: before.decisions + 1,
			audit: before.audit,
			outbox: before.outbox + 1,
		});
	});
	test("committed paired receipts replay after the issuing grant narrows, expires or is revoked", async () => {
		const subject = { type: "user", id: "subject" };
		const operation = {
			profile: "managed.update",
			permission: "document:update",
			fields: { resourceWide: true, exact: [] },
		};
		for (const change of ["narrow", "expire", "revoke"]) {
			const grant = await transaction(async ({ grants }) => {
				const at = await grants.sealInstant();
				const result = await service.issueRoot({
					session: grants,
					tenantId,
					trustedActor: subject,
					dispatch: { mode: "direct" as const },
					policy,
					eligible: async () => true,
					resolveAnchor: async () => ({ incarnationId: "inc" }),
					request: {
						delegate: actor,
						audience: "aud",
						maxOnwardHops: 1,
						bounds: {
							operations: [
								operation,
								{
									profile: "managed.delete",
									permission: "document:delete",
									fields: { resourceWide: true, exact: [] },
								},
							],
							modes: ["write"],
							anchors: [
								{
									resource: { type: "document", id: "target" },
									appliesTo: "self",
									incarnationId: "inc",
								},
							],
							notBefore: at - 1000,
							expiresAt: at + (change === "expire" ? 1000 : 60000),
						},
					},
				});
				if (!result.ok) throw new Error(result.reason);
				return result.grant;
			});
			const a = await attempt(crypto.randomUUID(), subject.id);
			const receipt = await a.commit("both", grant.id);
			if (change === "expire")
				await Bun.sleep(Math.max(0, grant.bounds.expiresAt - Date.now()) + 1);
			else
				await transaction(async ({ grants }) => {
					const args = {
						session: grants,
						tenantId,
						trustedActor: subject,
						dispatch: { mode: "direct" as const },
						grantId: grant.id,
					};
					const result =
						change === "narrow"
							? await service.narrow({
									...args,
									policy,
									expectedRevision: 1,
									request: {
										bounds: {
											...grant.bounds,
											operations: grant.bounds.operations.filter(
												(op) => op.profile === "managed.delete",
											),
										},
									},
								})
							: await service.revoke(args);
					expect(result.ok).toBe(true);
				});
			const fresh = await attempt(crypto.randomUUID(), subject.id);
			await expect(fresh.commit("both", grant.id)).rejects.toThrow();
			expect((await fresh.lookup()).status).toBe("none");
			expect(await a.commit("both", grant.id)).toEqual(receipt);
			expect(await a.resolve()).toEqual({ status: "receipt", receipt });
		}
	});
	test("concurrent resolutions of competing intents converge on one terminal void", async () => {
		const key = crypto.randomUUID();
		const a = await attempt(key, "A");
		const changed = await attempt(key, "A", "changed");
		const results = await Promise.all([a.resolve(), changed.resolve()]);
		expect(results.map((r) => r.status).sort()).toEqual(["conflict", "void"]);
		expect(await Promise.all([a.resolve(), changed.resolve()])).toEqual(results);
	});
	test("a losing void insertion rereads both journals and preserves the winner", async () => {
		const a = await attempt(crypto.randomUUID(), "A");
		const outcome = await resolveOutcome({
			token: a.token,
			actor,
			tenantId,
			attempts,
			eligible: async () => true,
			runFresh: (fn) =>
				transaction(async ({ session }) => {
					let protectedReads = 0;
					const read = session.readProtectedSlot;
					if (!read) throw new Error("Missing protected slot reader");
					const result = await fn({
						...session,
						readProtectedSlot: (identity) => {
							protectedReads++;
							return read(identity);
						},
						insertOutcome: async (row) => {
							expect(await session.insertOutcome(row)).toBe(true);
							return false;
						},
					});
					expect(protectedReads).toBe(2);
					return result;
				}),
		});
		expect(outcome).toEqual({ status: "void" });
	});
	test("a terminal void survives another subject committing in the shared protected slot", async () => {
		const id = crypto.randomUUID(),
			a = await attempt(id, "A"),
			b = await attempt(id, "B"),
			changed = await attempt(id, "A", "changed");
		expect((await a.lookup()).status).toBe("none");
		expect(await a.resolve()).toEqual({ status: "void" });
		expect(await changed.resolve()).toEqual({ status: "conflict" });
		const receipt = await b.commit("both");
		expect(await a.resolve()).toEqual({ status: "void" });
		expect(await a.lookup()).toMatchObject({ status: "found", kind: "void" });
		expect(await changed.resolve()).toEqual({ status: "conflict" });
		expect(await changed.lookup()).toEqual({ status: "conflict" });
		expect(await b.resolve()).toEqual({ status: "receipt", receipt });
		const other = await attempt(id, "B", "changed");
		expect(await other.resolve()).toEqual({ status: "conflict" });
	});
	test("a void paired with its own protected effect or unreadable metadata becomes unavailable for both intents", async () => {
		const key = crypto.randomUUID(),
			a = await attempt(key, "A"),
			changed = await attempt(key, "A", "changed");
		expect(await a.resolve()).toEqual({ status: "void" });
		const { handle } = await a.open();
		await transaction(async ({ record }) => {
			const at = new Date().toISOString();
			await record(
				a.identity,
				{
					receiptId: crypto.randomUUID(),
					result: {},
					sealedAt: at,
					metadata: {
						schemaVersion: 1,
						scopeId: tenantId,
						authorityEpoch,
						policyVersion: "p",
						revisions: [{ domain: "policy", scope: "prod", revision: "1" }],
						evaluatedAt: at,
						consistency: {
							mode: "consistentLocalSnapshot",
							snapshotId: "s",
							snapshotObservedAt: at,
						},
					},
				},
				{
					dispatchMode: "delegated",
					profile: a.identity.profile,
					representedSubject: a.identity.representedSubject,
					delegatedLookupKey: handle.identity.lookupKey,
					intentDigest: handle.intentDigest,
				},
			);
		});
		for (const candidate of [a, changed]) {
			expect(await candidate.resolve()).toEqual({ status: "unavailable" });
			await expect(candidate.lookup()).rejects.toThrow("unavailable");
		}
		await transaction(({ corruptProtected }) => corruptProtected(a.identity));
		for (const candidate of [a, changed, await attempt(key, "B")]) {
			expect(await candidate.resolve()).toEqual({ status: "unavailable" });
			await expect(candidate.lookup()).rejects.toThrow("unavailable");
		}
	});
	test("mismatched receipt intent conflicts even when its protected row cannot be verified", async () => {
		const key = crypto.randomUUID(),
			a = await attempt(key, "A"),
			changed = await attempt(key, "A", "change");
		await a.commit("both");
		await transaction(({ corruptProtected }) => corruptProtected(a.identity));
		expect(await a.resolve()).toEqual({ status: "unavailable" });
		expect(await changed.resolve()).toEqual({ status: "conflict" });
		expect(await changed.lookup()).toEqual({ status: "conflict" });
	});
	test("orphan receipts and occupied direct slots never permit an effect or void", async () => {
		for (const which of ["direct", "protected", "delegated"] as const) {
			const id = crypto.randomUUID(),
				a = await attempt(id, "A"),
				changed = await attempt(id, "A", "changed"),
				b = await attempt(id, "B");
			await a.commit(which);
			if (which === "direct") {
				expect(await a.resolve()).toEqual({ status: "conflict" });
				expect(await a.lookup()).toEqual({ status: "conflict" });
			} else {
				expect(await a.resolve()).toEqual({ status: "unavailable" });
				await expect(a.lookup()).rejects.toThrow("unavailable");
				if (which === "protected") {
					expect(await changed.resolve()).toEqual({ status: "unavailable" });
					await expect(changed.lookup()).rejects.toThrow("unavailable");
					expect(await b.resolve()).toEqual({ status: "conflict" });
				} else expect(await changed.resolve()).toEqual({ status: "conflict" });
			}
		}
	});
}
