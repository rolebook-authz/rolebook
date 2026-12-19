import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import {
	connectorStateMigrations,
	createConsoleConnector,
	createSqlConnectorStateStore,
} from "@rolebook/connector";
import { generateSigningKeyPair } from "@rolebook/connector-protocol";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";

/*
 * A real command through the PUBLISHED connector, end to end, on the @rolebook/sharing-sqlite build
 * under test: the fake cloud signs and sends `sharing.execute` (a grant), the connector admits it,
 * calls Sharing with its fence, and records the receipt. Inside Sharing's transaction the clock is
 * moved past the command's deadline just after the fence turned the admission into the committed
 * receipt, so the fence's last check really rejects it ("expired") and Sharing's transaction is
 * rolled back. Under each fault (the ROLLBACK fails, or the application ends the transaction just
 * before the rejection is thrown) this records what the connector answered and the receipt row it
 * actually left in the database, read from the file afterwards. The same grant is also sent with no
 * fault through the libSQL executor, on a client only it uses, and must be applied and recorded.
 *
 * FAULT INJECTION ONLY: the factory returns a handle this check keeps, to fail the ROLLBACK or end
 * the transaction from outside. Applications must never do this.
 */

const TENANT = "ws_northwind";
const CONSOLE = { type: "service", id: "rolebook-console" };
const OWNER = { type: "user", id: "usr_owner" };
const DANA = { type: "user", id: "usr_dana" };
const PROJECT = { type: "project", id: "prj_1" };
const ENVIRONMENT = "env_test";
const SERVICE_KEY = "test_key";
const PEOPLE = new Set([OWNER.id, DANA.id]);
const RECEIPT_COMMITTED = /^UPDATE rolebook_connector_admission SET state = 'committed'/;

const connectorVersion = JSON.parse(
	readFileSync(
		join(dirname(fileURLToPath(import.meta.resolve("@rolebook/connector"))), "..", "package.json"),
		"utf8",
	),
).version;

const roles = {
	workspace_console: {
		scope: "workspace",
		rules: [{ effect: "allow", permission: "project:*" }],
	},
	project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
	project_editor: {
		scope: "project",
		rules: [
			{ effect: "allow", permission: "project:read" },
			{ effect: "allow", permission: "project:update" },
		],
	},
	project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
};
const resources = {
	workspace: { actions: ["read"] },
	project: { parent: "workspace", actions: ["read", "update", "share", "inspect"] },
};
const management = {
	members: "project:share",
	invitations: "project:share",
	ownership: "project:share",
	inspect: "project:inspect",
};
// The connector test fixture's app schema.
const schema = {
	app: { name: "Fixture" },
	policySource: "console",
	tenantLabel: { singular: "Workspace", plural: "Workspaces" },
	policyResources: resources,
	resourceTypes: [
		{
			type: "project",
			label: "Project",
			pluralLabel: "Projects",
			actions: [{ key: "read", permission: "project:read", label: "Read" }],
			memberRoles: [
				{ key: "viewer", role: "project_viewer", label: "Viewer" },
				{ key: "editor", role: "project_editor", label: "Editor" },
			],
			ownershipRole: "project_owner",
			management,
		},
	],
	subjectTypes: [{ type: "user", kind: "person", label: "Person" }],
	facts: [],
};

const eligible = (tenantId, subject) =>
	tenantId === TENANT &&
	(PEOPLE.has(subject.id) || (subject.type === CONSOLE.type && subject.id === CONSOLE.id));
