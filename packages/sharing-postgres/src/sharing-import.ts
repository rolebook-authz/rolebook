import {
	captureImportData,
	writeSharingImport,
	type ImportChunkCommand,
	type ImportRollbackCommand,
	type ImportAuthorityFence,
	type ImportSession,
	type SharingImportResult,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { readPostgresSealTime } from "./authorization-clock.js";
import { refusePostgresGraphLifecycle } from "./group-graph-fence.js";
import { quoteIdentifier, sharingTables } from "./schema.js";
import { type SerializablePostgresTransaction, withSerializableRetry } from "./sql.js";
import { flatWriterBarrier, canonicalPostgresId } from "./statements.js";
function run(
	adapter: PostgresSharingAdapter,
	input: ImportChunkCommand,
	fence: ImportAuthorityFence<SerializablePostgresTransaction>,
	rollback: boolean,
) {
	const command = captureImportData(input);
	const context = getPostgresAdapterAuthority(adapter);
	if (
		!context ||
		context.descriptor.governance ||
		context.options.governanceGate ||
		context.options.governanceBinding
	)
		throw new Error("CONFLICT");
	const receiptTable = quoteIdentifier(sharingTables(context.descriptor).importReceipt);
	const importContext = {
		...context,
		profileClaim: {
			...context.profileClaim,
			sharingTables: [...context.profileClaim.sharingTables, receiptTable],
		},
	};
	return withSerializableRetry(
		context.sql,
		async (tx) => {
			const policyFence = context.options.fencePolicy;
			const session: ImportSession<SerializablePostgresTransaction> = {
				transaction: tx,
				...(policyFence && {
					policyFence: (tenantId, expectedPolicy) =>
						policyFence({ executor: tx, tenantId, expectedPolicy }),
				}),
				tables: context,
				resourceType: context.descriptor.resourceType,
				groupSubjectTypes: context.groupSubjectTypes,
				receiptTable,
				query: (sql, values) => {
					let position = 0;
					return tx.query(
						sql.replaceAll("?", () => `$${++position}`),
						values,
					);
				},
				timestamp: (iso) => iso,
				now: () => readPostgresSealTime(tx),
				async barrier(tenant, resourceId) {
					await context.options.beforeMutationSnapshot?.({ executor: tx, tenantId: tenant });
					if (
						canonicalPostgresId(tenant, context.tenantSqlType) !== tenant ||
						canonicalPostgresId(resourceId, context.resourceSqlType) !== resourceId
					)
						throw new Error("CONFLICT");
					await flatWriterBarrier(importContext, tx, [tenant]);
					await refusePostgresGraphLifecycle(context, tx, [tenant]);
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
		context.options.serializableRetry,
	);
}
export function importSharingResourcesInTransaction(
	adapter: PostgresSharingAdapter,
	input: ImportChunkCommand,
	fence: ImportAuthorityFence<SerializablePostgresTransaction>,
): Promise<SharingImportResult> {
	return run(adapter, input, fence, false);
}
export function rollbackSharingImportInTransaction(
	adapter: PostgresSharingAdapter,
	input: ImportRollbackCommand,
	fence: ImportAuthorityFence<SerializablePostgresTransaction>,
): Promise<SharingImportResult> {
	return run(adapter, input, fence, true);
}
