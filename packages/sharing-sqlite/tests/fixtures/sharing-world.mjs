import assert from "node:assert/strict";
import { retainedHandleForFaultInjection } from "./retained-handle.mjs";

/*
 * Real Sharing operations through `createBunSqliteExecutor(() => open())`, for any driver whose
 * wrapper the factory returns. Plain JavaScript, so it runs under bun:test (source modules) and
 * under `node --test` (built modules): the caller passes the modules in.
 */

export const TENANT = "acme";
export const OWNER = { type: "user", id: "u-owner" };
export const MEMBER = { type: "user", id: "u-member" };
export const OUTSIDER = { type: "user", id: "u-outsider" };

/** Every subject of the tenant resolves as eligible; governance reads the same object. */
const IDENTITY = {
	async resolvePrincipal(input) {
		return Object.freeze({
			eligible: input.tenantId === TENANT,
			subject: input.subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	},
	async matchesInvitationRecipient() {
		return true;
	},
};

/**
 * `handle` is the structural connection the factory returns (with `close()`); `statements` records
 * what the executor prepared, `before(sql)`, when set, runs just before each statement is
 * prepared, and `after(sql)`, when set, runs after each statement completes, on
 * the connection itself (`connection.exec`), to provoke a lost transaction. `beforeRollback(n)`
 * may throw to fail the executor's n-th ROLLBACK.
 */
export function instrumented(connection) {
	const control = {
		statements: [],
		before: undefined,
		after: undefined,
		rollbacks: 0,
		failRollback: undefined,
	};
	// Fault injection: the test keeps the handle its factory returns (see retained-handle.mjs).
	control.handle = retainedHandleForFaultInjection(connection.handle, {
		prepare(sql) {
			control.statements.push(sql);
			control.before?.(sql);
			if (sql === "ROLLBACK") {
				control.rollbacks += 1;
				const failure = control.failRollback?.(control.rollbacks);
				if (failure) throw failure;
			}
			const statement = connection.handle.prepare(sql);
			const done = () => control.after?.(sql);
			return {
				get columnNames() {
					return statement.columnNames;
				},
				all: (...values) => {
					const rows = statement.all(...values);
					done();
					return rows;
				},
				run: (...values) => {
					const result = statement.run(...values);
					done();
					return result;
				},
				finalize: () => statement.finalize?.(),
			};
		},
	});
	return control;
}

export async function openSharingWorld(options) {
	const { modules, connection } = options;
	const {
		createBunSqliteExecutor,
		createSqliteSharingAdapter,
		createSqliteMembershipEligibilityFence,
		applyResourceSharingMigrations,
		createSharing,
		defineSharing,
		createHmacInvitationTokens,
		definePolicy,
		trustedResource,
	} = modules;
	// `executorFor(control)`, when given, makes the executor (another driver's, instrumented by the
	// caller through `control`); otherwise the bun:sqlite factory form runs on `connection`.
	const control = options.executorFor
		? { statements: [], before: undefined, after: undefined }
		: instrumented(connection);
	const executor = options.executorFor
		? options.executorFor(control)
		: createBunSqliteExecutor(() => control.handle);
	// Setup through the executor itself, as an application with only the factory form does.
	for (const sql of [
		"PRAGMA journal_mode = WAL",
		"CREATE TABLE IF NOT EXISTS member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
		"CREATE TABLE IF NOT EXISTS project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	])
		await executor.query(sql);
	for (const user of [OWNER.id, MEMBER.id])
		await executor.query("INSERT OR IGNORE INTO member VALUES (?, ?)", [TENANT, user]);
	const resource = {
		resourceType: "project",
		table: "project",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }, []),
	};
	const eligibility = createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const policy = definePolicy({
		resources: { project: { actions: ["read", "manage"] } },
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:manage" },
				],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	// With `modules.governance`, the project type is governed: its approval commands run in the
	// governance attachment's transactions.
	const governed = modules.governance
		? await attachGovernance(modules, executor, policy, eligibility)
		: undefined;
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		...(governed ? governed.adapterOptions : { lockEligibleSubjects: eligibility }),
	});
	let ids = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", manage: "project:manage" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity: IDENTITY,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		// A world reopened on an existing file passes its own prefix, so ids never collide.
		ids: { next: () => `${options.idPrefix ?? "id"}_${++ids}` },
		...(governed ? { governance: governed.attachment } : {}),
	});
	const tenant = (actor = OWNER) => sharing.forTenant({ tenantId: TENANT, actor });
	const initInput = (id) => ({
		tenantId: TENANT,
		resourceId: id,
		owner: OWNER,
		actor: OWNER,
		occurredAt: new Date(),
	});
	const count = async (sql, values = []) =>
		Number(Object.values((await executor.query(sql, values)).rows[0])[0]);
	return {
		executor,
		control,
		adapter,
		sharing,
		tenant,
		initInput,
		count,
		migrate: () => applyResourceSharingMigrations(executor, resource),
		grant: (subject = MEMBER, key = "grant-1") =>
			tenant().execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject,
				role: "viewer",
				idempotencyKey: key,
			}),
		authorize: (actor = MEMBER) =>
			tenant(actor).authorize({ resource: { type: "project", id: "p1" }, action: "read" }),
		/** Approves a request that does not exist: the governance transaction rolls back. */
		approveUnknown: () => {
			const governance = tenant().governance;
			assert.ok(governance, "governance was not attached");
			return governance.approve(
				modules.governance.createGovernanceRequestId({ tenantId: TENANT, actor: OWNER }),
			);
		},
	};
}

