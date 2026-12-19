// Item 14 and item 6f on Node itself: factories that return a better-sqlite3 wrapper and a
// node:sqlite wrapper, run through the built executor with real Sharing operations, on a temp-file
// database. executor-factory-drivers.test.ts runs the same under Bun. Needs a build
// (`bun run build && bun run test:node`).
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
} from "@rolebook/sharing";
import * as bun from "../dist/bun.js";
import { createSqliteGovernanceAttachment } from "../dist/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../dist/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../dist/index.js";
import {
	betterSqliteHandle,
	driverConnection,
	nodeSqliteHandle,
} from "./fixtures/executor-ownership.mjs";
import { runSharingOperations, runSignalCase, SIGNAL_CASES } from "./fixtures/sharing-world.mjs";

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3");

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
		name: "better-sqlite3",
		open(file) {
			const database = new BetterSqlite(file);
			database.exec("PRAGMA busy_timeout = 0");
			return driverConnection(database, betterSqliteHandle(database), () => database.open);
		},
	},
	{
		name: "node:sqlite",
		open(file) {
			const database = new DatabaseSync(file);
			return driverConnection(database, nodeSqliteHandle(database), () => database.isOpen);
		},
	},
];

function options(driver) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-factory-"));
	const connection = driver.open(join(directory, "app.db"));
	return {
		modules,
		connection,
		dispose: () => rmSync(directory, { recursive: true, force: true }),
	};
}

for (const driver of DRIVERS) {
	test(`${driver.name} on Node ${process.version}, item 14: migrations, initializeResource, grantRole, authorize, a lifecycle transaction and revokeMember`, async () => {
		const run = options(driver);
		try {
			const steps = await runSharingOperations(run);
			if (process.env.ROLEBOOK_PRINT_EVIDENCE)
				console.log(JSON.stringify({ driver: driver.name, node: process.version, steps }));
		} finally {
			run.dispose();
		}
	});
	for (const signalCase of SIGNAL_CASES)
		test(`${driver.name} on Node ${process.version}, item 6f: ${signalCase.signal}, ${signalCase.fault}`, async () => {
			const dry = options(driver);
			const run = options(driver);
			try {
				await runSignalCase(dry, signalCase, bun, run);
			} finally {
				dry.dispose();
				run.dispose();
			}
		});
}
