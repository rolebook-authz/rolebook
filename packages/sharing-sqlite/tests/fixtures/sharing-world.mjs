import assert from "node:assert/strict";

/*
 * Real Sharing operations through `createBunSqliteExecutor(() => open())`, for any driver whose
 * wrapper the factory returns. Plain JavaScript, so it runs under bun:test (source modules) and
 * under `node --test` (built modules): the caller passes the modules in.
 */

export const TENANT = "acme";
export const OWNER = { type: "user", id: "u-owner" };
export const MEMBER = { type: "user", id: "u-member" };
export const OUTSIDER = { type: "user", id: "u-outsider" };

/**
 * `handle` is the structural connection the factory returns (with `close()`); `statements` records
 * what the executor prepared, and `after(sql)`, when set, runs after each statement completes, on
 * the connection itself (`connection.exec`), to provoke a lost transaction. `beforeRollback(n)`
 * may throw to fail the executor's n-th ROLLBACK.
 */
export function instrumented(connection) {
	const control = { statements: [], after: undefined, rollbacks: 0, failRollback: undefined };
	control.handle = {
		prepare(sql) {
			control.statements.push(sql);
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
		get inTransaction() {
			return connection.handle.inTransaction;
		},
		close: () => connection.handle.close(),
	};
	return control;
}

export async function openSharingWorld({ modules, connection }) {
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
	const control = instrumented(connection);
	const executor = createBunSqliteExecutor(() => control.handle);
	// Setup through the executor itself, as an application with only the factory form does.
	for (const sql of [
		"PRAGMA journal_mode = WAL",
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	])
		await executor.query(sql);
	for (const user of [OWNER.id, MEMBER.id])
		await executor.query("INSERT INTO member VALUES (?, ?)", [TENANT, user]);
	const resource = {
		resourceType: "project",
		table: "project",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }, []),
	};
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		}),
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
		identity: {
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
		},
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		ids: { next: () => `id_${++ids}` },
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
	};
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

/** Every transaction the operation runs in a dry run: its SQL texts, BEGIN to its end. */
async function dryTransactions(options, operation) {
	const world = await preparedWorld(options);
	world.control.statements.length = 0;
	await operation(world).catch(() => undefined);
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
 * rolled back on purpose) and a stopped mutation (`StoppedMutationError`, a grant to a subject who
 * is not a tenant member). Under each, the transaction's ROLLBACK fails, or the application ends
 * the transaction just before the signal is thrown (ROLLBACK or COMMIT on the connection). The
 * caller must get the terminal error, never the routing answer or the refusal decoded from it, no
 * further statement may run, and the executor must be retired.
 */
export const SIGNAL_CASES = [
	{
		signal: "RouteOutcome (routing transaction)",
		// The first transaction that ends in ROLLBACK: the routing transaction.
		pick: (ends) => ends.indexOf("ROLLBACK"),
		operation: (world) => world.grant(),
	},
	{
		signal: "StoppedMutationError (grant to a non-member, refused in the writer)",
		// The last transaction that ends in ROLLBACK: the writer that refused the grant.
		pick: (ends) => ends.lastIndexOf("ROLLBACK"),
		operation: (world) => world.grant(OUTSIDER, "grant-outsider"),
	},
].flatMap((base) =>
	["rollback fails", "application ROLLBACK", "application COMMIT"].map((fault) => ({
		...base,
		fault,
	})),
);

export async function runSignalCase(dryOptions, { pick, operation, fault }, errors, options) {
	const transactions = await dryTransactions(dryOptions, operation);
	const index = pick(transactions.map((statements) => statements.at(-1)));
	assert.ok(index >= 0, "the operation rolls a transaction back");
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
	const error = await rejection(operation(world));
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
	if (fault === "rollback fails") assert.equal(Object.keys(error).includes("originalError"), false);
	const retired = await rejection(world.executor.query("SELECT 1"));
	assert.ok(retired instanceof errors.SqliteExecutorRetiredError);
	assert.equal(retired.cause, error);
	if (options.connection.inTransaction()) options.connection.exec("ROLLBACK");
	await world.executor.close();
	return {
		error: error.name,
		cause: error.cause === undefined ? "none" : String(error.cause),
		originalError: error.originalError?.name ?? "none",
	};
}