/** The governance attachment for the project type, on an activated policy. */
async function attachGovernance(modules, executor, policy, eligibility) {
	const {
		applyPolicyStoreMigrations,
		applySqliteGovernanceMigrations,
		createSqliteGovernanceAttachment,
		createSqlitePolicyFence,
		createSqlitePolicyStore,
	} = modules.governance;
	const { createHash } = await import("node:crypto");
	await applyPolicyStoreMigrations(executor);
	await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
	const store = createSqlitePolicyStore({ executor });
	const document = JSON.stringify(policy);
	const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
	const at = new Date("2026-11-16T12:00:00.000Z");
	await store.saveVersion({
		version: { digest, document, createdAt: at, createdBy: OWNER },
		audit: { id: "save-world-1", action: "policy.version_saved", actor: OWNER, occurredAt: at },
	});
	const pointer = await store.readActivePointer();
	const activated = await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: OWNER,
		audit: { id: "activate-world-1", action: "policy.activated", actor: OWNER, occurredAt: at },
	});
	assert.equal(activated.status, "activated");
	const policyFence = createSqlitePolicyFence();
	return createSqliteGovernanceAttachment({
		executor,
		tablePrefix: "gov",
		requestTtlMs: 3_600_000,
		restoreEpoch: "epoch-1",
		governingRule: () => ({
			policyRevision: "1",
			tenantRoleRevision: "0",
			governanceRuleId: "rule-1",
			governanceRuleRevision: "rev-1",
			threshold: 1,
		}),
		binding: { executor, policyFence, identity: IDENTITY },
		eligibility,
		policyFence,
		policyStore: store,
		policy,
		evidenceSources: { identity: "none", groups: "none" },
		sharing: {
			resourceType: "project",
			memberRoles: { viewer: "project_viewer" },
			ownershipRole: "project_owner",
			management: { members: "project:manage", ownership: "project:manage" },
		},
	});
}

/** A world with p1 migrated, inserted and initialized. */
export async function preparedWorld(options) {
	const world = await openSharingWorld(options);
	await world.migrate();
	await world.executor.query(
		"INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')",
		[TENANT],
	);
	assert.equal(await world.adapter.initializeResource(world.initInput("p1")), "applied");
	return world;
}

/**
 * Item 14: migrations, initializeResource, grantRole, authorize and a lifecycle transaction, all
 * through the factory form. Returns what each step answered.
 */
