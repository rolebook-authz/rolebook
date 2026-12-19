import {
	GovernanceLockRestart,
	HierarchyCommandOutcome,
	HierarchyControlOutcome,
} from "@rolebook/sharing/internal/transaction-runtime";
import { isRetryableBusyError } from "../../src/index.js";
import {
	isRecoverableRollbackOutcome,
	LifecycleRollbackOutcome,
	markRecoverableRollbackOutcome,
	ReceiptRollbackOutcome,
} from "../../src/sql.js";

/** Every reader that could turn a terminal error into a retry or an ordinary answer (6f). */
export const READERS = {
	isRetryableBusyError,
	isRecoverableRollbackOutcome,
	"LifecycleRollbackOutcome (withLifecycleTransaction)": (error: unknown) =>
		error instanceof LifecycleRollbackOutcome,
	"HierarchyCommandOutcome (hierarchy commands)": (error: unknown) =>
		error instanceof HierarchyCommandOutcome,
	"HierarchyControlOutcome (hierarchy control)": (error: unknown) =>
		error instanceof HierarchyControlOutcome,
	"GovernanceLockRestart (withGovernanceLockRestart)": (error: unknown) =>
		error instanceof GovernanceLockRestart,
} as const;

/** Every rollback-only signal this package and @rolebook/sharing let a test construct. */
export const SIGNALS = [
	[
		"LifecycleRollbackOutcome",
		() => new LifecycleRollbackOutcome({ context: undefined, entered: true } as never, "applied"),
	],
	["HierarchyCommandOutcome", () => new HierarchyCommandOutcome({ status: "conflict" } as never)],
	["HierarchyControlOutcome", () => new HierarchyControlOutcome({ status: "conflict" } as never)],
	["GovernanceLockRestart", () => new GovernanceLockRestart("owner:k")],
	["ReceiptRollbackOutcome", () => new ReceiptRollbackOutcome({ receipt: "verified" })],
	[
		"an object marked with markRecoverableRollbackOutcome",
		() => {
			const outcome = { outcome: "marked" };
			markRecoverableRollbackOutcome(outcome);
			return outcome;
		},
	],
] as const;
