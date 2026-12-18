import { Database } from "bun:sqlite";
import { describe, test } from "bun:test";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import {
	GovernanceLockRestart,
	HierarchyCommandOutcome,
	HierarchyControlOutcome,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as bun from "../src/bun.js";
import { isRetryableBusyError, withImmediateRetry } from "../src/index.js";
import {
	isRecoverableRollbackOutcome,
	LifecycleRollbackOutcome,
	markRecoverableRollbackOutcome,
	ReceiptRollbackOutcome,
} from "../src/sql.js";
import {
	betterSqliteHandle,
	driverConnection,
	nodeSqliteHandle,
	SCENARIOS,
	signalScenarios,
} from "./fixtures/executor-ownership.mjs";

/*
 * The executor's always-on checks (item 5) and cleanup rule (item 6) on bun:sqlite, better-sqlite3
 * and Bun's node:sqlite, through the factory form. executor-ownership.node.mjs runs the same
 * scenarios on Node's own node:sqlite.
 */

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (path: string) => {
	readonly open: boolean;
	exec(sql: string): void;
	close(): void;
};

const DRIVERS = [
	{
		name: "bun:sqlite",
		open: () => {
			const database = new Database(":memory:");
			let open = true;
			const handle = Object.assign(Object.create(database), {
				prepare: (sql: string) => database.prepare(sql),
				close: () => {
					open = false;
					database.close();
				},
			});
			Object.defineProperty(handle, "inTransaction", { get: () => database.inTransaction });
			return driverConnection(database, handle, () => open);
		},
	},
	{
		name: "better-sqlite3",
		open: () => {
			const database = new BetterSqlite(":memory:");
			// better-sqlite3 opens with a busy timeout of 5 seconds; the executor requires 0.
			database.exec("PRAGMA busy_timeout = 0");
			return driverConnection(database, betterSqliteHandle(database), () => database.open);
		},
	},
	{
		name: "node:sqlite",
		open: () => {
			const database = new DatabaseSync(":memory:");
			return driverConnection(database, nodeSqliteHandle(database), () => database.isOpen);
		},
	},
];

const api = {
	...bun,
	isRetryableBusyError,
	withImmediateRetry,
	readers: {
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
	},
};

/** Every rollback-only signal this package and @rolebook/sharing let a test construct. */
const SIGNALS = [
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

for (const driver of DRIVERS)
	describe(`executor checks and cleanup on ${driver.name}`, () => {
		for (const [title, run] of [...SCENARIOS, ...signalScenarios(SIGNALS)])
			test(title, async () => {
				const evidence = await run(driver, api);
				if (evidence && process.env.ROLEBOOK_PRINT_EVIDENCE)
					console.log(JSON.stringify({ driver: driver.name, title, evidence }));
			});
	});
