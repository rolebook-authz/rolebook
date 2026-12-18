import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	customRolesContract,
	policyStoreContract,
	policyVersionsContract,
	sharingAdapterContract,
} from "@rolebook/sharing-testkit";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import { runSqliteQueryLease } from "../src/bun-query-executor.js";
import { createBunSqliteQueryExecutor, type SqliteQueryExecutor } from "../src/bun-query.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	sharingTables,
} from "../src/index.js";
import { getSqlitePolicyAuthority } from "../src/policy-store.js";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { walFile, type WalFile } from "./bun-query-support.js";
import {
	type PolicyDatabase,
	policyResource,
	policyStoreSqliteFactory,
	policyVersionsSqliteFactory,
} from "./policy-sqlite-harness.js";
import { APPLICATION_SCHEMA } from "./support.js";

/*
 * Ordinary versioned policy, store and Sharing adapter mutations on the worker executor: the same
 * contracts the bun:sqlite executor passes, each on a fresh WAL file served by worker threads.
 */

const opened: { executor: SqliteQueryExecutor; file: WalFile; database?: Database }[] = [];
afterEach(async () => {
	for (const entry of opened.splice(0)) {
		await entry.executor.close();
		entry.database?.close();
		entry.file.dispose();
	}
});

function workerExecutor(maxConnections = 2) {
	const file = walFile();
	const executor = createBunSqliteQueryExecutor({ filename: file.filename, maxConnections });
	const entry: { executor: SqliteQueryExecutor; file: WalFile; database?: Database } = {
		executor,
		file,
	};
	opened.push(entry);
	return entry;
}

async function openWorkerPolicyDatabase(): Promise<PolicyDatabase> {
	const entry = workerExecutor();
	const { executor } = entry;
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	for (const migration of createResourceSharingMigrations(policyResource)) {
		await executor.query(migration.sql);
	}
	await applyPolicyStoreMigrations(executor);
	// The harness edits counters directly through a connection of its own.
	const database = new Database(entry.file.filename);
	entry.database = database;
	const tables = sharingTables(policyResource);
	return {
		database,
		executor,
		resource: policyResource,
		projectTable: policyResource.table,
		memberTable: tables.member,
		auditTable: tables.audit,
		async dispose() {},
	};
}

const LONG = 60_000;

describe("Sharing adapter contract on the worker executor", () => {
	for (const contract of sharingAdapterContract(
		sqliteAdapterContractFactory(async () => workerExecutor().executor),
	)) {
		test(contract.name, contract.run, LONG);
	}
});

describe("SQLite policy contracts on the worker executor", () => {
	const versions = policyVersionsSqliteFactory(openWorkerPolicyDatabase);
	const stores = policyStoreSqliteFactory(openWorkerPolicyDatabase);
	for (const contract of [
		...policyVersionsContract(versions),
		...customRolesContract(versions),
		...policyStoreContract(stores),
	]) {
		test(contract.name, contract.run, LONG);
	}
});

describe("one worker executor for the adapter, the policy store and leases", () => {
	test(
		"the same object builds the adapter and the store and keeps its provenance",
		async () => {
			const { executor } = workerExecutor();
			for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
			for (const migration of createResourceSharingMigrations(policyResource)) {
				await executor.query(migration.sql);
			}
			await applyPolicyStoreMigrations(executor);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: policyResource,
				lockEligibleSubjects: async () => true,
			});
			const store = createSqlitePolicyStore({ executor });
			expect(getSqliteAdapterAuthority(adapter)?.sql).toBe(executor);
			expect(getSqlitePolicyAuthority(store)?.executor).toBe(executor);
			// The executor both were built with is the one a lease is granted on.
			expect(
				await runSqliteQueryLease(
					executor,
					{ remainingMs: 2000 },
					async (tx) => (await tx.query("SELECT count(*) AS n FROM rolebook_policy_version")).rows,
				),
			).toEqual([{ n: 0 }]);
		},
		LONG,
	);
});
