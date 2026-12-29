import { bindGrantRollback } from "./decision-store.js";
import type {
	DelegationGrantSession,
	DelegationAuditEvent,
	GrantWriteReceipt,
	GrantWriteKey,
} from "./delegated-grant-service.js";
import type { DelegationGrantRow } from "./delegated-grants.js";

interface TransactionHooks {
	readonly store: object;
	readonly commit: (() => void)[];
	readonly close: (() => void)[];
}
/** Holds an entry exactly while the transaction's callback runs. */
const openTransactions = new WeakMap<DelegationGrantSession, TransactionHooks>();

/** Throws unless `session` is a memory transaction whose callback is still running. */
export function assertOpenMemoryGrantSession(session: DelegationGrantSession): TransactionHooks {
	const hooks = openTransactions.get(session);
	if (!hooks) throw new TypeError("Not an open transaction of createMemoryDelegationGrantStore()");
	return hooks;
}

/** Publishes state that belongs to one open memory transaction exactly when it commits. */
export function onMemoryGrantCommit(session: DelegationGrantSession, publish: () => void): void {
	assertOpenMemoryGrantSession(session).commit.push(publish);
}

/** Runs `close` when the transaction's callback ends, whether it then commits or rolls back. */
export function onMemoryGrantClose(session: DelegationGrantSession, close: () => void): void {
	assertOpenMemoryGrantSession(session).close.push(close);
}

/**
 * Process-local, in-memory grant store for tests and local development.
 * Writers serialize and publish their complete snapshot on commit.
 */
export function createMemoryDelegationGrantStore(clock: () => number = Date.now) {
	const store = {};
	let rows = new Map<string, DelegationGrantRow>();
	let receipts = new Map<string, GrantWriteReceipt & { readonly createdAt: number }>();
	let audit: DelegationAuditEvent[] = [];
	let tail = Promise.resolve();
	const grantKey = (tenant: string, id: string) => JSON.stringify([tenant, id]);
	const writeKey = (k: GrantWriteKey) =>
		JSON.stringify([k.tenantId, k.actor.type, k.actor.id, k.op, k.idempotencyKey]);
	return {
		auditEvents: () => audit.map((e) => ({ ...e })),
		transaction<T>(work: (session: DelegationGrantSession) => Promise<T>): Promise<T> {
			const result = tail.then(async () => {
				const grants = new Map(rows),
					writes = new Map(receipts),
					events = [...audit];
				const revoke = (tenant: string, at: number, match: (r: DelegationGrantRow) => boolean) => {
					let count = 0;
					for (const [key, row] of grants)
						if (row.tenantId === tenant && row.revokedAt === null && match(row)) {
							grants.set(key, Object.freeze({ ...row, revokedAt: at }));
							count++;
						}
					return count;
				};
				const session: DelegationGrantSession = {
					sealInstant: async () => clock(),
					readWrite: async (k) => writes.get(writeKey(k)),
					async claimWrite(k, r, createdAt) {
						const key = writeKey(k);
						if (writes.has(key)) return false;
						writes.set(key, Object.freeze({ ...r, createdAt }));
						return true;
					},
					readGrant: async (t, id) => grants.get(grantKey(t, id)),
					lockGrants: async (t, ids) => ids.map((id) => grants.get(grantKey(t, id))),
					async insertGrant(row) {
						const key = grantKey(row.tenantId, row.id);
						if (grants.has(key)) throw new Error("Duplicate grant");
						grants.set(key, Object.freeze({ ...row }));
					},
					async updateGrant(row, expected) {
						const key = grantKey(row.tenantId, row.id);
						if (grants.get(key)?.revision !== expected) return false;
						grants.set(key, Object.freeze({ ...row }));
						return true;
					},
					// Exact because delegation chains are bounded to maxChainLength === 2 (root + one child hop).
					revokeSubtree: async (t, id, at) =>
						revoke(t, at, (r) => r.id === id || r.parentId === id || r.rootId === id),
					revokeDeeperThan: async (t, id, d, at) =>
						revoke(t, at, (r) => r.rootId === id && r.depth > d),
					async appendAudit(e) {
						events.push(Object.freeze({ ...e }));
					},
					async listGrants(q) {
						return [...grants.values()]
							.filter(
								(r) =>
									r.tenantId === q.tenantId &&
									r.audience === q.audience &&
									((q.role !== "issuer" &&
										r.rootSubjectType === q.actor.type &&
										r.rootSubjectId === q.actor.id) ||
										(q.role !== "representedSubject" &&
											r.issuerType === q.actor.type &&
											r.issuerId === q.actor.id)) &&
									(q.role
										? (q.includeRevoked || r.revokedAt === null) &&
											(q.includeExpired || r.expiresAt > q.now)
										: q.includeInactive ||
											(r.revokedAt === null && r.notBefore <= q.now && r.expiresAt > q.now)) &&
									Buffer.compare(Buffer.from(r.id), Buffer.from(q.after)) > 0,
							)
							.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)))
							.slice(0, q.take);
					},
				};
				let failed: { error: unknown } | undefined;
				bindGrantRollback(session, (error) => {
					failed = { error };
				});
				const hooks: TransactionHooks = { store, commit: [], close: [] };
				openTransactions.set(session, hooks);
				let answer: T;
				try {
					answer = await work(session);
				} finally {
					openTransactions.delete(session);
					for (const close of hooks.close) close();
				}
				if (failed) throw failed.error;
				for (const publish of hooks.commit) publish();
				// Detach committed state from any retained transaction methods.
				rows = new Map(grants);
				receipts = new Map(writes);
				audit = [...events];
				return answer;
			});
			tail = result.then(
				() => {},
				() => {},
			);
			return result;
		},
	};
}
