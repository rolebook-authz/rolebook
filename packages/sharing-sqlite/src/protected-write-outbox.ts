import { validOpaqueId } from "@rolebook/sharing";
import {
	createMutationJournal,
	captureOutboxOperator,
	type OutboxOperator,
	type OutboxOperatorAction,
	type OutboxDeadLetter,
	type OutboxClaim,
} from "./mutation-journal.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";

export type ProtectedWriteOutboxClaim = OutboxClaim;
export type ProtectedWriteDeadLetter = OutboxDeadLetter;
export type ProtectedWriteOperator = OutboxOperator;
export type ProtectedWriteOperatorAction = OutboxOperatorAction;
/** Trusted worker API. Deliver after commit, deduplicate eventId, then ACK the exact lease token. */
export function createSqliteProtectedWriteOutbox(options: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tablePrefix: string;
	readonly environmentId: string;
	/** Trusted caller attribution only; omitted identity is recorded as null. */
	readonly operator?: ProtectedWriteOperator;
}) {
	const executor = options.executor;
	const suppliedOperator = options.operator;
	if (suppliedOperator === null) throw new TypeError("Invalid outbox operator identity");
	const operator = captureOutboxOperator(suppliedOperator);
	const environmentId = options.environmentId;
	if (!validOpaqueId(environmentId)) throw new TypeError("Invalid outbox environment");
	const journal = createMutationJournal(options.tablePrefix);
	return Object.freeze({
		claim(input: {
			readonly limit: number;
			readonly leaseMs: number;
		}): Promise<readonly ProtectedWriteOutboxClaim[]> {
			return journal.claim(executor, environmentId, input.limit, input.leaseMs);
		},
		inspectPending(input: { readonly limit: number }) {
			return journal.inspectPending(executor, environmentId, input.limit);
		},
		retry(
			token: ProtectedWriteOutboxClaim["deliveryToken"],
			input: { readonly delayMs: number },
		): Promise<boolean> {
			const captured = {
				environmentId: token.environmentId,
				eventId: token.eventId,
				generation: token.generation,
			};
			if (captured.environmentId !== environmentId) return Promise.resolve(false);
			return journal.retry(executor, captured, input.delayMs);
		},

		claimForInspection(input: { readonly eventId: string; readonly leaseMs: number }) {
			return journal.claimForInspection(executor, environmentId, input.eventId, input.leaseMs);
		},
		quarantine(
			token: ProtectedWriteOutboxClaim["deliveryToken"],
			input: { readonly reason: string },
		) {
			const captured = {
				environmentId: token.environmentId,
				eventId: token.eventId,
				generation: token.generation,
			};
			if (captured.environmentId !== environmentId) return Promise.resolve(undefined);
			return journal.quarantine(executor, captured, input.reason, operator);
		},
		inspectOperatorActions(input: {
			readonly eventId: string;
			readonly limit: number;
			readonly afterGeneration?: string;
		}): Promise<readonly ProtectedWriteOperatorAction[]> {
			return journal.inspectOperatorActions(
				executor,
				environmentId,
				input.eventId,
				input.limit,
				input.afterGeneration,
			);
		},
		inspectDeadLetters(input: {
			readonly limit: number;
		}): Promise<readonly ProtectedWriteDeadLetter[]> {
			return journal.inspectDeadLetters(executor, environmentId, input.limit);
		},
		requeue(token: ProtectedWriteOutboxClaim["deliveryToken"]): Promise<boolean> {
			const captured = {
				environmentId: token.environmentId,
				eventId: token.eventId,
				generation: token.generation,
			};
			if (captured.environmentId !== environmentId) return Promise.resolve(false);
			return journal.requeue(executor, captured, operator);
		},

		acknowledge(token: ProtectedWriteOutboxClaim["deliveryToken"]): Promise<boolean> {
			const { environmentId: tokenEnvironment, eventId, generation } = token;
			if (tokenEnvironment !== environmentId) return Promise.resolve(false);
			return journal.acknowledge(executor, {
				environmentId: tokenEnvironment,
				eventId,
				generation,
			});
		},
	});
}