const identity = {
	async resolvePrincipal(input) {
		const console = input.subject.type === CONSOLE.type && input.subject.id === CONSOLE.id;
		return {
			eligible: eligible(input.tenantId, input.subject),
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: console
				? [
						{
							subject: input.subject,
							role: "workspace_console",
							scope: {
								resource: { type: "workspace", id: input.tenantId },
								appliesTo: "descendants",
							},
						},
					]
				: [],
			authorizationFacts: console
				? [
						{
							type: "mapped-role",
							tenantId: input.tenantId,
							subject: input.subject,
							values: { role: "workspace_console" },
						},
					]
				: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

async function run(fault) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-published-command-"));
	const path = join(directory, "app.sqlite");
	const database = new Database(path);
	database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0");
	const offset = { ms: 0 };
	const clock = () => new Date(Date.now() + offset.ms);
	const control = { armed: false, failRollback: false, statements: [] };
	const after = (sql) => {
		if (!control.armed || !RECEIPT_COMMITTED.test(sql)) return;
		control.armed = false;
		// The fence's last check reads this clock: the command's deadline has now passed.
		offset.ms = 24 * 60 * 60 * 1000;
		if (fault === "application ROLLBACK") database.exec("ROLLBACK");
		if (fault === "application COMMIT") database.exec("COMMIT");
		control.failRollback = fault === "rollback fails";
	};
	const handle = {
		prepare(sql) {
			control.statements.push(sql);
			if (sql === "ROLLBACK" && control.failRollback) {
				control.failRollback = false;
				throw new Error("injected ROLLBACK failure");
			}
			const statement = database.prepare(sql);
			return {
				get columnNames() {
					return statement.columnNames;
				},
				all: (...values) => {
					const rows = statement.all(...values);
					after(sql);
					return rows;
				},
				run: (...values) => {
					const result = statement.run(...values);
					after(sql);
					return result;
				},
				finalize: () => statement.finalize(),
			};
		},
		get inTransaction() {
			return database.inTransaction;
		},
		close() {},
	};
	const executor = createBunSqliteExecutor(() => handle);
	const { cloud, connector } = await serve(executor, clock);
	try {
		await connector.start();
		await cloud.nextFrame("hello", 3000);
		control.armed = true;
		const frame = await cloud.signAndSend("sharing.execute", GRANT);
		const answer = await cloud.nextFrame("command.result", 5000);
		assert.equal(control.armed, false, "the fence never committed the receipt row");
		// Read afterwards on the check's own connection: what is durable in the file.
		if (database.inTransaction) database.exec("ROLLBACK");
		const reader = new Database(path, { readonly: true });
		const row = reader.query(RECEIPT).get(ENVIRONMENT, frame.commandId);
		const member = reader.query(MEMBER).get(TENANT, PROJECT.id, DANA.id);
		reader.close();
		const retired = await executor.query("SELECT 1").then(
			() => false,
			(error) => error.name === "SqliteExecutorRetiredError",
		);
		return {
			answer: summary(answer),
			receipt: row ?? null,
			granted: member?.role ?? null,
			executorRetired: retired,
		};
	} finally {
		await connector.stop();
		await cloud.stop();
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

const GRANT = {
	tenantId: TENANT,
	change: { kind: "grantRole", resource: PROJECT, subject: DANA, role: "viewer" },
};
const RECEIPT =
	"SELECT state, outcome FROM rolebook_connector_admission WHERE environment_id = ? AND command_id = ?";
const MEMBER =
	"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?";
const summary = (answer) =>
	answer.ok
		? { ok: true, mutation: answer.result?.mutation?.code }
		: { ok: false, code: answer.error?.code, message: answer.error?.message };

/** Sharing on the executor, a fake cloud, and the published connector between them. */
async function serve(executor, clock) {
	const sharingClock = { now: clock };
	await executor.query(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	const descriptor = {
		resourceType: "project",
		table: "project",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) =>
			trustedResource({ type: "project", id: String(row.id) }, [
				{ type: "workspace", id: String(row.workspace_id) },
			]),
	};
	await applyResourceSharingMigrations(executor, descriptor);
	await applyPolicyStoreMigrations(executor);
	for (const sql of connectorStateMigrations({ dialect: "sqlite" })) await executor.query(sql);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		clock: sharingClock,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: async ({ tenantId, subjects }) =>
			subjects.every((subject) => eligible(tenantId, subject)),
		readEligibleSubjects: async ({ tenantId, subjects }) => ({
			eligible: subjects.every((subject) => eligible(tenantId, subject)),
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: async () => true,
	});
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy: definePolicy({ version: "seed", resources, roles }),
			resources: {
				project: {
					adapter,
					ownershipRole: "project_owner",
					memberRoles: { viewer: "project_viewer", editor: "project_editor" },
					actions: { read: "project:read", update: "project:update" },
					management,
				},
			},
		}),
		identity,
		policyStore: createSqlitePolicyStore({ executor }),
		clock: sharingClock,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
	});
	await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, 'v1')", [
		TENANT,
		PROJECT.id,
	]);
	assert.equal(
		await adapter.initializeResource({
			tenantId: TENANT,
			resourceId: PROJECT.id,
			owner: OWNER,
			actor: OWNER,
			occurredAt: clock(),
		}),
		"applied",
	);
	const key = await generateSigningKeyPair();
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: key,
	});
	const connector = createConsoleConnector({
		url: cloud.url,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [key],
		sharing,
		consolePrincipal: CONSOLE,
		isTenantEnabled: (tenantId) => tenantId === TENANT,
		schema,
		state: createSqlConnectorStateStore({
			executor,
			dialect: "sqlite",
			environmentId: ENVIRONMENT,
		}),
		authorizeAdministration: ({ principal }) =>
			principal.type === CONSOLE.type && principal.id === CONSOLE.id,
		clock,
		random: () => 0.01,
	});
	return { cloud, connector };
}

