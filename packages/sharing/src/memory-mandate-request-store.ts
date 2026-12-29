import type { DelegationGrantSession } from "./delegated-grant-service.js";
import type {
	MandateRequestRow,
	MandateRequestRunScope,
	MandateRequestSession,
	MandateRequestStore,
} from "./mandate-request-store.js";
import {
	assertOpenMemoryGrantSession,
	onMemoryGrantClose,
	onMemoryGrantCommit,
} from "./memory-grant-store.js";

/**
 * Process-local, in-memory request store for tests and local development. It binds on first use to
 * one `createMemoryDelegationGrantStore()` instance, rejects transactions from any other store, and
 * publishes requests and grants together or not at all. A session is unusable once that
 * transaction's callback ends.
 */
export function createMemoryMandateRequestStore(): MandateRequestStore<DelegationGrantSession> {
	let boundStore: object | undefined;
	let rows = new Map<string, MandateRequestRow>();
	const drafts = new WeakMap<DelegationGrantSession, Map<string, MandateRequestRow>>();
	const keyOf = (tenantId: string, requestId: string) => JSON.stringify([tenantId, requestId]);
	const ofRun = (row: MandateRequestRow, scope: MandateRequestRunScope) =>
		row.tenantId === scope.tenantId &&
		row.audience === scope.audience &&
		row.originRunId === scope.originRunId;
	const findRowByKey = (
		map: Map<string, MandateRequestRow>,
		scope: MandateRequestRunScope,
		idempotencyKey: string,
	) => [...map.values()].find((row) => ofRun(row, scope) && row.idempotencyKey === idempotencyKey);
	return Object.freeze({
		async session(tx: DelegationGrantSession): Promise<MandateRequestSession> {
			const { store } = assertOpenMemoryGrantSession(tx);
			if (boundStore === undefined) boundStore = store;
			else if (boundStore !== store)
				throw new TypeError(
					"Memory mandate request store cannot be shared across createMemoryDelegationGrantStore() instances",
				);
			let draft = drafts.get(tx);
			if (!draft) {
				draft = new Map(rows);
				const committed = draft;
				onMemoryGrantCommit(tx, () => {
					rows = new Map(committed);
				});
				onMemoryGrantClose(tx, () => drafts.delete(tx));
				drafts.set(tx, draft);
			}
			const own = draft;
			/** The transaction's rows. A handle kept past the transaction reaches nothing. */
			const open = () => {
				assertOpenMemoryGrantSession(tx);
				return own;
			};
			const read = async (tenantId: string, requestId: string) =>
				open().get(keyOf(tenantId, requestId));
			const findByKey = async (scope: MandateRequestRunScope, idempotencyKey: string) =>
				findRowByKey(open(), scope, idempotencyKey);
			return Object.freeze({
				read,
				// Memory transactions run one at a time, so reading a row already excludes every writer.
				lock: read,
				findByKey,
				async countPending(scope, now) {
					return [...open().values()].filter(
						(row) => ofRun(row, scope) && row.state === "pending" && row.expiresAt > now,
					).length;
				},
				async insert(row) {
					const map = open();
					const key = keyOf(row.tenantId, row.requestId);
					if (map.has(key) || findRowByKey(map, row, row.idempotencyKey)) return false;
					map.set(key, Object.freeze({ ...row }));
					return true;
				},
				async settle({ tenantId, requestId, state, grantId, decidedAt }) {
					const key = keyOf(tenantId, requestId);
					const row = open().get(key);
					if (row?.state !== "pending") return false;
					open().set(key, Object.freeze({ ...row, state, grantId, decidedAt }));
					return true;
				},
				async listPending(query) {
					return [...open().values()]
						.filter(
							(row) =>
								row.tenantId === query.tenantId &&
								row.audience === query.audience &&
								row.restoreEpoch === query.restoreEpoch &&
								row.resourceType === query.resourceType &&
								row.ownerType === query.owner.type &&
								row.ownerId === query.owner.id &&
								row.state === "pending" &&
								row.expiresAt > query.now &&
								Buffer.compare(Buffer.from(row.requestId), Buffer.from(query.after)) > 0,
						)
						.sort((a, b) => Buffer.compare(Buffer.from(a.requestId), Buffer.from(b.requestId)))
						.slice(0, query.take);
				},
			} satisfies MandateRequestSession);
		},
	});
}