export async function runSharingOperations(options) {
	const world = await openSharingWorld(options);
	const steps = {};
	await world.migrate();
	steps.migrations =
		(await world.count("SELECT count(*) FROM sqlite_schema WHERE name LIKE 'project_%'")) > 0;
	await world.executor.query(
		"INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')",
		[TENANT],
	);
	steps.initializeResource = await world.adapter.initializeResource(world.initInput("p1"));
	steps.denyBefore = (await world.authorize()).allowed;
	const granted = await world.grant();
	steps.grantRole = granted.ok === true ? (granted.code ?? "ok") : JSON.stringify(granted);
	steps.authorize = (await world.authorize()).allowed;
	steps.lifecycle = await world.adapter.withLifecycleTransaction(async (tx) => {
		await tx.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p2', 'v1')", [
			TENANT,
		]);
		return world.adapter.initializeResourceInTransaction(tx, world.initInput("p2"));
	});
	steps.lifecycleRow = await world.count("SELECT count(*) FROM project WHERE id = 'p2'");
	const revoked = await world.tenant().execute({
		kind: "revokeMember",
		resource: { type: "project", id: "p1" },
		subject: MEMBER,
		idempotencyKey: "revoke-1",
	});
	steps.revokeMember = revoked.ok === true ? (revoked.code ?? "ok") : JSON.stringify(revoked);
	steps.authorizeAfterRevoke = (await world.authorize()).allowed;
	await world.executor.close();
	assert.deepEqual(steps, {
		migrations: true,
		initializeResource: "applied",
		denyBefore: false,
		grantRole: "APPLIED",
		authorize: true,
		lifecycle: "applied",
		lifecycleRow: 1,
		revokeMember: "APPLIED",
		authorizeAfterRevoke: false,
	});
	return steps;
}

async function rejection(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	assert.fail("expected the operation to reject");
}

/**
 * Every transaction the operation runs in a dry run: its SQL texts, BEGIN to its end. The dry run
 * must answer as `expected` says, so the transaction picked is the one that signals.
 */
async function dryTransactions(options, operation, expected) {
	const world = await preparedWorld(options);
	world.control.statements.length = 0;
	expected(await operation(world));
	const statements = world.control.statements;
	const transactions = [];
	for (let index = 0; index < statements.length; index += 1) {
		if (!statements[index].startsWith("BEGIN")) continue;
		const end = statements.findIndex(
			(sql, at) => at > index && (sql === "COMMIT" || sql === "ROLLBACK"),
		);
		transactions.push(statements.slice(index, end + 1));
	}
	await world.executor.close();
	return transactions;
}

/**
 * Item 6f on real Sharing operations. Each case throws a rollback-only signal inside one of the
 * executor's transactions: the routing answer (`RouteOutcome`, every write's first transaction,
 * rolled back on purpose), a stopped mutation (`StoppedMutationError`, a grant to a subject who
 * is not a tenant member) and a governance answer that commits nothing (`GovernanceRollback`, an
 * approval of a request that does not exist; it carries no recoverable-rollback mark). Under each, the transaction's ROLLBACK fails, or the application ends
 * the transaction just before the signal is thrown (ROLLBACK or COMMIT on the connection). The
 * caller must get the terminal error, never the routing answer or the refusal decoded from it, no
 * further statement may run, and the executor must be retired.
 */
export const SIGNAL_CASES = [
	{
		signal: "RouteOutcome (routing transaction)",
		name: "RouteOutcome",
		// The first transaction that ends in ROLLBACK: the routing transaction.
		pick: (ends) => ends.indexOf("ROLLBACK"),
		operation: (world) => world.grant(),
		expected: (result) => assert.deepEqual([result.ok, result.code], [true, "APPLIED"]),
	},
	{
		signal: "StoppedMutationError (grant to a non-member, refused in the writer)",
		name: "StoppedMutationError",
		// The last transaction that ends in ROLLBACK: the writer that refused the grant.
		pick: (ends) => ends.lastIndexOf("ROLLBACK"),
		operation: (world) => world.grant(OUTSIDER, "grant-outsider"),
		expected: (result) => assert.equal(result.ok, false, JSON.stringify(result)),
	},
	{
		signal: "GovernanceRollback (approval of an unknown request)",
		name: "GovernanceRollback",
		governance: true,
		// The governance transaction: the last that ends in ROLLBACK.
		pick: (ends) => ends.lastIndexOf("ROLLBACK"),
		operation: (world) => world.approveUnknown(),
		expected: (result) => assert.deepEqual(result, { status: "UNKNOWN_REQUEST" }),
		// CURRENT BEHAVIOR, pinned: @rolebook/sharing's governance service answers UNAVAILABLE for
		// any error its work throws (governance.ts, `answer`), so the caller gets that ordinary
		// answer, not the terminal error. The signal's own answer (UNKNOWN_REQUEST) is never
		// decoded; the terminal error is read back from the retired executor.
		answeredAs: { status: "UNAVAILABLE" },
	},
].flatMap((base) =>
	["rollback fails", "application ROLLBACK", "application COMMIT"].map((fault) => ({
		...base,
		fault,
	})),
);

