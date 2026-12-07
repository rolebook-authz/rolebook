import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryOptions,
	type OutboxDeliveryWorkerWithDiagnostics,
} from "@rolebook/sharing";
import {
	createPostgresProtectedWriteOutbox,
	type ProtectedWriteOperator,
} from "./protected-write-outbox.js";
import type { ParameterizedSqlExecutor } from "./sql.js";
/** Trusted run-once delivery facade; the caller supplies and authorizes the sink and operator. */
export function createPostgresProtectedWriteDeliveryWorker(
	options: OutboxDeliveryOptions & {
		readonly executor: ParameterizedSqlExecutor;
		readonly tablePrefix: string;
		readonly environmentId: string;
		readonly operator?: ProtectedWriteOperator;
	},
): OutboxDeliveryWorkerWithDiagnostics {
	const outbox = createPostgresProtectedWriteOutbox(options);
	return createOutboxDeliveryWorker({
		outbox,
		batchSize: options.batchSize,
		leaseMs: options.leaseMs,
		deliveryTimeoutMs: options.deliveryTimeoutMs,
		deliver: options.deliver,
		diagnostics: options.diagnostics,
	});
}
