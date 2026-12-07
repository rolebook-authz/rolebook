import {
	captureImportData,
	writeSharingImport,
	type ImportChunkCommand,
	type ImportRollbackCommand,
	type ImportAuthorityFence,
	type ImportSession,
	type SharingImportResult,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority, type SqliteSharingAdapter } from "./adapter.js";
import { readSqliteAuthorizationClock } from "./authorization-clock.js";
import { assertWritableConnection } from "./connection.js";
import { refuseSqliteGraphLifecycle } from "./group-graph-fence.js";
import { flatWriterBarrier } from "./hierarchy-store.js";
import { quoteIdentifier, sharingTables } from "./schema.js";
import { type ImmediateSqliteTransaction, withImmediateRetry } from "./sql.js";
function run(
	adapter: SqliteSharingAdapter,
	input: ImportChunkCommand,
	fence: ImportAuthorityFence<ImmediateSqliteTransaction>,
	rollback: boolean,
) {
	const command = captureImportData(input);
	const context = getSqliteAdapterAuthority(adapter);
	if (
		!context ||
		context.descriptor.governance ||
		context.options.governanceGate ||
		context.options.governanceBinding
	)
		throw new Error("CONFLICT");
	return withImmediateRetry(
		context.sql,
		async (tx) => {
			const policyFence = context.options.fencePolicy;
			const session: ImportSession<ImmediateSqliteTransaction> = {
				transaction: tx,
				...(policyFence && {
					policyFence: (tenantId, expectedPolicy) =>
						policyFence({ executor: tx, tenantId, expectedPolicy }),
				}),
				tables: context,
				resourceType: context.descriptor.resourceType,
				groupSubjectTypes: context.groupSubjectTypes,
				receiptTable: quoteIdentifier(["main", sharingTables(context.descriptor).importReceipt]),
				query: (sql, values) => tx.query(sql, values),
				timestamp: Date.parse,
				now: async () => (await readSqliteAuthorizationClock(tx)).evaluatedAt,
				async barrier(tenant) {
					await assertWritableConnection(tx);
					await flatWriterBarrier(context, tx, [tenant]);
					await refuseSqliteGraphLifecycle(context, tx, [tenant]);
				},
				lock: (tenantId, subjects, ownerCandidates) =>
					context.options.lockEligibleSubjects({
						executor: tx,
						tenantId,
						subjects,
						ownerCandidates,
					}),
			};
			return writeSharingImport(session, command, fence, rollback);
		},
		context.options.busyRetry,
	);
}
export function importSharingResourcesInTransaction(
	adapter: SqliteSharingAdapter,
	input: ImportChunkCommand,
	fence: ImportAuthorityFence<ImmediateSqliteTransaction>,
): Promise<SharingImportResult> {
	return run(adapter, input, fence, false);
}
export function rollbackSharingImportInTransaction(
	adapter: SqliteSharingAdapter,
	input: ImportRollbackCommand,
	fence: ImportAuthorityFence<ImmediateSqliteTransaction>,
): Promise<SharingImportResult> {
	return run(adapter, input, fence, true);
}