export async function runSignalCase(
	dryOptions,
	{ pick, operation, fault, expected, name, governance, answeredAs },
	errors,
	runOptions,
) {
	// A governed case attaches governance (`modules.governanceModules`) to both worlds.
	const governed = (o) =>
		governance ? { ...o, modules: { ...o.modules, governance: o.modules.governanceModules } } : o;
	const options = governed(runOptions);
	const transactions = await dryTransactions(governed(dryOptions), operation, expected);
	const index = pick(transactions.map((statements) => statements.at(-1)));
	assert.ok(index >= 0, "the operation rolls a transaction back");
	// The signal's transaction is the one with the operation's own writer, not another rollback.
	assert.ok(transactions[index].length > 2, "the picked transaction ran no statement");
	// 1-based: the signal's transaction is the n-th BEGIN, and the n-th ROLLBACK is its own when
	// every earlier transaction ending in ROLLBACK is counted too.
	const transaction = index + 1;
	const rollbacksBefore = transactions
		.slice(0, index)
		.filter((statements) => statements.at(-1) === "ROLLBACK").length;
	const dry = transactions[index];
	const lastStatement = dry.at(-2);
	// The signal is thrown after the last run of that statement in the transaction.
	const runs = dry.filter((sql) => sql === lastStatement).length;
	const world = await preparedWorld(options);
	const { control } = world;
	const mark = control.statements.length;
	let begins = 0;
	let armed = false;
	let seen = 0;
	const injected = new Error("injected ROLLBACK failure");
	if (fault === "rollback fails") {
		// The n-th ROLLBACK from here on is the signal's.
		const base = control.rollbacks;
		control.failRollback = (k) => (k === base + rollbacksBefore + 1 ? injected : undefined);
	} else {
		control.after = (sql) => {
			if (sql.startsWith("BEGIN")) {
				begins += 1;
				armed = begins === transaction;
				seen = 0;
				return;
			}
			if (!armed || sql !== lastStatement || ++seen < runs) return;
			armed = false;
			options.connection.exec(fault === "application ROLLBACK" ? "ROLLBACK" : "COMMIT");
		};
	}
	let error;
	if (answeredAs) {
		assert.deepEqual(await operation(world), answeredAs);
		const retired = await rejection(world.executor.query("SELECT 1"));
		assert.ok(retired instanceof errors.SqliteExecutorRetiredError, `got ${retired}`);
		error = retired.retiredBy;
	} else {
		error = await rejection(operation(world));
	}
	control.after = undefined;
	control.failRollback = undefined;
	const after = control.statements.slice(mark);
	if (fault === "rollback fails") {
		assert.ok(error instanceof errors.SqliteCleanupFailedError, `got ${error}`);
		assert.equal(error.rollbackError, injected);
		// Nothing after the failed ROLLBACK.
		assert.equal(after.at(-1), "ROLLBACK");
		assert.equal(after.filter((sql) => sql.startsWith("BEGIN")).length, transaction);
	} else {
		assert.ok(error instanceof errors.SqliteTransactionEndedError, `got ${error}`);
		// No ROLLBACK, COMMIT or other statement after the transaction was lost.
		assert.equal(after.at(-1), lastStatement);
		assert.ok(!after.slice(after.lastIndexOf("BEGIN IMMEDIATE")).includes("ROLLBACK"));
	}
	// Never decoded into an answer, and not exposed where readers look for one.
	assert.ok(!("ok" in error) && !("kind" in error));
	assert.equal(error.cause, undefined);
	// The signal is kept only in the non-enumerable originalError (6b, 6d), and it is exactly the
	// signal this case throws.
	assert.equal(Object.keys(error).includes("originalError"), false);
	assert.equal(error.originalError?.name, name);
	const retired = await rejection(world.executor.query("SELECT 1"));
	assert.ok(retired instanceof errors.SqliteExecutorRetiredError);
	assert.equal(retired.retiredBy, error);
	assert.equal(retired.cause, undefined);
	if (options.connection.inTransaction()) options.connection.exec("ROLLBACK");
	await world.executor.close();
	return {
		error: error.name,
		cause: error.cause === undefined ? "none" : String(error.cause),
		originalError: error.originalError?.name ?? "none",
	};
}
