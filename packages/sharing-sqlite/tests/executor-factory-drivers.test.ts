import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
} from "@rolebook/sharing";
import * as bun from "../src/bun.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../src/index.js";
import {
	betterSqliteHandle,
	driverConnection,
	nodeSqliteHandle,
} from "./fixtures/executor-ownership.mjs";
import { runSharingOperations, runSignalCase, SIGNAL_CASES } from "./fixtures/sharing-world.mjs";
import { temporaryDirectory } from "./support.js";

/*
 * Item 14: a factory that returns a better-sqlite3 wrapper, and one that returns a node:sqlite
 * wrapper, run through the real executor with real Sharing operations (and bun:sqlite as the
 * baseline). Item 6f: a rollback-only signal is never read out of a terminal executor error. All
 * on a temp-file database. executor-factory-drivers.node.mjs runs the same on Node.
 */

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (path: string) => {
	readonly open: boolean;
	exec(sql: string): void;
	close(): void;
};

const modules = {
	createBunSqliteExecutor: bun.createBunSqliteExecutor,
	createSqliteSharingAdapter,
	createSqliteMembershipEligibilityFence,
	applyResourceSharingMigrations,
	createSharing,
	defineSharing,
	createHmacInvitationTokens,
	definePolicy,
	trustedResource,
	governanceModules: {
		applyPolicyStoreMigrations,
		applySqliteGovernanceMigrations,
		createSqliteGovernanceAttachment,
		createSqlitePolicyFence,
		createSqlitePolicyStore,
		createGovernanceRequestId,
	},
};

const DRIVERS = [
	{
		name: "bun:sqlite",
		open(file: string) {
			const database = new Database(file);
			let open = true;
			const handle = {
				prepare: (sql: string) => database.prepare(sql),
				get inTransaction() {
					return database.inTransaction;
				},
				close() {
					open = false;
					database.close();
				},
			};
			return driverConnection(database, handle, () => open);
		},
	},
	{
		name: "better-sqlite3",
		open(file: string) {
			const database = new BetterSqlite(file);
			database.exec("PRAGMA busy_timeout = 0");
			return driverConnection(database, betterSqliteHandle(database), () => database.open);
		},
	},
	{
		name: "node:sqlite",
		open(file: string) {
			const database = new DatabaseSync(file);
			return driverConnection(database, nodeSqliteHandle(database), () => database.isOpen);
		},
	},
];

function options(driver: (typeof DRIVERS)[number]) {
	const directory = temporaryDirectory();
	const connection = driver.open(join(directory.path, "app.db"));
	return { modules, connection, dispose: () => directory.dispose() };
}

for (const driver of DRIVERS)
	describe(`factory form on ${driver.name} under Bun`, () => {
		test("item 14: migrations, initializeResource, grantRole, authorize, a lifecycle transaction and revokeMember", async () => {
			const run = options(driver);
			try {
				const steps = await runSharingOperations(run);
				expect(steps.grantRole).toBe("APPLIED");
			} finally {
				run.dispose();
			}
		});
		for (const signalCase of SIGNAL_CASES)
			test(`item 6f: ${signalCase.signal}, ${signalCase.fault}: the caller gets the terminal error, nothing more runs, the executor is retired`, async () => {
				// Each case uses two connections: a dry run to find the signal's transaction, then the run.
				const dry = options(driver);
				const run = options(driver);
				try {
					const outcome = await runSignalCase(
						{ modules, connection: dry.connection },
						signalCase,
						bun,
						{ modules, connection: run.connection },
					);
					if (process.env.ROLEBOOK_PRINT_EVIDENCE)
						console.log(
							JSON.stringify({ driver: driver.name, ...signalCase, operation: undefined, outcome }),
						);
				} finally {
					dry.dispose();
					run.dispose();
				}
			});
	});
