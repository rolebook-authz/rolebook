import type { DecisionEvent, DecisionEventSink } from "@rolebook/core";
import type { DelegatedDecision } from "./delegated-authority-types.js";
import {
	evaluateDelegated,
	RestoreEpochClosed,
	type DelegatedCheckInput,
} from "./delegated-check.js";
import type { DelegationGrantSession } from "./delegated-grant-service.js";
import { AuditUnavailableError } from "./errors.js";
import { isLeaseGate, type AdmittedRestoreEpochGate } from "./restore-epoch.js";
import { safeReport } from "./safe-report.js";

export type StrictCheckLoader<Tx> = (
	tx: Tx,
) =>
	| Omit<DelegatedCheckInput, "session" | "decisionAudit">
	| Promise<Omit<DelegatedCheckInput, "session" | "decisionAudit">>;
export interface StrictCheckAdapter<Tx> {
	checkDelegatedStrict(
		load: StrictCheckLoader<Tx>,
		options?: {
			readonly deadlineMs?: number;
			readonly onInternalError?: (error: unknown) => void;
			/**
			 * A gate from `toRestoreEpochGate()` for the checked tenant. The lease is checked before the
			 * decision event is appended and again as the transaction's last statement before `COMMIT`.
			 * A closed lease, or one for another tenant, rolls back and answers `UNAVAILABLE`.
			 */
			readonly restoreEpochGate?: AdmittedRestoreEpochGate;
		},
	): Promise<DelegatedDecision>;
}
const strictChecks = new WeakSet<object>();
/** Whether this copy of the package created the function with `strictDelegatedCheck()`. */
export function isStrictDelegatedCheck(value: unknown): boolean {
	return typeof value === "function" && strictChecks.has(value);
}
export interface TelemetryCheckAdapter<Tx> {
	checkDelegatedWithTelemetry(
		load: StrictCheckLoader<Tx>,
		sink: DecisionEventSink,
	): Promise<DelegatedDecision>;
}
export function delegatedCheckWithTelemetry<Tx>(
	transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
	grantSession: (tx: Tx) => Promise<DelegationGrantSession>,
): TelemetryCheckAdapter<Tx>["checkDelegatedWithTelemetry"] {
	return async (load, sink) => {
		const { decision, event } = await transaction(async (tx) => {
			let event: DecisionEvent | undefined;
			const session = await grantSession(tx);
			const decision = await evaluateDelegated({ ...(await load(tx)), session }, (snapshot) => {
				event = snapshot;
			});
			return { decision, event };
		});
		if (event) {
			void Promise.resolve()
				.then(() => sink.append(event, { signal: new AbortController().signal }))
				.catch(() => {});
		}
		return decision;
	};
}
export function strictDelegatedCheck<Tx>(
	transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
	grantSession: (tx: Tx) => Promise<DelegationGrantSession>,
): StrictCheckAdapter<Tx>["checkDelegatedStrict"] {
	const check: StrictCheckAdapter<Tx>["checkDelegatedStrict"] = async (
		load,
		{ deadlineMs = 5000, onInternalError, restoreEpochGate } = {},
	) => {
		const unavailable = { allowed: false, code: "UNAVAILABLE" } as const;
		if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 30000) return unavailable;
		if (restoreEpochGate !== undefined && !isLeaseGate(restoreEpochGate)) return unavailable;
		const end = performance.now() + deadlineMs;
		let expired = false;
		let runningCallback = false;
		function checkpoint() {
			if (expired || performance.now() >= end) throw new AuditUnavailableError();
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				expired = true;
				if (!runningCallback) reject(new AuditUnavailableError());
			}, deadlineMs);
		});
		try {
			const committed = transaction(async (tx) => {
				checkpoint();
				runningCallback = true;
				try {
					const grants = await grantSession(tx);
					checkpoint();
					const evidence = grants.decisionEvents;
					if (!evidence) throw new AuditUnavailableError();
					const input = await load(tx);
					checkpoint();
					const decision = await evaluateDelegated(
						{
							...input,
							session: grants,
							decisionAudit: { mode: "strict", session: evidence },
						},
						undefined,
						checkpoint,
						restoreEpochGate,
					);
					if (
						restoreEpochGate &&
						(!(await restoreEpochGate.admitted()) ||
							!restoreEpochGate.validAt(await grants.sealInstant()))
					)
						throw new RestoreEpochClosed();
					checkpoint();
					return decision;
				} finally {
					runningCallback = false;
				}
			});
			// While the callback owns the transaction, expiry unwinds through its checkpoints.
			// Acquisition and COMMIT acknowledgement can time out independently.
			return await Promise.race([committed, deadline]);
		} catch (error) {
			if (!(error instanceof RestoreEpochClosed)) safeReport(onInternalError, error);
			return unavailable;
		} finally {
			clearTimeout(timer);
		}
	};
	strictChecks.add(check);
	return check;
}