/** The grant through the published connector on the libSQL executor, with no fault. */
async function runLibsql() {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-published-command-libsql-"));
	const executor = createLibsqlExecutor(() =>
		createClient({ url: `file:${join(directory, "app.db")}` }),
	);
	await executor.query("PRAGMA journal_mode = WAL");
	const { cloud, connector } = await serve(executor, () => new Date());
	try {
		await connector.start();
		await cloud.nextFrame("hello", 3000);
		const frame = await cloud.signAndSend("sharing.execute", GRANT);
		const answer = await cloud.nextFrame("command.result", 5000);
		// Read through the executor: a second SQLite in this process could unlink libSQL's WAL.
		const row = (await executor.query(RECEIPT, [ENVIRONMENT, frame.commandId])).rows[0];
		const member = (await executor.query(MEMBER, [TENANT, PROJECT.id, DANA.id])).rows[0];
		return { answer: summary(answer), receipt: row ?? null, granted: member?.role ?? null };
	} finally {
		await connector.stop();
		await cloud.stop();
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

const results = {};
for (const fault of ["none", "rollback fails", "application ROLLBACK", "application COMMIT"])
	results[fault] = await run(fault);
const libsql = await runLibsql();
console.log(
	JSON.stringify({ connector: connectorVersion, command: results, libsqlCommand: libsql }, null, 2),
);

// The fence's own rejection, rolled back: recorded expired, nothing granted.
assert.equal(results.none.receipt.state, "expired");
assert.equal(results.none.granted, null);
assert.equal(results.none.executorRetired, false);
for (const fault of ["rollback fails", "application ROLLBACK", "application COMMIT"]) {
	const result = results[fault];
	// Never the rejection's answer: the connector reports the outcome unknown.
	assert.equal(result.answer.ok, false, fault);
	assert.notEqual(result.receipt.state, "expired", fault);
	assert.notEqual(result.receipt.state, "refused", fault);
	assert.equal(result.executorRetired, true, fault);
}
// After the application's COMMIT the receipt and the grant are saved, and the row says so.
assert.equal(results["application COMMIT"].receipt.state, "committed");
assert.equal(results["application COMMIT"].granted, "viewer");
assert.equal(results["application ROLLBACK"].granted, null);
// On libSQL the grant is applied, its receipt committed, and the member row saved.
assert.equal(libsql.answer.ok, true);
assert.equal(libsql.receipt?.state, "committed");
assert.equal(libsql.granted, "viewer");
console.log("ok");
