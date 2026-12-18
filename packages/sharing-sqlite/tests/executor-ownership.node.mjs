// The executor's checks (item 5) and cleanup rule (item 6) on Node's own node:sqlite, through the
// built executor and the factory form. Bun loads `node:sqlite` too, but as its own implementation;
// executor-ownership.test.ts runs the same scenarios there. Needs a build (`bun run build && bun
// run test:node`) and Node 22.16.0 / 24.0.0 or later, where node:sqlite's `isTransaction` exists.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	GovernanceLockRestart,
	HierarchyCommandOutcome,
	HierarchyControlOutcome,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as bun from "../dist/bun.js";
import { isRetryableBusyError, withImmediateRetry } from "../dist/index.js";
import {
	isRecoverableRollbackOutcome,
	LifecycleRollbackOutcome,
	markRecoverableRollbackOutcome,
	ReceiptRollbackOutcome,
} from "../dist/sql.js";
import {
	driverConnection,
	nodeSqliteHandle,
	SCENARIOS,
	signalScenarios,
} from "./fixtures/executor-ownership.mjs";

const driver = {
	name: "node:sqlite",
	open: () => {
		const database = new DatabaseSync(":memory:");
		return driverConnection(database, nodeSqliteHandle(database), () => database.isOpen);
	},
};
const api = {
	...bun,
	isRetryableBusyError,
	withImmediateRetry,
	readers: {
		isRetryableBusyError,
		isRecoverableRollbackOutcome,
		LifecycleRollbackOutcome: (error) => error instanceof LifecycleRollbackOutcome,
		HierarchyCommandOutcome: (error) => error instanceof HierarchyCommandOutcome,
		HierarchyControlOutcome: (error) => error instanceof HierarchyControlOutcome,
		GovernanceLockRestart: (error) => error instanceof GovernanceLockRestart,
	},
};
const SIGNALS = [
	["LifecycleRollbackOutcome", () => new LifecycleRollbackOutcome({ entered: true }, "applied")],
	["HierarchyCommandOutcome", () => new HierarchyCommandOutcome({ status: "conflict" })],
	["HierarchyControlOutcome", () => new HierarchyControlOutcome({ status: "conflict" })],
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
];

for (const [title, run] of [...SCENARIOS, ...signalScenarios(SIGNALS)])
	test(`node:sqlite on Node ${process.version}: ${title}`, async () => {
		const evidence = await run(driver, api);
		if (evidence && process.env.ROLEBOOK_PRINT_EVIDENCE)
			console.log(JSON.stringify({ driver: `node:sqlite on Node ${process.version}`, evidence }));
	});
