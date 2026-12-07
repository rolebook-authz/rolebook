import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryOptions,
	type OutboxDeliveryWorkerWithDiagnostics,
} from "@rolebook/sharing";
import {
	createSqliteProtectedWriteOutbox,
	type ProtectedWriteOperator,
} from "./protected-write-outbox.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";
/** Trusted run-once delivery facade; the caller supplies and authorizes the sink and operator. */
export function createSqliteProtectedWriteDeliveryWorker(
	options: OutboxDeliveryOptions & {
		readonly executor: ParameterizedSqliteExecutor;
		readonly tablePrefix: string;
		readonly environmentId: string;
		readonly operator?: ProtectedWriteOperator;
	},
): OutboxDeliveryWorkerWithDiagnostics {
	const outbox = createSqliteProtectedWriteOutbox(options);
	return createOutboxDeliveryWorker({
		outbox,
		batchSize: options.batchSize,
		leaseMs: options.leaseMs,
		deliveryTimeoutMs: options.deliveryTimeoutMs,
		deliver: options.deliver,
		diagnostics: options.diagnostics,
	});
}
