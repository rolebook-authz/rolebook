import type { CapturedBinding } from "./membership-binding-config.js";
import type { BindingPgPool } from "./membership-binding.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import {
	captureLifecycleHooks,
	captureLifecycleRequest,
	type Action,
	type RolebookLifecycleHooks,
	type RolebookMembershipLifecycle,
	type RolebookLifecycleResult,
} from "./membership-lifecycle-authority.js";
import { withReadmission, type LifecyclePlan } from "./membership-lifecycle-plan.js";
import { Refusal, requireFact } from "./membership-reconciliation-layout.js";
import { createMembershipReconciliationOwner } from "./membership-runtime.js";
import type { BoundOperator, ReconciliationSeal } from "./tenancy-contract.js";
export {
	captureLifecycleHooks,
	captureLifecycleRequest,
} from "./membership-lifecycle-authority.js";
export type {
	RolebookLifecycleHooks,
	RolebookMembershipLifecycle,
	RolebookLifecycleInput,
	RolebookHoldInput,
	RolebookLifecycleResult,
	RolebookLifecycleContext,
	RolebookLifecycleApproval,
} from "./membership-lifecycle-authority.js";

export function createMembershipLifecycle(options: {
	binding: CapturedBinding;
	seal: ReconciliationSeal;
	connection: BindingPgPool | InspectionSqliteDatabase;
	executor: object;
	reconcile: BoundOperator["reconcile"];
	hooks?: RolebookLifecycleHooks | undefined;
	authorize?: () => void;
}): RolebookMembershipLifecycle {
	const { binding, seal, connection, executor, reconcile, authorize = () => {} } = options;
	const hooks = options.hooks === undefined ? undefined : captureLifecycleHooks(options.hooks);
	const owner = createMembershipReconciliationOwner(binding, seal, connection, executor);
	async function run(action: Action, input: unknown): Promise<RolebookLifecycleResult> {
		try {
			const request = captureLifecycleRequest(action, input);
			requireFact(hooks, "authorization_required");
			const deadline = performance.now() + 15000;
			// A serialization retry must not silently retarget a newer approval or hold epoch.
			let pinned: string | undefined;
			const result = await owner.phase(
				Object.freeze({
					phase: "lifecycle",
					pin(fingerprint: string) {
						pinned ??= fingerprint;
						requireFact(pinned === fingerprint, "conflict");
					},
					request,
					hooks,
					authorize,
					remainingMs: () => Math.floor(deadline - performance.now()),
				}),
			);
			requireFact("ctx" in result);
			const { ctx, readmission, result: answer } = result as LifecyclePlan;
			if (action === "suspend" || readmission) {
				try {
					await hooks.invalidateSessions(ctx);
				} catch {
					return Object.freeze({ status: "invalidation_pending" });
				}
			}
			if (!readmission) return Object.freeze(answer);
			if (readmission.cancelRejoin) {
				const cancelDeadline = performance.now() + 15000;
				const cancelled = await owner.phase(
					Object.freeze({
						phase: "cancelRejoin",
						readmission,
						authorize,
						remainingMs: () => Math.floor(cancelDeadline - performance.now()),
					}),
				);
				requireFact("status" in cancelled && cancelled.status === "retired");
				return Object.freeze({ status: "retired" });
			}
			return await withReadmission(readmission, async () => {
				const start = await reconcile("start", readmission.mandate);
				if (start.status !== "blocked") return start;
				const step = await reconcile("step", readmission.mandate);
				return step.status === "blocked" ? reconcile("finish", readmission.mandate) : step;
			});
		} catch (error) {
			if (error instanceof Refusal)
				return Object.freeze({ status: "refused", reason: error.reason });
			throw error;
		}
	}
	return Object.freeze<RolebookMembershipLifecycle>({
		suspend: (input) => run("suspend", input),
		clearHold: (input) => run("clearHold", input),
		resume: (input) => run("resume", input),
		retire: (input) => run("retire", input),
		readmit: (input) => run("readmit", input),
	});
}
