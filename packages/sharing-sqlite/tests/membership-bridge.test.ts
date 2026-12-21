import { afterEach, expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	membershipBridgeV1 as bridge,
	MembershipBridgeError,
	mutationTransactionPort,
	type MembershipFence,
	type MembershipPhase,
	type MembershipPlan,
	type MutationTransactionHooks,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import {
	attestedWorkerTransaction,
	createBunSqliteQueryExecutor,
	createBunSqliteQueryExecutorWithHost,
	isRealBunSqliteQueryExecutor,
	runSqliteProtectedReadTransaction,
	runSqliteQueryLease,
	workerExecutorFilename,
} from "../src/bun-query-executor.js";
import { bunQueryWorkerHost } from "../src/bun-query-host.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	type ImmediateSqliteTransaction,
	type SqlitePageIdentity,
	type ParameterizedSqliteExecutor,
	type SqliteEligibilityFence,
	asImmediateSqliteTransaction,
} from "../src/index.js";
import { verifyBoundTransaction } from "../src/membership-bridge.js";
import {
	attestedScopedTransaction,
	isRetryableBusyError,
	markImmediateTransactionRollbackOnly,
	ReceiptRollbackOutcome,
	runImmediateAttempt,
	withDeferredRetry,
	withImmediateRetry,
} from "../src/sql.js";
import { gate, rejectionOf, walFile } from "./bun-query-support.js";
import { APPLICATION_SCHEMA, resource } from "./support.js";

const tenantId = "t";
const owner = { type: "user", id: "a" };
const recipient = { type: "user", id: "b" };
const project = { type: "project", id: "p" } as const;
const initial = { tenantId, resourceId: project.id, actor: owner, owner, occurredAt: new Date() };
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0)) await dispose();
});

function database() {
	const file = walFile(APPLICATION_SCHEMA);
	const executor = createBunSqliteQueryExecutor({ filename: file.filename, maxConnections: 1 });
	disposers.push(async () => {
		try {
			await executor.close();
		} finally {
			file.dispose();
		}
	});
	return { file, executor };
}

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

async function fixture(
	invitationTokens = createHmacInvitationTokens(generateInvitationTokenKey()),
) {
	const { file, executor } = database();
	await applyResourceSharingMigrations(executor, resource);
	await executor.query(
		"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','p','1','private')",
	);
	const kitToken = bridge.createKitToken();
	const calls: { invocation: object; tx: object; phase: MembershipPhase; plan: MembershipPlan }[] =
		[];
	const hooks: {
		begin?: () => Promise<void>;
		resolve?: (subject: ResourceRef) => Promise<void>;
		fence?: (
			tx: ParameterizedSqliteExecutor,
			phase: MembershipPhase,
			plan: MembershipPlan,
		) => Promise<unknown>;
		release?: () => boolean;
		generation?: string;
		omitScope?: boolean;
		eligibilityReads?: number;
		fact?: { current: boolean; expiresAt?: number };
		now?: number;
	} = {};
	const mint = (subject: ResourceRef) =>
		bridge.verifiedScope(kitToken, {
			tenantId,
			subject,
			deploymentId: "deployment",
			restoreEpoch: "epoch",
			tenantCounter: "7",
			generation: hooks.generation ?? "9007199254740993",
			releaseCheck: () => hooks.release?.() ?? true,
		});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ subject }) {
			await hooks.resolve?.(subject);
			return {
				eligible: true,
				subject,
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
				...(hooks.fact && {
					authorizationFacts: [
						{
							type: "role",
							tenantId,
							subject,
							values: {},
							...(hooks.fact.expiresAt !== undefined && { expiresAt: hooks.fact.expiresAt }),
						},
					],
				}),
			};
		},
		async matchesInvitationRecipient() {
			return true;
		},
	};
	const pageIdentity: SqlitePageIdentity = {
		source: identity,
		resolver: {
			async resolveQueryPrincipalInTransaction(input) {
				expect((await input.executor.query("PRAGMA query_only")).rows[0]?.query_only).toBe(1);
				const answer = {
					principal: await identity.resolvePrincipal(input),
					authority: "complete-local-projection" as const,
					expiryDependencies: [],
					revisions: [{ domain: "identityProjection" as const, scope: "principal", revision: "1" }],
				};
				if (!hooks.omitScope) bridge.bindPageScope(answer, mint(input.subject));
				return answer;
			},
		},
	};
	const fence: MembershipFence = async (tx, invocation, phase, plan, frame) => {
		attached.assertCurrent(tx, invocation, phase, frame);
		const sql = tx as ParameterizedSqliteExecutor;
		expect((await sql.query("SELECT sqlite_version() AS version")).rows[0]?.version).toEqual(
			expect.stringMatching(/^3\.\d+\.\d+$/),
		);
		if (phase === "read") bridge.bindPageScope(tx, mint(owner));
		calls.push({ invocation, tx, phase, plan });
		const result = await hooks.fence?.(sql, phase, plan);
		attached.assertCurrent(tx, invocation, phase, frame);
		// Exercise runtime returns outside the typed void fence contract.
		return result as undefined;
	};
	const options = {
		executor,
		resource,
		pageIdentity,
		clock: { now: () => new Date(hooks.now ?? initial.occurredAt) },
		revalidateAuthorizationFacts: async () => hooks.fact?.current === true,
		lockEligibleSubjects: fence as unknown as SqliteEligibilityFence,
		readEligibleSubjects: async () => {
			hooks.eligibilityReads = (hooks.eligibilityReads ?? 0) + 1;
			return { eligible: true, expiryDependencies: [] };
		},
		busyRetry: { attempts: 3, backoffMs: () => 0 },
	};
	const adapter = createSqliteSharingAdapter(options);
	const sharing = createSharing({
		clock: { now: () => new Date(initial.occurredAt) },
		identity,
		invitationTokens,
		listingCursorKey: generateListingCursorKey(),
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					allowLeave: true,
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
						inspect: "project:manage",
					},
					adapter,
				},
			},
		}),
	});
	const attachment = {
		protocol: bridge.protocol,
		dialect: "sqlite" as const,
		executor,
		context: resource,
		pageIdentity,
		identity,
		fence,
		kitToken,
		dispatch: {
			async begin() {
				mint(owner);
				await hooks.begin?.();
			},
		},
	};
	const attached = bridge.attachAdapter(adapter, attachment);
	bridge.attachSharingRuntime(sharing, { kitToken, identity });
	const tenant = sharing.forTenant({ tenantId, actor: owner });
	const invited = sharing.forTenant({ tenantId, actor: recipient });
	const context = getSqliteAdapterAuthority(adapter);
	if (!context) throw new Error("Missing adapter");
	return {
		executor,
		file,
		adapter,
		context,
		tenant,
		invited,
		kitToken,
		calls,
		hooks,
		attached,
		attachment,
		options,
	};
}

test("only a live ordinary worker on the exact executor attests a retry scope", async () => {
	const { executor, file } = database();
	const foreign = database().executor;
	const synthetic = createBunSqliteQueryExecutorWithHost(
		{ filename: file.filename },
		(name, events) => bunQueryWorkerHost(name, events),
	);
	disposers.push(() => synthetic.close());
	expect(workerExecutorFilename(executor)).toBe(file.filename);
	expect(workerExecutorFilename(synthetic)).toBeUndefined();
	expect(isRealBunSqliteQueryExecutor({ ...executor })).toBe(false);
	let stale: object = {};
	await executor.transaction({ behavior: "immediate" }, async (raw) => {
		stale = raw;
		expect(attestedWorkerTransaction(executor, raw, "immediate")).toBeDefined();
		expect(attestedWorkerTransaction(executor, raw, "deferred")).toBeUndefined();
		expect(attestedWorkerTransaction(foreign, raw, "immediate")).toBeUndefined();
		await runImmediateAttempt(raw, async (scoped) => {
			expect(attestedScopedTransaction(executor, scoped, "immediate")).toBeUndefined();
		});
	});
	expect(attestedWorkerTransaction(executor, stale, "immediate")).toBeUndefined();
	await withImmediateRetry(synthetic, async (tx) => {
		expect(attestedScopedTransaction(synthetic, tx, "immediate")).toBeUndefined();
	});
	await withDeferredRetry(executor, async (tx) => {
		stale = tx;
		expect(attestedScopedTransaction(executor, tx, "deferred")).toBeDefined();
		expect(attestedScopedTransaction(executor, tx, "immediate")).toBeUndefined();
	});
	expect(attestedScopedTransaction(executor, stale, "deferred")).toBeUndefined();
	const unmarked = async (tx: object) => {
		expect(attestedWorkerTransaction(executor, tx, "deferred")).toBeUndefined();
	};
	await runSqliteQueryLease(executor, { remainingMs: 1800 }, unmarked);
	await runSqliteProtectedReadTransaction(executor, () => new Error("refused"), unmarked);
	await executor.close();
	expect(isRealBunSqliteQueryExecutor(executor)).toBe(false);
});

test("registration is exact and bound routes need a live invocation", async () => {
	const { adapter, attachment, options, executor } = await fixture();
	for (const target of [
		adapter,
		{ ...adapter },
		new Proxy(adapter, {}),
		createSqliteSharingAdapter({ ...options, resource: new Proxy(resource, {}) }),
		createSqliteSharingAdapter({ ...options, pageIdentity: new Proxy(options.pageIdentity, {}) }),
		createSqliteSharingAdapter({
			...options,
			lockEligibleSubjects: new Proxy(options.lockEligibleSubjects, {}),
		}),
	])
		expect(() => bridge.attachAdapter(target, attachment)).toThrow(MembershipBridgeError);
	for (const call of [
		adapter.readAccessBatch({ resourceIds: [] } as never),
		adapter.readInvitation({} as never),
		adapter.applyMutation({} as never),
		adapter.readMutationIdempotency({} as never),
	])
		expect(await rejectionOf(call)).toMatchObject({ code: "NO_INVOCATION" });
	expect(await rejectionOf(adapter.pruneSettledRecords({} as never))).toMatchObject({
		code: "UNSUPPORTED_ROUTE",
	});
	expect(
		await rejectionOf(
			adapter.initializeResourceInTransaction(asImmediateSqliteTransaction(executor), initial),
		),
	).toMatchObject({ code: "STALE_FRAME" });
	const error = Object.assign(new MembershipBridgeError("PIN_MISMATCH"), {
		cause: { code: "SQLITE_BUSY" },
	});
	expect(isRetryableBusyError(error)).toBe(false);
});

const grant = {
	kind: "grantRole",
	resource: project,
	subject: recipient,
	role: "viewer",
	idempotencyKey: "grant",
} as const;

const transfer = {
	kind: "transferOwnership",
	resource: project,
	to: recipient,
	idempotencyKey: "transfer",
} as const;

test("flat authorization, hooked retry, completion, replay and same-owner proof", async () => {
	const { tenant, adapter, calls, executor, kitToken } = await fixture();
	expect(await adapter.initializeResource(initial)).toBe("applied");
	expect(await adapter.initializeResource(initial)).toBe("already_initialized");
	expect(await tenant.authorize({ resource: project, action: "read" })).toMatchObject({
		allowed: true,
	});
	const views: object[] = [];
	const hooks: MutationTransactionHooks = {
		deadline: { remainingMs: () => 10000 },
		async enter(tx) {
			views.push(tx);
			expect(attestedScopedTransaction(executor, tx, "immediate")).toBeUndefined();
			await tx.query("SELECT 1");
			if (views.length === 1) throw Object.assign(new Error("retry"), { code: "SQLITE_BUSY" });
		},
		async beforeCommit(tx) {
			expect(views[1]).toBe(tx);
		},
	};
	bridge.authorizeBoundHooks(kitToken, hooks);
	const port = mutationTransactionPort(tenant);
	if (!port) throw new Error("missing transaction port");
	expect(await port.execute(grant, hooks)).toMatchObject({ code: "APPLIED" });
	expect(views).toHaveLength(2);
	expect(views[0]).not.toBe(views[1]);
	expect(calls.at(-1)?.phase).toBe("completion");
	expect(calls.at(-1)?.tx).toBe(calls.at(-2)?.tx);
	expect(await tenant.execute(grant)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(
		await tenant.execute({
			kind: "transferOwnership",
			resource: project,
			to: owner,
			idempotencyKey: "same",
		}),
	).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await tenant.auditHistory({ resource: project, limit: 1 })).toMatchObject({ ok: true });
	expect((await tenant.listAccess({ type: "project", limit: 1 })).resources).toHaveLength(1);
});

test("issue replay proves the stored invitation and both parties, including pure lookup", async () => {
	const { tenant, adapter, executor, calls, context } = await fixture();
	await adapter.initializeResource(initial);
	const command = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "subject", subject: recipient },
		role: "viewer",
		expiresAt: new Date(Date.now() + 3600000),
		idempotencyKey: "issue",
	} as const;
	expect(await tenant.execute(command)).toMatchObject({ code: "APPLIED" });
	expect(await tenant.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
	const receipt = calls.at(-1)?.plan;
	expect(receipt?.participants.map((p) => p.role)).toEqual(["actor", "issuer", "recipient"]);
	expect(receipt?.invitationId).toBeDefined();
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	expect(await tenant.lookupExecution(command)).toMatchObject({ status: "committed" });
	expect(calls.at(-1)?.plan).toMatchObject({
		operation: "issueInvitation",
		invitationId: receipt?.invitationId,
	});
	await executor.query(
		`UPDATE ${context.invitationTable} SET recipient_email='recipient@example.org', recipient_subject_type=NULL, recipient_subject_id=NULL`,
	);
	expect(await rejectionOf(tenant.lookupExecution(command))).toMatchObject({
		code: "UNSUPPORTED_ROUTE",
	});
	await executor.query(`DELETE FROM ${context.invitationTable}`);
	expect(await rejectionOf(tenant.lookupExecution(command))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action = 'invitation.issued'`);
	expect(await rejectionOf(tenant.lookupExecution(command))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
});

test("caught verification failures poison the worker and the wrapper; later attempts are clean", async () => {
	const { adapter, executor, context, hooks, file } = await fixture();
	const failure = new MembershipBridgeError("EVIDENCE_MISSING");
	hooks.fence = async () => {
		throw failure;
	};
	const result = await rejectionOf(
		adapter.withLifecycleTransaction(async (tx) => {
			await tx.query("UPDATE project SET version='2'");
			expect(await rejectionOf(adapter.initializeResourceInTransaction(tx, initial))).toBe(failure);
		}),
	);
	expect(result).toBe(failure);
	expect(file.connect().query("SELECT version FROM project").get()).toEqual({ version: "1" });
	delete hooks.fence;
	expect(await adapter.initializeResource(initial)).toBe("applied");
	expect(
		await rejectionOf(
			withDeferredRetry(executor, async (tx) => {
				await rejectionOf(verifyBoundTransaction(context, tx, "read"));
			}),
		),
	).toMatchObject({ code: "NO_INVOCATION" });
});

test("same-tenant lifecycle verifies retained ownership and replay; cross-tenant moves never run", async () => {
	const { adapter, executor, context, calls } = await fixture();
	await adapter.initializeResource(initial);
	const input = {
		actor: owner,
		resourceId: project.id,
		requiredEligibleSubjects: [recipient],
		occurredAt: new Date(),
		idempotencyKey: "move",
		idempotencyFingerprint: "move",
		expectedResourceVersion: "1",
		expectedSharingRevision: "0",
	};
	const move = (toTenantId: string) =>
		adapter.withLifecycleTransaction((tx) =>
			adapter.resourceMovedInTransaction(tx, {
				...input,
				fromTenantId: tenantId,
				toTenantId,
				resultingResourceVersion: "2",
				async moveResource(sql) {
					await sql.query("UPDATE project SET version='2' WHERE version='1'");
					return "applied";
				},
			}),
		);
	expect(await rejectionOf(move("another"))).toMatchObject({
		code: "UNSUPPORTED_ROUTE",
		message: expect.stringContaining("crossTenantMove"),
	});
	expect(await move(tenantId)).toBe("applied");
	expect(calls.at(-1)?.plan.participants.map((p) => p.role)).toEqual(["actor", "owner", "subject"]);
	expect(await move(tenantId)).toBe("already_applied");
	expect(calls.at(-1)?.phase).toBe("replay");
	await executor.query(
		`UPDATE ${context.auditTable} SET to_tenant_id='other' WHERE action='resource.moved'`,
	);
	expect(await rejectionOf(move(tenantId))).toMatchObject({ code: "EVIDENCE_MISSING" });
	const remove = () =>
		adapter.withLifecycleTransaction((tx) =>
			adapter.resourceDeletedInTransaction(tx, {
				...input,
				tenantId,
				expectedResourceVersion: "2",
				expectedSharingRevision: "1",
				idempotencyKey: "delete",
				idempotencyFingerprint: "delete",
				async deleteResource(sql) {
					await sql.query("DELETE FROM project WHERE version='2'");
					return "applied";
				},
			}),
		);
	expect(await remove()).toBe("applied");
	expect(await remove()).toBe("already_applied");
	expect(calls.at(-1)?.phase).toBe("replay");
	await executor.query(
		`UPDATE ${context.lifecycleTable} SET expected_sharing_revision=NULL WHERE operation='delete'`,
	);
	expect(await remove()).toBe("conflict");
});

test("completion refusal rolls back the effect, receipt, audit and revision", async () => {
	const { adapter, tenant, file, hooks, context } = await fixture();
	await adapter.initializeResource(initial);
	const observer = file.connect();
	const failure = Object.assign(new MembershipBridgeError("PIN_MISMATCH"), {
		cause: { code: "SQLITE_BUSY" },
	});
	let attempts = 0;
	hooks.fence = async (_tx, phase) => {
		if (phase === "completion") {
			attempts++;
			throw failure;
		}
	};
	expect(await rejectionOf(tenant.execute(grant))).toBe(failure);
	expect(attempts).toBe(1);
	expect(observer.query("SELECT rolebook_sharing_revision AS rev FROM project").get()).toEqual({
		rev: 0,
	});
	for (const table of [context.memberTable, context.idempotencyTable, context.auditTable])
		expect(observer.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({
			n: table === context.auditTable ? 1 : 0,
		});
	delete hooks.fence;
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
});

test("owner poison during an in-flight reply survives a caught rejection", async () => {
	const { executor, file } = database();
	const failure = new Error("revoked");
	const error = await rejectionOf(
		withImmediateRetry(executor, async (tx) => {
			const attempt = attestedScopedTransaction(executor, tx, "immediate");
			if (!attempt?.owner) throw new Error("Missing worker");
			const pending = tx.query("INSERT INTO project VALUES ('t','p','1','private')");
			await Promise.resolve();
			attempt.owner.poison(failure);
			expect(await rejectionOf(pending)).toBe(failure);
		}),
	);
	expect(error).toBe(failure);
	expect(file.connect().query("SELECT * FROM project").all()).toEqual([]);
});

test("a worker with query_only enabled refuses immediate begin and is retired", async () => {
	const { executor } = database();
	await executor.query("PRAGMA query_only=ON");
	let opened = false;
	await rejectionOf(
		withImmediateRetry(executor, async () => {
			opened = true;
		}),
	);
	expect(opened).toBe(false);
	expect((await withImmediateRetry(executor, (tx) => tx.query("PRAGMA query_only"))).rows).toEqual([
		{ query_only: 0 },
	]);
});

test("foreign, deferred and detached lifecycle scopes cannot borrow attestation", async () => {
	const { adapter, executor } = await fixture();
	const foreign = database().executor;
	for (const run of [withDeferredRetry, withImmediateRetry]) {
		const error = await rejectionOf(
			run(run === withDeferredRetry ? executor : foreign, async (tx) => {
				await rejectionOf(
					adapter.initializeResourceInTransaction(asImmediateSqliteTransaction(tx), initial),
				);
			}),
		);
		expect(error).toMatchObject({ code: "STALE_FRAME" });
	}
	const stale = await adapter.withLifecycleTransaction(async (tx) => {
		await adapter.initializeResourceInTransaction(tx, initial);
		return tx;
	});
	expect(await rejectionOf(adapter.initializeResourceInTransaction(stale, initial))).toMatchObject({
		code: "STALE_FRAME",
	});
});

test("bound reads and unsupported routes are checked inside the live invocation", async () => {
	const { adapter, hooks, tenant } = await fixture();
	await adapter.initializeResource(initial);
	hooks.begin = async () => {
		for (const operation of [
			adapter.countRoleUsage?.({} as never),
			adapter.readOwnerInventory?.({} as never),
		])
			if (operation)
				expect(await rejectionOf(operation)).toMatchObject({ code: "UNSUPPORTED_ROUTE" });
		expect(
			await adapter.readAccessBatch({
				tenantId,
				resourceIds: ["p"],
				requiredEligibleSubjects: [owner],
			}),
		).toHaveLength(1);
		expect(
			await adapter.readInvitation({ tenantId, resourceId: "p", invitationId: "none" }),
		).toBeUndefined();
		expect(await adapter.listPendingInvitations({ tenantId, resourceId: "p" })).toEqual([]);
		expect(
			await adapter.listCandidates({
				tenantId,
				principals: [owner],
				resourceIds: [],
				limit: 1,
			} as never),
		).toMatchObject({ exhausted: true });
	};
	await tenant.permissions({ resource: project });
	delete hooks.begin;
	expect(
		await tenant.previewCommand?.({
			kind: "grantRole",
			resource: project,
			subject: recipient,
			role: "viewer",
		}),
	).toMatchObject({ ok: true });
	hooks.release = () => false;
	expect(await rejectionOf(tenant.listAccess({ type: "project", limit: 1 }))).toMatchObject({
		reason: "changed",
	});
});

test("an unawaited lifecycle fence paused between statements prevents commit", async () => {
	const { adapter, hooks, file } = await fixture();
	const reached = gate();
	const release = gate();
	let detached: Promise<Error> | undefined;
	hooks.fence = async (tx) => {
		reached.open();
		await release.promise;
		await tx.query("SELECT 1");
	};
	try {
		const result = await rejectionOf(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='2'");
				detached = rejectionOf(adapter.initializeResourceInTransaction(tx, initial));
				await reached.promise;
			}),
		);
		expect(result.message).toContain("Unfinished membership verification");
		expect(file.connect().query("SELECT version FROM project").get()).toEqual({ version: "1" });
	} finally {
		release.open();
		await detached;
	}
	delete hooks.fence;
	expect(await adapter.initializeResource(initial)).toBe("applied");
});

test("a real competing writer releases before retry; only the successful begin attests", async () => {
	const { executor, file } = database();
	const observer = file.connect();
	observer.run("BEGIN IMMEDIATE");
	let attempts = 0;
	let pauses = 0;
	try {
		await withImmediateRetry(
			executor,
			async (tx) => {
				attempts++;
				expect(attestedScopedTransaction(executor, tx, "immediate")).toBeDefined();
				await tx.query("INSERT INTO project VALUES ('t','p','1','private')");
			},
			{
				attempts: 2,
				backoffMs: () => 1,
				wait: async () => {
					pauses++;
					observer.run("ROLLBACK");
				},
			},
		);
		expect({ attempts, pauses }).toEqual({ attempts: 1, pauses: 1 });
		expect(observer.query("SELECT id FROM project").get()).toEqual({ id: "p" });
	} finally {
		if (observer.inTransaction) observer.run("ROLLBACK");
	}
});

test("a lifecycle retry keeps the original invocation's generation pins", async () => {
	const { adapter, hooks, kitToken, context, executor } = await fixture();
	let attempts = 0;
	hooks.fence = async () => {
		attempts++;
		if (attempts === 1) throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
		bridge.verifiedScope(kitToken, {
			tenantId,
			subject: owner,
			deploymentId: "deployment",
			restoreEpoch: "epoch",
			tenantCounter: "7",
			generation: "9007199254740994",
			releaseCheck: () => true,
		});
	};
	expect(await rejectionOf(adapter.initializeResource(initial))).toMatchObject({
		code: "PIN_MISMATCH",
	});
	expect(attempts).toBe(2);
	expect((await executor.query(`SELECT * FROM ${context.ownerTable}`)).rows).toEqual([]);
});

test("bound lifecycle refuses an unverified commit and rolls back application writes", async () => {
	const { adapter, file } = await fixture();
	expect(
		await rejectionOf(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='2'");
			}),
		),
	).toMatchObject({
		code: "EVIDENCE_MISSING",
		message: expect.stringContaining("unverified lifecycle transaction"),
	});
	expect(file.connect().query("SELECT version FROM project").get()).toEqual({ version: "1" });
});

test("bound lifecycle rejects an external immediate scope on its own executor", async () => {
	const { adapter, executor, context, options, attachment } = await fixture();
	const other = createSqliteSharingAdapter(options);
	bridge.attachAdapter(other, attachment);
	for (const run of [withImmediateRetry.bind(null, executor), other.withLifecycleTransaction]) {
		expect(
			await rejectionOf(run(async (tx) => adapter.initializeResourceInTransaction(tx, initial))),
		).toMatchObject({ code: "STALE_FRAME" });
	}
	expect((await executor.query(`SELECT * FROM ${context.ownerTable}`)).rows).toEqual([]);
});

test("busy after entering a caller-owned lifecycle never starts a fresh invocation", async () => {
	const { adapter, hooks, executor, context } = await fixture();
	let attempts = 0;
	const busy = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
	expect(
		await rejectionOf(
			adapter.withLifecycleTransaction(async (tx) => {
				attempts++;
				await adapter.initializeResourceInTransaction(tx, initial);
				hooks.generation = "9007199254740994";
				if (attempts === 1) throw busy;
			}),
		),
	).toBe(busy);
	expect(attempts).toBe(1);
	expect((await executor.query(`SELECT * FROM ${context.ownerTable}`)).rows).toEqual([]);
});

test("mutation receipt keys are independent of lifecycle keys", async () => {
	const { adapter, tenant } = await fixture();
	await adapter.initializeResource(initial);
	const command = { ...grant, idempotencyKey: "resource.initialized" };
	expect(await tenant.execute(command)).toMatchObject({ code: "APPLIED" });
	expect(await tenant.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await tenant.lookupExecution?.(command)).toMatchObject({ status: "committed" });
});

for (const change of ["DELETE FROM", "UPDATE"]) {
	test(`grant replay and lookup require the native actor and audit row (${change})`, async () => {
		const { adapter, tenant, context, executor } = await fixture();
		await adapter.initializeResource(initial);
		expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
		await executor.query(
			`${change} ${context.auditTable} ${change === "UPDATE" ? "SET actor_id='other'" : ""} WHERE action='member.granted'`,
		);
		if (!tenant.lookupExecution) throw new Error("missing lookup");
		const results = await Promise.allSettled([
			tenant.execute(grant),
			tenant.lookupExecution(grant),
		]);
		for (const result of results)
			expect(result).toMatchObject({
				status: "rejected",
				reason: expect.any(MembershipBridgeError),
			});
	});
}

test("lookup misses and conflicts only attest reads, same-owner receipts replay without audit", async () => {
	const { adapter, tenant, calls } = await fixture();
	await adapter.initializeResource(initial);
	calls.length = 0;
	await tenant.lookupExecution?.(grant);
	expect(calls.map((c) => c.phase)).toContain("read");
	expect(calls.map((c) => c.phase)).not.toContain("replay");
	const same = {
		kind: "transferOwnership",
		resource: project,
		to: owner,
		idempotencyKey: grant.idempotencyKey,
	} as const;
	expect(await tenant.execute(same)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await tenant.execute(same)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await tenant.lookupExecution?.(same)).toMatchObject({ status: "committed" });
	expect(calls.at(-1)?.plan.participants.map((p) => p.role)).toEqual([
		"actor",
		"formerOwner",
		"destination",
	]);
	calls.length = 0;
	await tenant.lookupExecution?.(grant);
	expect(calls.map((c) => c.phase)).not.toContain("replay");
});

test("delete replay recovers the last owner of the deleted incarnation and checks its audit", async () => {
	const { adapter, tenant, calls, executor, context } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	expect(await tenant.execute(transfer)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await tenant.lookupExecution?.(transfer)).toMatchObject({ status: "committed" });
	const remove = () =>
		adapter.withLifecycleTransaction((tx) =>
			adapter.resourceDeletedInTransaction(tx, {
				...initial,
				requiredEligibleSubjects: [],
				expectedResourceVersion: "1",
				expectedSharingRevision: "1",
				idempotencyKey: "remove",
				idempotencyFingerprint: "remove",
				async deleteResource(sql) {
					await sql.query("DELETE FROM project");
					return "applied";
				},
			}),
		);
	expect(await remove()).toBe("applied");
	expect(await remove()).toBe("already_applied");
	expect(calls.at(-1)?.plan.participants.find((p) => p.role === "owner")?.subject).toEqual(
		recipient,
	);
	await executor.query(
		`UPDATE ${context.auditTable} SET actor_id='other' WHERE action='resource.deleted'`,
	);
	expect(await rejectionOf(remove())).toMatchObject({ code: "EVIDENCE_MISSING" });
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action='resource.deleted'`);
	expect(await rejectionOf(remove())).toMatchObject({ code: "EVIDENCE_MISSING" });
});

test("empty batch and empty principal projections still verify each read snapshot", async () => {
	const { adapter, tenant, calls, hooks } = await fixture();
	await adapter.initializeResource(initial);
	hooks.begin = async () => {
		const input = { tenantId, requiredEligibleSubjects: [owner] };
		calls.length = 0;
		expect(await adapter.readAccessBatch({ ...input, resourceIds: [] })).toEqual([]);
		expect(
			await adapter.readAccessBatch({ ...input, resourceIds: ["p"], requestingPrincipals: [] }),
		).toEqual([]);
		expect(
			await adapter.readAccess({ ...input, resourceId: "p", requestingPrincipals: [] }),
		).toBeUndefined();
		expect(calls.map((c) => c.phase)).toEqual(["read", "read", "read"]);
		expect(new Set(calls.map((c) => c.tx)).size).toBe(3);
	};
	await tenant.permissions({ resource: project });
});

test("eligible strict page without bound identity scope stops before eligibility", async () => {
	const { adapter, tenant, hooks } = await fixture();
	await adapter.initializeResource(initial);
	hooks.omitScope = true;
	expect(await rejectionOf(tenant.listAccess({ type: "project", limit: 1 }))).toMatchObject({
		reason: "identity_evidence_missing",
	});
	expect(hooks.eligibilityReads ?? 0).toBe(0);
});

for (const setting of ["synchronous = NORMAL", "busy_timeout = 25", "foreign_keys = OFF"]) {
	test(`immediate writes refuse and retire a worker after PRAGMA ${setting}`, async () => {
		const { adapter, tenant, executor, context } = await fixture();
		await executor.query(`PRAGMA ${setting}`);
		await rejectionOf(adapter.initializeResource(initial));
		expect((await executor.query(`SELECT * FROM ${context.ownerTable}`)).rows).toEqual([]);
		expect(await adapter.initializeResource(initial)).toBe("applied");
		await executor.query(`PRAGMA ${setting}`);
		await rejectionOf(tenant.execute(grant));
		expect((await executor.query(`SELECT * FROM ${context.memberTable}`)).rows).toEqual([]);
		expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
	});
}

test("initialization refuses an existing owner without matching provenance", async () => {
	const { adapter, executor, context } = await fixture();
	await adapter.initializeResource(initial);
	await executor.query(`UPDATE ${context.auditTable} SET subject_id='other'`);
	expect(await rejectionOf(adapter.initializeResource(initial))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
	await executor.query(`DELETE FROM ${context.auditTable}`);
	expect(await rejectionOf(adapter.initializeResource(initial))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
	await executor.query(`UPDATE ${context.ownerTable} SET incarnation_id=NULL`);
	expect(await rejectionOf(adapter.initializeResource(initial))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
});

test("member changes, revocations and leave replay with the stored subject and polarity", async () => {
	const { adapter, tenant, invited, calls } = await fixture();
	await adapter.initializeResource(initial);
	await tenant.execute(grant);
	for (const command of [
		{ ...grant, kind: "changeRole", idempotencyKey: "change" },
		{ kind: "revokeMember", resource: project, subject: recipient, idempotencyKey: "revoke" },
	] as const) {
		expect(await tenant.execute(command)).toMatchObject({ code: "APPLIED" });
		expect(await tenant.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await tenant.lookupExecution?.(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.plan.participants[1]).toEqual({
			role: command.kind === "changeRole" ? "target" : "removedMember",
			subject: recipient,
			positive: command.kind === "changeRole",
		});
	}
	await tenant.execute({ ...grant, idempotencyKey: "restore" });
	const leave = { kind: "leave", resource: project, idempotencyKey: "leave" } as const;
	expect(await invited.execute(leave)).toMatchObject({ code: "APPLIED" });
	expect(await invited.execute(leave)).toMatchObject({ code: "ALREADY_APPLIED" });
	expect(await invited.lookupExecution?.(leave)).toMatchObject({ status: "committed" });
	expect(calls.at(-1)?.plan.participants[1]).toEqual({
		role: "removedMember",
		subject: recipient,
		positive: false,
	});
});

for (const operation of ["acceptInvitation", "revokeInvitation"] as const) {
	test(`${operation} replay and lookup attest the stored invitation and historical parties`, async () => {
		const { adapter, tenant, invited, calls } = await fixture();
		await adapter.initializeResource(initial);
		const issued = await tenant.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: recipient },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "issue",
		});
		if (!issued.ok || !issued.invitation) throw new Error("missing invitation");
		const { token, id } = issued.invitation;
		const caller = operation === "acceptInvitation" ? invited : tenant;
		const command =
			operation === "acceptInvitation"
				? ({ kind: operation, resource: project, token, idempotencyKey: "accept" } as const)
				: ({
						kind: operation,
						resource: project,
						invitationId: id,
						idempotencyKey: "revoke",
					} as const);
		expect(await caller.execute(command)).toMatchObject({ code: "APPLIED" });
		expect(await caller.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await caller.lookupExecution?.(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.plan.invitationId).toBe(id);
		expect(
			calls
				.at(-1)
				?.plan.participants.filter((p) => !p.positive)
				.map((p) => p.role),
		).toEqual(operation === "acceptInvitation" ? ["creator"] : ["issuer", "recipient"]);
	});
}

function storedText(value: unknown): string {
	if (typeof value !== "string" || !value) throw new Error("missing stored evidence");
	return value;
}

function party(
	role: MembershipPlan["participants"][number]["role"],
	subject: ResourceRef,
	positive = true,
) {
	return { role, subject, positive };
}

for (const kind of [
	"grantRole",
	"changeRole",
	"revokeMember",
	"leave",
	"transferOwnership",
	"sameOwner",
	"issueInvitation",
	"acceptInvitation",
	"revokeInvitation",
] as const) {
	test(`${kind} completion and replay attest the exact journal and outcome`, async () => {
		const { adapter, tenant, invited, executor, context, calls } = await fixture();
		await adapter.initializeResource(initial);
		const incarnationId = storedText(
			(await executor.query(`SELECT incarnation_id FROM ${context.ownerTable}`)).rows[0]
				?.incarnation_id,
		);

		const issue = {
			kind: "issueInvitation",
			resource: project,
			idempotencyKey: "issue",
			recipient: { type: "subject", subject: recipient },
			role: "viewer",
			expiresAt: new Date(initial.occurredAt.getTime() + 3600000),
		} as const;
		const member = kind === "changeRole" || kind === "revokeMember" || kind === "leave";
		if (member) expect((await tenant.execute(grant)).code).toBe("APPLIED");
		const existing = kind === "acceptInvitation" || kind === "revokeInvitation";
		const issued = existing ? await tenant.execute(issue) : undefined;
		const invitation = issued?.ok ? issued.invitation : undefined;

		const caller = kind === "leave" || kind === "acceptInvitation" ? invited : tenant;
		const actor = caller === tenant ? owner : recipient;
		const participants = [party("actor", actor)];
		const base = { resource: project, idempotencyKey: kind };
		let command: Parameters<typeof tenant.execute>[0];
		switch (kind) {
			case "grantRole":
			case "changeRole":
				command = { ...grant, ...base, kind };
				participants.push(party("target", recipient));
				break;
			case "leave":
			case "revokeMember":
				command = kind === "leave" ? { ...base, kind } : { ...base, kind, subject: recipient };
				participants.push(party("removedMember", recipient, false));
				break;
			case "transferOwnership":
			case "sameOwner":
				command = kind === "sameOwner" ? sameOwner : transfer;
				participants.push(party("formerOwner", owner), party("destination", command.to));
				break;
			case "issueInvitation":
				command = issue;
				participants.push(party("issuer", owner), party("recipient", recipient));
				break;
			case "acceptInvitation":
				if (!invitation) throw new Error("missing invitation");
				command = { ...base, kind, token: invitation.token };
				participants.push(
					party("acceptor", recipient),
					party("recipient", recipient),
					party("creator", owner),
				);
				break;
			case "revokeInvitation":
				if (!invitation) throw new Error("missing invitation");
				command = { ...base, kind, invitationId: invitation.id };
				participants.push(party("issuer", owner, false), party("recipient", recipient, false));
				break;
		}
		calls.length = 0;
		const noop = kind === "sameOwner";
		const result = await caller.execute(command);
		expect(result.code).toBe(noop ? "ALREADY_APPLIED" : "APPLIED");
		const { idempotencyKey } = command;
		const receipt = (
			await executor.query(
				`SELECT idempotency_fingerprint FROM ${context.idempotencyTable} WHERE idempotency_key = ?`,
				[idempotencyKey],
			)
		).rows[0];
		const audit = (
			await executor.query(`SELECT event_id FROM ${context.auditTable} WHERE idempotency_key = ?`, [
				idempotencyKey,
			])
		).rows[0];

		if (noop) expect(audit).toBeUndefined();

		const invitationId =
			kind === "issueInvitation" && result.ok ? result.invitation?.id : invitation?.id;
		if (existing || kind === "issueInvitation") expect(invitationId).toBeString();
		const before = member || existing ? "1" : "0";
		const resultingSharingRevision = noop ? "0" : String(BigInt(before) + 1n);
		const journal = {
			tenantId,
			resource: project,
			operation: command.kind,
			idempotencyKey,
			idempotencyFingerprint: storedText(receipt?.idempotency_fingerprint),
			incarnationId,
			resultingSharingRevision,
			...(noop ? { sameOwnerNoop: true } : { eventId: storedText(audit?.event_id) }),
			...(invitationId ? { invitationId } : {}),
		};
		expect(calls.at(-1)?.phase).toBe("completion");
		expect(calls.at(-1)?.plan).toStrictEqual({
			...journal,
			participants,
			expectedResourceVersion: "1",
			expectedSharingRevision: before,
		});
		// A lookup has only the original command, even when execute could re-authorize a write.
		expect(await caller.lookupExecution?.(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.phase).toBe("replay");
		expect(calls.at(-1)?.plan).toStrictEqual({
			...journal,
			participants: participants.map((entry) =>
				entry.role === "creator" ? { ...entry, positive: false } : entry,
			),
		});
	}, 20_000);
}

test("mutation replay refuses absent or malformed audit event IDs before the fence", async () => {
	const { tenant, adapter, context, executor, calls } = await fixture();
	await adapter.initializeResource(initial);
	expect((await tenant.execute(grant)).code).toBe("APPLIED");
	for (const eventId of ["", "x".repeat(129)]) {
		await executor.query(
			`UPDATE ${context.auditTable} SET event_id=? WHERE action='member.granted'`,
			[eventId],
		);
		calls.length = 0;
		await missingEvidence(tenant.execute(grant), "audit event id");
		expect(calls.some(({ phase }) => phase === "replay")).toBe(false);
	}
});

test("a replay fence can reject a different well-formed mutation event ID", async () => {
	const { tenant, adapter, context, executor, calls, hooks } = await fixture();
	await adapter.initializeResource(initial);
	expect((await tenant.execute(grant)).code).toBe("APPLIED");
	const eventId = storedText(calls.at(-1)?.plan.eventId);
	await executor.query(
		`UPDATE ${context.auditTable} SET event_id='other' WHERE action='member.granted'`,
	);
	hooks.fence = async (_tx, phase, plan) => (phase === "replay" ? plan.eventId === eventId : true);
	await missingEvidence(tenant.execute(grant), "fence refused");
	expect(calls.at(-1)?.plan.eventId).toBe("other");
});

for (const standalone of [true, false]) {
	test(`${standalone ? "standalone" : "transactional"} initialization snapshots the owner, actor and resource before verification`, async () => {
		const { adapter, executor, context, hooks, calls } = await fixture();
		let reads = 0;
		const candidate = { ...owner };
		const input = {
			tenantId,
			resourceId: String(project.id),
			get owner() {
				return ++reads === 1 ? candidate : recipient;
			},
			actor: { ...recipient },
			occurredAt: new Date(1234),
		};
		const mutate = (id: string) => {
			candidate.id = id;
			input.actor.id = `actor-${id}`;
			input.occurredAt.setTime(0);
		};
		hooks.fence = async () => mutate("inside-fence");
		const result = standalone
			? adapter.initializeResource(input)
			: adapter.withLifecycleTransaction((tx) => {
					const pending = adapter.initializeResourceInTransaction(tx, input);
					mutate("b");
					return pending;
				});
		if (standalone) {
			mutate("b");
			input.tenantId = "other";
			input.resourceId = "other";
		}
		expect(await result).toBe("applied");
		expect(reads).toBe(1);
		expect(calls.map((call) => call.phase)).toEqual(["lifecycle"]);
		expect(calls[0]?.plan).toMatchObject({
			tenantId,
			resource: project,
			participants: [party("actor", recipient), party("owner", owner)],
		});
		const key = { tenant_id: tenantId, resource_id: project.id, subject_id: owner.id };
		expect((await executor.query(`SELECT * FROM ${context.ownerTable}`)).rows).toMatchObject([
			{ ...key, created_by_id: recipient.id, created_at: 1234 },
		]);
		expect((await executor.query(`SELECT * FROM ${context.auditTable}`)).rows).toMatchObject([
			{ ...key, action: "resource.initialized", actor_id: recipient.id, occurred_at: 1234 },
		]);
	});
}

for (const operation of ["delete", "move"] as const) {
	test(`${operation} snapshots the lifecycle journal and participants before verification`, async () => {
		const { adapter, executor, context, calls } = await lifecycleFixture();
		calls.length = 0;
		const required = { ...recipient };
		const input = {
			tenantId,
			fromTenantId: tenantId,
			toTenantId: tenantId,
			resourceId: project.id,
			actor: { ...owner },
			requiredEligibleSubjects: [required],
			idempotencyKey: String(operation),
			idempotencyFingerprint: "original",
			occurredAt: new Date(1234),
			expectedResourceVersion: "1",
			expectedSharingRevision: "0",
			resultingResourceVersion: "2",
			async deleteResource(sql: ParameterizedSqliteExecutor) {
				mutate("inside-delete");
				await sql.query("DELETE FROM project WHERE id='p' AND version='1'");
				return "applied" as const;
			},
			async moveResource(sql: ParameterizedSqliteExecutor) {
				mutate("inside-move");
				await sql.query("UPDATE project SET version='2' WHERE id='p' AND version='1'");
				return "applied" as const;
			},
		};
		function mutate(value: string) {
			input.actor.id = value;
			required.id = value;
			input.requiredEligibleSubjects.push({ ...owner });
			input.idempotencyKey = value;
			input.idempotencyFingerprint = value;
			input.expectedSharingRevision = "9";
			input.toTenantId = value;
			input.resultingResourceVersion = value;
			input.occurredAt.setTime(0);
		}
		const result = await adapter.withLifecycleTransaction((tx) => {
			const pending =
				operation === "delete"
					? adapter.resourceDeletedInTransaction(tx, input)
					: adapter.resourceMovedInTransaction(tx, input);
			mutate("after-call");
			return pending;
		});
		expect(result).toBe("applied");
		expect(calls[0]?.phase).toBe("lifecycle");
		expect(calls.at(-1)?.phase).toBe("completion");
		for (const { plan } of calls)
			expect(plan).toMatchObject({
				operation,
				tenantId,
				resource: project,
				participants: [party("actor", owner), party("owner", owner), party("subject", recipient)],
				idempotencyKey: operation,
				idempotencyFingerprint: "original",
				expectedResourceVersion: "1",
				expectedSharingRevision: "0",
			});
		const key = {
			tenant_id: tenantId,
			resource_id: project.id,
			idempotency_key: operation,
			occurred_at: 1234,
		};
		expect((await executor.query(`SELECT * FROM ${context.lifecycleTable}`)).rows).toMatchObject([
			{ ...key, operation, idempotency_fingerprint: "original", expected_sharing_revision: 0 },
		]);
		const action = operation === "move" ? "resource.moved" : "resource.deleted";
		expect(
			(await executor.query(`SELECT * FROM ${context.auditTable} WHERE action=?`, [action])).rows,
		).toMatchObject([
			{
				...key,
				actor_id: owner.id,
				event_id: `${action}:${operation}`,
				to_tenant_id: operation === "move" ? tenantId : null,
			},
		]);
	});
}

async function lifecycleFixture(requiredEligibleSubjects: ResourceRef[] = []) {
	const setup = await fixture();
	const { adapter, executor } = setup;
	await adapter.initializeResource(initial);
	await executor.query(
		"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','other','1','private')",
	);
	const runInTransaction = async (
		tx: ImmediateSqliteTransaction,
		operation: "delete" | "move",
		expectedSharingRevision = "0",
		expectedResourceVersion = "1",
		onMove?: (sql: ParameterizedSqliteExecutor) => Promise<void>,
	) => {
		const input = {
			actor: owner,
			resourceId: project.id,
			occurredAt: new Date(),
			requiredEligibleSubjects,
			expectedSharingRevision,
			expectedResourceVersion,
			idempotencyKey: operation,
			idempotencyFingerprint: `fingerprint-${operation}`,
		};
		if (operation === "delete")
			return adapter.resourceDeletedInTransaction(tx, {
				...input,
				tenantId,
				async deleteResource(sql) {
					await sql.query("DELETE FROM project WHERE id='p'");
					return "applied";
				},
			});
		return adapter.resourceMovedInTransaction(tx, {
			...input,
			fromTenantId: tenantId,
			toTenantId: tenantId,
			resultingResourceVersion: "2",
			async moveResource(sql) {
				await sql.query("UPDATE project SET version='2' WHERE id='p'");
				await onMove?.(sql);
				return "applied";
			},
		});
	};
	const run = (
		operation: "delete" | "move",
		expectedSharingRevision = "0",
		expectedResourceVersion = "1",
		onMove?: (sql: ParameterizedSqliteExecutor) => Promise<void>,
	) =>
		adapter.withLifecycleTransaction(async (tx) => {
			await tx.query("UPDATE project SET version=version || 'x' WHERE id='other'");
			return runInTransaction(
				tx,
				operation,
				expectedSharingRevision,
				expectedResourceVersion,
				onMove,
			);
		});
	const recreate = async () => {
		await executor.query(
			"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','p','1','private')",
		);
		expect(await adapter.initializeResource(initial)).toBe("applied");
	};
	const otherVersion = async () =>
		(await executor.query("SELECT version FROM project WHERE id='other'")).rows[0]?.version;
	return { ...setup, run, runInTransaction, recreate, otherVersion };
}

for (const operation of ["move", "delete"] as const) {
	test(`${operation} completion and replay carry the same journal, parties and audit outcome`, async () => {
		const { run, calls, context, executor, tenant } = await lifecycleFixture([recipient, owner]);
		expect((await tenant.execute(transfer)).code).toBe("APPLIED");
		const incarnationId = storedText(
			(await executor.query(`SELECT incarnation_id FROM ${context.ownerTable}`)).rows[0]
				?.incarnation_id,
		);

		const eventId = operation === "move" ? "resource.moved:move" : "resource.deleted:delete";
		const expected = {
			operation,
			lifecycleOperation: operation,
			tenantId,
			resource: project,
			idempotencyKey: operation,
			idempotencyFingerprint: `fingerprint-${operation}`,
			expectedResourceVersion: "1",
			expectedSharingRevision: "1",
			resultingSharingRevision: operation === "move" ? "2" : "1",
			incarnationId,
			eventId,
			participants: [
				party("actor", owner),
				party("owner", recipient),
				party("subject", recipient),
				party("subject", owner),
			],
		};
		for (const phase of ["completion", "replay"] as const) {
			calls.length = 0;
			expect(await run(operation, "1")).toBe(
				phase === "completion" ? "applied" : "already_applied",
			);
			expect(calls.at(-1)?.phase).toBe(phase);
			expect(calls.at(-1)?.plan).toStrictEqual(expected);
		}
		for (const invalid of ["", "unrelated"]) {
			await executor.query(`UPDATE ${context.auditTable} SET event_id=? WHERE idempotency_key=?`, [
				invalid,
				operation,
			]);
			calls.length = 0;
			await missingEvidence(run(operation, "1"));
			expect(calls).toHaveLength(0);
		}
	}, 20_000);

	test(`${operation} completion refusal rolls back the callback, receipt, audit and floor`, async () => {
		const setup = await lifecycleFixture();
		const { hooks, context, run, tenant } = setup;
		expect((await tenant.execute(grant)).code).toBe("APPLIED");
		const snapshot = observeWrites(setup);
		const before = snapshot();
		let completed = false;
		hooks.fence = async (tx, phase, plan) => {
			if (phase !== "completion") return;
			expect(
				(
					await tx.query(`SELECT event_id FROM ${context.auditTable} WHERE idempotency_key=?`, [
						operation,
					])
				).rows,
			).toEqual([{ event_id: plan.eventId }]);
			completed = true;
			return false;
		};
		await missingEvidence(run(operation, "1"), "fence refused");
		expect(completed).toBe(true);
		expect(snapshot()).toEqual(before);
		delete hooks.fence;
		expect(await run(operation, "1")).toBe("applied");
	}, 20_000);
}

test("move replay checks the audit incarnation before opening a replay frame", async () => {
	const { run, context, executor, calls } = await lifecycleFixture();
	expect(await run("move")).toBe("applied");
	await executor.query(
		`UPDATE ${context.auditTable} SET incarnation_id='other' WHERE action='resource.moved'`,
	);
	calls.length = 0;
	expect(await rejectionOf(run("move"))).toMatchObject({ code: "EVIDENCE_MISSING" });
	expect(calls).toHaveLength(0);
});

test("delete replay conflicts with a reinitialized resource", async () => {
	const { run, recreate, calls, otherVersion } = await lifecycleFixture();
	expect(await run("delete")).toBe("applied");
	await recreate();
	expect(await run("delete")).toBe("conflict");
	expect(calls.at(-1)?.phase).toBe("read");
	expect(await otherVersion()).toBe("1x");
});

test("move replay refuses a replacement incarnation after deletion", async () => {
	const { run, recreate, calls } = await lifecycleFixture();
	expect(await run("move")).toBe("applied");
	expect(await run("delete", "1", "2")).toBe("applied");
	await recreate();
	calls.length = 0;
	expect(await rejectionOf(run("move"))).toMatchObject({ code: "EVIDENCE_MISSING" });
	expect(calls).toHaveLength(0);
});

test("delete replay selects the last transfer by rowid when the clock moves backward", async () => {
	const { run, tenant, invited, executor, context, calls } = await lifecycleFixture();
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	expect(await invited.execute({ ...transfer, to: owner, idempotencyKey: "return" })).toMatchObject(
		{ code: "APPLIED" },
	);
	await executor.query(
		`UPDATE ${context.auditTable} SET occurred_at=CASE idempotency_key WHEN 'return' THEN 1 ELSE 2 END WHERE action='ownership.transferred'`,
	);
	expect(await run("delete", "2")).toBe("applied");
	expect(await run("delete", "2")).toBe("already_applied");
	expect(calls.at(-1)?.plan.participants.find((p) => p.role === "owner")?.subject).toEqual(owner);
});

for (const mode of ["execute", "lookupExecution"] as const) {
	test(`transfer ${mode} replay identifies the owner before the transfer`, async () => {
		const { adapter, tenant, calls } = await fixture();
		await adapter.initializeResource(initial);
		expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
		if (mode === "execute")
			expect(await tenant.execute(transfer)).toMatchObject({ code: "ALREADY_APPLIED" });
		else expect(await tenant.lookupExecution?.(transfer)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.phase).toBe("replay");
		expect(calls.at(-1)?.plan.operation).toBe("transferOwnership");
		expect(calls.at(-1)?.plan.participants).toContainEqual({
			role: "formerOwner",
			subject: owner,
			positive: true,
		});
	});
}

test("concurrent transfers preserve both writers' original owner", async () => {
	const { adapter, tenant, hooks, calls } = await fixture();
	await adapter.initializeResource(initial);
	const prepared = gate();
	let readers = 0;
	hooks.resolve = async (subject) => {
		if (subject.id !== recipient.id) return;
		// Both writers must read the owner before either finishes resolving the destination.
		if (++readers === 2) prepared.open();
		await prepared.promise;
	};
	const results = await Promise.all([tenant.execute(transfer), tenant.execute(transfer)]);
	expect(results.map((result) => result.code).sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
	expect(calls.find((call) => call.phase === "replay")?.plan.participants).toContainEqual({
		role: "formerOwner",
		subject: owner,
		positive: true,
	});
});

test("grant lookup rejects an audit action for a different command with the same parties", async () => {
	const { adapter, tenant, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	expect(await tenant.lookupExecution(grant)).toMatchObject({ status: "committed" });
	await executor.query(
		`UPDATE ${context.auditTable} SET action='member.role_changed' WHERE action='member.granted'`,
	);
	expect(await rejectionOf(tenant.lookupExecution(grant))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
});

test("leave lookup requires its audit even if the departing member later becomes owner", async () => {
	const { adapter, tenant, invited, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	await tenant.execute(grant);
	const leave = { kind: "leave", resource: project, idempotencyKey: "leave" } as const;
	expect(await invited.execute(leave)).toMatchObject({ code: "APPLIED" });
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	if (!invited.lookupExecution) throw new Error("missing lookup");
	expect(await invited.lookupExecution(leave)).toMatchObject({ status: "committed" });
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action='member.left'`);
	expect(await rejectionOf(invited.lookupExecution(leave))).toMatchObject({
		code: "EVIDENCE_MISSING",
	});
});

for (const operation of ["delete", "move"] as const) {
	test(`${operation} commits independent writes only on application and rolls them back on replay`, async () => {
		const { run, otherVersion, calls } = await lifecycleFixture();
		expect(await run(operation)).toBe("applied");
		expect(await otherVersion()).toBe("1x");
		expect(await run(operation)).toBe("already_applied");
		expect(calls.at(-1)?.phase).toBe("replay");
		expect(await otherVersion()).toBe("1x");
	});
	test(`${operation} revision conflicts return the result and roll back independent writes`, async () => {
		const { run, otherVersion, calls } = await lifecycleFixture();
		expect(await run(operation, "9")).toBe("conflict");
		expect(calls.at(-1)?.phase).toBe("read");
		expect(await otherVersion()).toBe("1");
		expect(await run(operation)).toBe("applied");
		expect(await run(operation, "9")).toBe("conflict");
		expect(calls.at(-1)?.phase).toBe("read");
		expect(await otherVersion()).toBe("1x");
	});
}

test("grant replay requires the live incarnation on the audit row", async () => {
	const { adapter, tenant, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	await tenant.execute(grant);
	await executor.query(
		`UPDATE ${context.auditTable} SET incarnation_id='other' WHERE action='member.granted'`,
	);
	expect(await rejectionOf(tenant.execute(grant))).toMatchObject({ code: "EVIDENCE_MISSING" });
});

test("initialization returns non-applied results without committing independent writes", async () => {
	const { adapter, otherVersion, calls } = await lifecycleFixture();
	for (const [input, expected] of [
		[initial, "already_initialized"],
		[{ ...initial, owner: recipient }, "owner_mismatch"],
		[{ ...initial, resourceId: "absent" }, "not_found"],
		[{ ...initial, owner: { type: "team", id: "team" } }, "group_owner"],
	] as const) {
		const result = await adapter.withLifecycleTransaction(async (tx) => {
			await tx.query("UPDATE project SET version='2' WHERE id='other'");
			const outcome = await adapter.initializeResourceInTransaction(tx, input);
			await tx.query("UPDATE project SET version='3' WHERE id='other'");
			return { outcome };
		});
		expect(result).toEqual({ outcome: expected });
		expect(calls.at(-1)?.phase).toBe(
			expected === "not_found" || expected === "group_owner" ? "read" : "lifecycle",
		);
		expect(await otherVersion()).toBe("1");
	}
});

test("transfer replay requires prior ownership evidence in the same incarnation", async () => {
	const { adapter, tenant, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	await executor.query(
		`UPDATE ${context.auditTable} SET incarnation_id='previous' WHERE action='resource.initialized'`,
	);
	expect(await rejectionOf(tenant.execute(transfer))).toMatchObject({ code: "EVIDENCE_MISSING" });
});

const otherInitial = { ...initial, resourceId: "other" };

for (const caught of [false, true]) {
	const handling = caught ? "caught" : "propagated";
	for (const [first, second, outcome] of [
		["initialize", "initialize", "already_initialized"],
		["initialize", "initialize", "not_found"],
		["initialize", "initialize", "owner_mismatch"],
		["initialize", "delete", "already_applied"],
		["initialize", "move", "already_applied"],
		["initialize", "delete", "conflict"],
		["initialize", "move", "conflict"],
		["delete", "initialize", "not_found"],
		["move", "initialize", "not_found"],
		["already_initialized", "initialize", "applied"],
	] as const) {
		test(`mixed lifecycle rejects ${first} then ${second} (${outcome}), error ${handling}`, async () => {
			const setup = await lifecycleFixture();
			const { adapter, executor, context, otherVersion, runInTransaction } = setup;
			if (outcome === "already_applied") {
				expect(await adapter.withLifecycleTransaction((tx) => runInTransaction(tx, second))).toBe(
					"applied",
				);
			}
			const snapshot = observeWrites(setup);
			const before = snapshot();
			let inner: unknown;
			const error = await rejectionOf(
				adapter.withLifecycleTransaction(async (tx) => {
					const initialize = (input: typeof otherInitial) =>
						adapter.initializeResourceInTransaction(tx, input);
					if (first === "already_initialized") expect(await initialize(initial)).toBe(first);
					else if (first === "initialize") expect(await initialize(otherInitial)).toBe("applied");
					else expect(await runInTransaction(tx, first)).toBe("applied");
					await tx.query("UPDATE project SET version='2' WHERE id='other'");
					const inputs = {
						already_initialized: initial,
						not_found: { ...initial, resourceId: "absent" },
						owner_mismatch: { ...initial, owner: recipient },
						applied: otherInitial,
					};
					const next =
						second === "initialize"
							? initialize(inputs[outcome])
							: runInTransaction(tx, second, outcome === "conflict" ? "9" : "0");
					if (!caught) return next;
					return next.catch((failure: unknown) => {
						inner = failure;
					});
				}),
			);
			expect(error).toBeInstanceOf(MembershipBridgeError);
			expect(error).toMatchObject({ code: "UNSUPPORTED_ROUTE" });
			expect(error.message).toContain("mixedLifecycle");
			if (caught) expect(inner).toBe(error);
			expect(await otherVersion()).toBe("1");
			expect((await executor.query(`SELECT resource_id FROM ${context.ownerTable}`)).rows).toEqual(
				second === "delete" && outcome === "already_applied" ? [] : [{ resource_id: "p" }],
			);
			expect(snapshot()).toEqual(before);
		});
	}
}

for (const operation of ["initialize", "delete", "move"] as const) {
	const throwingCall = (
		adapter: Awaited<ReturnType<typeof fixture>>["adapter"],
		tx: ImmediateSqliteTransaction,
		read: () => never,
	) => {
		const input = {
			...initial,
			get resourceId() {
				return read();
			},
			fromTenantId: tenantId,
			toTenantId: tenantId,
			requiredEligibleSubjects: [],
			idempotencyKey: operation,
			idempotencyFingerprint: operation,
			expectedSharingRevision: "0",
			expectedResourceVersion: "1",
			resultingResourceVersion: "2",
			deleteResource: async () => "applied" as const,
			moveResource: async () => "applied" as const,
		};
		if (operation === "initialize") return adapter.initializeResourceInTransaction(tx, input);
		if (operation === "delete") return adapter.resourceDeletedInTransaction(tx, input);
		return adapter.resourceMovedInTransaction(tx, input);
	};

	for (const first of ["applied", "already_initialized", "none"] as const) {
		test(`caught ${operation} getter failure rejects the transaction (prior outcome ${first})`, async () => {
			const setup = await fixture();
			const { adapter, executor } = setup;
			if (first === "already_initialized") await adapter.initializeResource(initial);
			else await executor.query("DELETE FROM project");
			const snapshot = observeWrites(setup);
			const before = snapshot();
			const failure = new Error("snapshot failed");
			let reads = 0;
			let inner: unknown;
			const error = await rejectionOf(
				adapter.withLifecycleTransaction(async (tx) => {
					if (first !== "already_initialized")
						await tx.query(
							"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','p','1','private')",
						);
					if (first !== "none")
						expect(await adapter.initializeResourceInTransaction(tx, initial)).toBe(first);
					await tx.query(
						"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','q','1','private')",
					);
					inner = await rejectionOf(
						throwingCall(adapter, tx, () => {
							reads++;
							throw failure;
						}),
					);
					return "normal";
				}),
			);
			expect(inner).toBe(error);
			if (first === "already_initialized") {
				expect(reads).toBe(0);
				expect(error).toBeInstanceOf(MembershipBridgeError);
				expect(error).toMatchObject({ code: "UNSUPPORTED_ROUTE" });
				expect(error.message).toContain("mixedLifecycle");
			} else {
				expect(reads).toBe(1);
				expect(error).toBe(failure);
			}
			expect(snapshot()).toEqual(before);
		});
	}

	for (const nested of [false, true]) {
		test(`${nested ? "nested" : "stale"} ${operation} rejects before reading input getters`, async () => {
			const setup = await fixture();
			const { adapter, executor } = setup;
			const snapshot = observeWrites(setup);
			const before = snapshot();
			let reads = 0;
			let inner: unknown;
			const run = async (tx: ImmediateSqliteTransaction) => {
				const pending = nested ? adapter.initializeResourceInTransaction(tx, initial) : undefined;
				inner = await rejectionOf(
					throwingCall(adapter, tx, () => {
						reads++;
						throw new Error("unexpected input access");
					}),
				);
				await pending?.catch(() => undefined);
			};
			const error = await rejectionOf(
				nested ? adapter.withLifecycleTransaction(run) : withImmediateRetry(executor, run),
			);
			expect(reads).toBe(0);
			expect(inner).toBe(error);
			expect(error).toBeInstanceOf(MembershipBridgeError);
			expect(error).toMatchObject({ code: nested ? "UNSUPPORTED_ROUTE" : "STALE_FRAME" });
			if (nested) expect(error.message).toContain("nestedLifecycle");
			expect(snapshot()).toEqual(before);
		});
	}
}

test("two applied initializations commit together", async () => {
	const { adapter, executor, context } = await fixture();
	const results = await adapter.withLifecycleTransaction(async (tx) => {
		await tx.query(
			"INSERT INTO project (workspace_id,id,version,visibility) VALUES ('t','other','1','private')",
		);
		return [
			await adapter.initializeResourceInTransaction(tx, initial),
			await adapter.initializeResourceInTransaction(tx, otherInitial),
		];
	});
	expect(results).toEqual(["applied", "applied"]);
	expect(
		(await executor.query(`SELECT resource_id FROM ${context.ownerTable} ORDER BY resource_id`))
			.rows,
	).toEqual([{ resource_id: "other" }, { resource_id: "p" }]);
});

const sameOwner = { ...transfer, to: owner, idempotencyKey: "same-owner" };

function observeWrites({ file, context }: Awaited<ReturnType<typeof fixture>>) {
	const observer = file.connect();
	const tables = [
		"project",
		context.ownerTable,
		context.memberTable,
		context.invitationTable,
		context.idempotencyTable,
		context.lifecycleTable,
		context.auditTable,
		context.revisionFloorTable,
	];
	return () => tables.map((table) => observer.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

async function missingEvidence(operation: Promise<unknown>, detail?: string) {
	const error = await rejectionOf(operation);
	expect(error).toBeInstanceOf(MembershipBridgeError);
	expect(error).toMatchObject({ code: "EVIDENCE_MISSING" });
	if (detail) expect(error.message).toContain(detail);
}

for (const incarnation of [null, "", "x".repeat(129)]) {
	for (const operation of ["grant", "transfer", "noop", "delete", "move"] as const) {
		test(`bound ${operation} refuses ${JSON.stringify(incarnation)} incarnation without backfill`, async () => {
			const setup = await lifecycleFixture();
			const { executor, context, run, tenant } = setup;
			await executor.query(`UPDATE ${context.ownerTable} SET incarnation_id = ?`, [incarnation]);
			if (operation === "transfer" || operation === "grant") {
				const target =
					operation === "transfer"
						? `UPDATE ON ${context.ownerTable}`
						: `INSERT ON ${context.memberTable}`;
				await executor.query(`CREATE TRIGGER reject_write BEFORE ${target}
BEGIN SELECT RAISE(ABORT, 'mutation ran before incarnation check'); END`);
			}
			const snapshot = observeWrites(setup);
			const before = snapshot();
			await missingEvidence(
				operation === "delete" || operation === "move"
					? run(operation)
					: tenant.execute(
							operation === "grant" ? grant : operation === "transfer" ? transfer : sameOwner,
						),
				"owner incarnation",
			);
			expect(snapshot()).toEqual(before);
		});
	}
}

test("unbound organization move still backfills a legacy owner incarnation", async () => {
	const { options, executor, context } = await lifecycleFixture();
	const adapter = createSqliteSharingAdapter({
		...options,
		lockEligibleSubjects: async () => true,
	});
	await executor.query(`UPDATE ${context.ownerTable} SET incarnation_id=NULL`);
	expect(
		await adapter.withLifecycleTransaction((tx) =>
			adapter.resourceMovedInTransaction(tx, {
				...initial,
				fromTenantId: tenantId,
				toTenantId: tenantId,
				requiredEligibleSubjects: [],
				expectedResourceVersion: "1",
				expectedSharingRevision: "0",
				resultingResourceVersion: "2",
				idempotencyKey: "move",
				idempotencyFingerprint: "move",
				async moveResource(sql) {
					await sql.query("UPDATE project SET version='2' WHERE id='p'");
					return "applied";
				},
			}),
		),
	).toBe("applied");
	const id = (await executor.query(`SELECT incarnation_id FROM ${context.ownerTable}`)).rows[0]
		?.incarnation_id;
	expect(id).toMatch(/^[a-f0-9-]{36}$/);
});

test("move replay fences the pre-move owner even after a transfer", async () => {
	const { run, tenant, hooks, calls } = await lifecycleFixture();
	expect(await run("move")).toBe("applied");
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	expect(await run("move")).toBe("already_applied");
	expect(calls.at(-1)?.plan.participants.find((p) => p.role === "owner")?.subject).toEqual(owner);
	hooks.fence = async (_tx, phase, plan) => {
		if (
			phase === "replay" &&
			plan.participants.some((p) => p.role === "owner" && p.subject.id === owner.id)
		)
			throw new MembershipBridgeError("PIN_MISMATCH");
	};
	expect(await rejectionOf(run("move"))).toMatchObject({ code: "PIN_MISMATCH" });
});

test("move replay refuses missing ownership history before the move", async () => {
	const { run, tenant, executor, context } = await lifecycleFixture();
	expect(await run("move")).toBe("applied");
	expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action='resource.initialized'`);
	await missingEvidence(run("move"), "moved owner");
});

for (const rejected of [false, null, 0, ""]) {
	test(`non-accepted fence return ${JSON.stringify(rejected)} rolls back initialization`, async () => {
		const setup = await fixture();
		const { adapter, hooks } = setup;
		const snapshot = observeWrites(setup);
		const before = snapshot();
		hooks.fence = async () => rejected;
		await missingEvidence(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='2'");
				return adapter.initializeResourceInTransaction(tx, initial);
			}),
			"fence refused",
		);
		expect(snapshot()).toEqual(before);
		await missingEvidence(adapter.initializeResource(initial), "fence refused");
		expect(snapshot()).toEqual(before);
	});

	for (const operation of ["delete", "move", "mutation", "hooked"] as const) {
		test(`non-accepted fence return ${JSON.stringify(rejected)} rolls back ${operation}`, async () => {
			const setup = await lifecycleFixture();
			const { hooks, tenant, run, kitToken } = setup;
			const snapshot = observeWrites(setup);
			const before = snapshot();
			hooks.fence = async (_tx, phase) =>
				phase === "lifecycle" || phase === "completion" ? rejected : undefined;
			if (operation === "hooked") {
				const transactionHooks: MutationTransactionHooks = {
					deadline: { remainingMs: () => 10000 },
					async enter(tx) {
						await tx.query("UPDATE project SET version='changed' WHERE id='other'");
					},
					async beforeCommit() {},
				};
				bridge.authorizeBoundHooks(kitToken, transactionHooks);
				const port = mutationTransactionPort(tenant);
				if (!port) throw new Error("missing transaction port");
				await missingEvidence(port.execute(grant, transactionHooks), "fence refused");
			} else {
				await missingEvidence(
					operation === "mutation" ? tenant.execute(grant) : run(operation),
					"fence refused",
				);
			}
			expect(snapshot()).toEqual(before);
		});
	}
}

test("non-accepted fence returns propagate on bound reads and replays", async () => {
	const setup = await lifecycleFixture();
	const { tenant, hooks, run } = setup;
	expect(await run("move")).toBe("applied");
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
	const snapshot = observeWrites(setup);
	const before = snapshot();
	hooks.fence = async () => false;
	await missingEvidence(tenant.authorize({ resource: project, action: "read" }), "fence refused");
	hooks.fence = async (_tx, phase) => (phase === "replay" ? false : undefined);
	await missingEvidence(run("move"), "fence refused");
	await missingEvidence(tenant.execute(grant), "fence refused");
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	await missingEvidence(tenant.lookupExecution(grant), "fence refused");
	expect(snapshot()).toEqual(before);
});

for (const mode of ["execute", "lookupExecution"] as const) {
	for (const actor of [owner, recipient]) {
		test(`${mode} refuses a missing transfer audit for actor ${actor.id}`, async () => {
			const tokens = createHmacInvitationTokens(generateInvitationTokenKey());
			let fingerprint = "";
			const { tenant, invited, adapter, context, executor, options } = await fixture({
				...tokens,
				digest(payload) {
					fingerprint = tokens.digest(payload);
					return fingerprint;
				},
			});
			await adapter.initializeResource(initial);
			const caller = actor === owner ? tenant : invited;
			if (actor === owner) {
				expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
			} else {
				// Only the owner can initiate a transfer through Sharing. Seed a legacy
				// adapter receipt using the destination actor's real command fingerprint.
				await invited.lookupExecution?.(transfer);
				const legacy = createSqliteSharingAdapter({
					...options,
					lockEligibleSubjects: async () => true,
				});
				expect(
					await legacy.applyMutation({
						tenantId,
						resourceId: project.id,
						actor,
						requiredEligibleSubjects: [owner, recipient],
						expectedResourceVersion: "1",
						expectedSharingRevision: "0",
						mutation: { kind: "transferOwnership", to: recipient },
						idempotencyKey: transfer.idempotencyKey,
						idempotencyFingerprint: fingerprint,
						audit: {
							...initial,
							actor,
							id: "legacy",
							resourceType: project.type,
							action: "ownership.transferred",
							subject: recipient,
							idempotencyKey: transfer.idempotencyKey,
						},
					}),
				).toMatchObject({ status: "applied" });
			}
			await executor.query(
				`DELETE FROM ${context.auditTable} WHERE action='ownership.transferred'`,
			);
			if (!caller.lookupExecution) throw new Error("missing lookup");
			await missingEvidence(
				mode === "execute" ? caller.execute(transfer) : caller.lookupExecution(transfer),
				"missing audit",
			);
		});
	}
	test(`${mode} refuses a fixed-clock round trip with both transfer audits removed`, async () => {
		const { tenant, invited, adapter, context, executor } = await fixture();
		await adapter.initializeResource({ ...initial, actor: recipient });
		expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
		expect(await invited.execute(sameOwner)).toMatchObject({ code: "APPLIED" });
		await executor.query(`DELETE FROM ${context.auditTable} WHERE action='ownership.transferred'`);
		if (!invited.lookupExecution) throw new Error("missing lookup");
		await missingEvidence(
			mode === "execute" ? invited.execute(sameOwner) : invited.lookupExecution(sameOwner),
			"missing audit",
		);
	});
}

test("missing grant audit cannot prove a no-op on lookup", async () => {
	const { tenant, adapter, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action='member.granted'`);
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	await missingEvidence(tenant.lookupExecution(grant), "missing audit");
});

test("same-owner replay requires initialization evidence", async () => {
	const { tenant, adapter, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(sameOwner)).toMatchObject({ code: "ALREADY_APPLIED" });
	await executor.query(`DELETE FROM ${context.auditTable} WHERE action='resource.initialized'`);
	await missingEvidence(tenant.execute(sameOwner), "missing audit");
});

for (const preceding of ["initial", "grant", "transfer", "move", "recreate"]) {
	test(`same-owner replay proves the revision after ${preceding}`, async () => {
		const { tenant, invited, run, recreate } = await lifecycleFixture();
		if (preceding === "grant")
			expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
		if (preceding === "transfer")
			expect(await tenant.execute(transfer)).toMatchObject({ code: "APPLIED" });
		if (preceding === "move") expect(await run("move")).toBe("applied");
		if (preceding === "recreate") {
			expect(await run("delete")).toBe("applied");
			await recreate();
		}
		const caller = preceding === "transfer" ? invited : tenant;
		const command = preceding === "transfer" ? { ...sameOwner, to: recipient } : sameOwner;
		expect(await caller.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await caller.execute(command)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await caller.lookupExecution?.(command)).toMatchObject({ status: "committed" });
	});
}

for (const operation of ["move", "delete"] as const) {
	test(`bound ${operation} rechecks the incarnation after the lifecycle fence`, async () => {
		const setup = await lifecycleFixture();
		const { hooks, context, run } = setup;
		const snapshot = observeWrites(setup);
		const before = snapshot();
		hooks.fence = async (tx, phase) => {
			if (phase === "lifecycle")
				await tx.query(`UPDATE ${context.ownerTable} SET incarnation_id=NULL`);
		};
		await missingEvidence(run(operation), "owner incarnation");
		expect(snapshot()).toEqual(before);
	});
}

test("same-owner replay requires matching ownership provenance at revision zero", async () => {
	const { tenant, adapter, context, executor } = await fixture();
	await adapter.initializeResource(initial);
	expect(await tenant.execute(sameOwner)).toMatchObject({ code: "ALREADY_APPLIED" });
	for (const change of [
		"actor_id='other'",
		"actor_type='other'",
		"subject_type='other'",
		"occurred_at=1",
		"occurred_at=8640000000000001",
	]) {
		await executor.query(`UPDATE ${context.auditTable} SET ${change}`);
		await missingEvidence(tenant.execute(sameOwner), "missing audit");
		await executor.query(
			`UPDATE ${context.auditTable} SET actor_id='a', actor_type='user', subject_type='user', occurred_at=?`,
			[initial.occurredAt.getTime()],
		);
	}
});

for (const operation of ["move", "delete"] as const) {
	test(`same-owner replay cannot use a ${operation} receipt without its audit`, async () => {
		const { tenant, context, executor, run, recreate } = await lifecycleFixture();
		expect(await run(operation)).toBe("applied");
		if (operation === "delete") await recreate();
		expect(await tenant.execute(sameOwner)).toMatchObject({ code: "ALREADY_APPLIED" });
		await executor.query(
			`DELETE FROM ${context.auditTable} WHERE action IN ('resource.moved','resource.deleted')`,
		);
		await missingEvidence(tenant.execute(sameOwner), "missing audit");
	});
}

for (const operation of ["move", "delete"] as const) {
	test(`${operation} replay uses a later initialization over a legacy transfer`, async () => {
		const { executor, context, tenant, run, calls } = await lifecycleFixture();
		// Upgraded history can contain an older transfer in the same incarnation.
		await executor.query(
			`INSERT INTO ${context.auditTable}
(rowid, event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, incarnation_id)
SELECT rowid - 1, 'legacy', tenant_id, resource_id, actor_type, actor_id, 'ownership.transferred', 'user', 'b', occurred_at + 1, 'legacy', incarnation_id
FROM ${context.auditTable} WHERE action='resource.initialized'`,
		);
		expect(await tenant.execute(sameOwner)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await tenant.lookupExecution?.(sameOwner)).toMatchObject({ status: "committed" });
		expect(await run(operation)).toBe("applied");
		expect(await run(operation)).toBe("already_applied");
		expect(calls.at(-1)?.plan.participants.find((p) => p.role === "owner")?.subject).toEqual(owner);
	});
}

for (const [outcome, code] of [
	["missing", "NOT_FOUND_OR_DENIED"],
	["conflict", "CONFLICT"],
	["replay", "ALREADY_APPLIED"],
	["invalid", "NOT_TENANT_MEMBER"],
] as const) {
	test(`hooked mutation rolls back entry writes on ${outcome}`, async () => {
		const setup = await lifecycleFixture();
		const { tenant, kitToken, executor, file, hooks, calls } = setup;
		if (outcome === "replay")
			expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
		if (outcome === "invalid") hooks.fact = { current: false };
		await executor.query("CREATE TABLE hook_entry (id INTEGER)");
		const observer = file.connect();
		const snapshot = observeWrites(setup);
		const before = snapshot();
		let entered = 0;
		let completed = 0;
		const transactionHooks: MutationTransactionHooks = {
			deadline: { remainingMs: () => 10000 },
			async enter(tx) {
				entered++;
				await tx.query("INSERT INTO hook_entry VALUES (1)");
				if (outcome === "missing") await tx.query("DELETE FROM project WHERE id='p'");
				if (outcome === "conflict")
					await tx.query("UPDATE project SET version=version || 'x' WHERE id='p'");
			},
			async beforeCommit() {
				completed++;
			},
		};
		bridge.authorizeBoundHooks(kitToken, transactionHooks);
		const port = mutationTransactionPort(tenant);
		if (!port) throw new Error("missing transaction port");
		calls.length = 0;
		expect(await port.execute(grant, transactionHooks)).toMatchObject({ code });
		expect(entered).toBeGreaterThan(0);
		expect(completed).toBe(0);
		if (outcome === "replay") expect(calls.at(-1)?.phase).toBe("replay");
		expect(observer.query("SELECT * FROM hook_entry").all()).toEqual([]);
		expect(snapshot()).toEqual(before);
	});
}

test("same-owner transfer rolls back its receipt if authority expires at completion", async () => {
	const setup = await lifecycleFixture();
	const { tenant, hooks, calls } = setup;
	const expiresAt = initial.occurredAt.getTime() + 1000;
	hooks.fact = { current: true, expiresAt };
	hooks.fence = async (_tx, phase) => {
		if (phase === "completion") hooks.now = expiresAt;
	};
	const snapshot = observeWrites(setup);
	const before = snapshot();
	calls.length = 0;
	expect(await tenant.execute(sameOwner)).toMatchObject({ code: "CONFLICT" });
	expect(calls.some(({ phase }) => phase === "completion")).toBe(true);
	expect(snapshot()).toEqual(before);
});

test("an unbound grant backfills a legacy incarnation and stamps its audit", async () => {
	const { options, context, executor } = await lifecycleFixture();
	const adapter = createSqliteSharingAdapter({
		...options,
		lockEligibleSubjects: async () => true,
	});
	await executor.query(`UPDATE ${context.ownerTable} SET incarnation_id=NULL`);
	expect(
		await adapter.applyMutation({
			...initial,
			requiredEligibleSubjects: [owner, recipient],
			expectedResourceVersion: "1",
			expectedSharingRevision: "0",
			mutation: { kind: "grantRole", subject: recipient, role: "viewer" },
			idempotencyKey: grant.idempotencyKey,
			idempotencyFingerprint: "grant",
			audit: {
				...initial,
				id: "legacy",
				resourceType: project.type,
				action: "member.granted",
				subject: recipient,
				idempotencyKey: grant.idempotencyKey,
			},
		}),
	).toMatchObject({ status: "applied" });
	const row = (
		await executor.query(`SELECT incarnation_id FROM ${context.ownerTable}
JOIN ${context.auditTable} USING (tenant_id, resource_id, incarnation_id) WHERE action='member.granted'`)
	).rows[0];
	expect(row?.incarnation_id).toMatch(/^[a-f0-9-]{36}$/);
});

for (const behavior of ["deferred", "immediate"] as const) {
	for (const [status, lookup, code] of [
		["already_applied", "committed", "ALREADY_APPLIED"],
		["conflict", "different_command", "CONFLICT"],
		["missing", "not_found", "SHARING_REVISION_CHANGED"],
	] as const) {
		test(`${behavior} receipt probe rolls back verification writes on ${status}`, async () => {
			const { tenant, executor, hooks, otherVersion } = await lifecycleFixture();
			if (status !== "missing") expect((await tenant.execute(grant)).code).toBe("APPLIED");
			const command =
				status === "conflict" ? { ...grant, subject: { type: "user", id: "c" } } : grant;
			let writes = 0;
			hooks.fence = async (tx, phase) => {
				// A conflict lookup also checks visibility in a separate snapshot.
				if (writes || !attestedScopedTransaction(executor, tx, behavior)) return;
				expect(phase).toBe(status === "already_applied" ? "replay" : "read");
				await tx.query("UPDATE project SET version='changed' WHERE id='other'");
				writes++;
			};
			if (behavior === "deferred")
				expect(await tenant.lookupExecution?.(command)).toMatchObject({ status: lookup });
			else
				expect((await tenant.execute({ ...command, expectedSharingRevision: "9" })).code).toBe(
					code,
				);
			expect(writes).toBe(1);
			expect(await otherVersion()).toBe("1");
		});
	}

	for (const failure of ["pending", "worker", "fence", "rollback"] as const) {
		test(`${behavior} receipt probe preserves ${failure} failure`, async () => {
			const { tenant, executor, hooks, otherVersion } = await lifecycleFixture();
			const error = new Error("verification failed");
			hooks.fence = async (tx) => {
				const attempt = attestedScopedTransaction(executor, tx, behavior);
				if (!attempt) return;
				await tx.query("UPDATE project SET version='changed' WHERE id='other'");
				if (failure === "fence") throw error;
				if (failure === "pending") attempt.pending++;
				if (failure === "worker") attempt.owner?.poison(error);
				if (failure === "rollback") attempt.rollbackOnly = { error };
			};
			if (!tenant.lookupExecution) throw new Error("missing lookup");
			const rejected = await rejectionOf(
				behavior === "deferred"
					? tenant.lookupExecution(grant)
					: tenant.execute({ ...grant, expectedSharingRevision: "9" }),
			);
			if (failure === "pending")
				expect(rejected.message).toContain("Unfinished membership verification");
			else expect(rejected).toBe(error);
			expect(await otherVersion()).toBe("1");
		});
	}
}

for (const origin of ["initial", "grant", "move", "recreate"] as const) {
	test(`historical same-owner receipt survives transfer after ${origin}`, async () => {
		const { tenant, calls, run, recreate } = await lifecycleFixture();
		if (origin === "grant") expect((await tenant.execute(grant)).code).toBe("APPLIED");
		if (origin === "move") expect(await run("move")).toBe("applied");
		if (origin === "recreate") {
			expect(await run("delete")).toBe("applied");
			await recreate();
		}
		const result = { code: "ALREADY_APPLIED", sharingRevision: origin === "initial" ? "0" : "1" };
		expect(await tenant.execute(sameOwner)).toMatchObject(result);
		expect((await tenant.execute(transfer)).code).toBe("APPLIED");
		calls.length = 0;
		expect(await tenant.execute(sameOwner)).toMatchObject(result);
		expect(await tenant.lookupExecution?.(sameOwner)).toMatchObject({
			status: "committed",
			result,
		});
		const parties = [
			party("actor", owner),
			party("formerOwner", owner),
			party("destination", owner),
		];
		expect(calls.filter((c) => c.phase === "replay").map((c) => c.plan.participants)).toEqual([
			parties,
			parties,
		]);
	});
}

async function duplicateAudit(
	{ executor, context }: Awaited<ReturnType<typeof fixture>>,
	action: string,
) {
	const columns =
		"tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, from_tenant_id, to_tenant_id, occurred_at, idempotency_key, incarnation_id";
	await executor.query(
		`INSERT INTO ${context.auditTable} (event_id, ${columns})
SELECT 'duplicate', ${columns} FROM ${context.auditTable} WHERE action=? ORDER BY rowid DESC LIMIT 1`,
		[action],
	);
}

test("reused grant key selects only the live incarnation and refuses duplicate live audits", async () => {
	const setup = await lifecycleFixture();
	const { tenant, run, recreate } = setup;
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED", sharingRevision: "1" });
	expect(await run("delete", "1")).toBe("applied");
	await recreate();
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED", sharingRevision: "3" });
	const result = { code: "ALREADY_APPLIED", sharingRevision: "3" };
	expect(await tenant.execute(grant)).toMatchObject(result);
	expect(await tenant.lookupExecution?.(grant)).toMatchObject({ status: "committed", result });
	await duplicateAudit(setup, "member.granted");
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	await missingEvidence(tenant.execute(grant), "ambiguous audit");
	await missingEvidence(tenant.lookupExecution(grant), "ambiguous audit");
});

test("bound move refuses a floor jump before completion and rolls back callback writes", async () => {
	const setup = await lifecycleFixture();
	const { executor, context, calls, run } = setup;
	await executor.query(`UPDATE ${context.revisionFloorTable} SET sharing_revision=7`);
	const snapshot = observeWrites(setup);
	const before = snapshot();
	calls.length = 0;
	await missingEvidence(run("move"), "move revision");
	expect(calls.map((c) => c.phase)).not.toContain("completion");
	expect(snapshot()).toEqual(before);
});

test("bound move distinguishes an exhausted floor ahead of the resource from genuine exhaustion", async () => {
	const setup = await lifecycleFixture();
	const { executor, context, calls, run } = setup;
	const maximum = "9223372036854775807";
	await executor.query(`UPDATE ${context.revisionFloorTable} SET sharing_revision=?`, [maximum]);
	const snapshot = observeWrites(setup);
	for (const expected of [maximum, "0"]) {
		await executor.query(`UPDATE project SET ${context.revisionColumn}=? WHERE id='p'`, [expected]);
		const before = snapshot();
		calls.length = 0;
		let moved = false;
		const move = run("move", expected, "1", async (tx) => {
			await tx.query("UPDATE project SET visibility='public' WHERE id='other'");
			moved = true;
		});
		if (expected === maximum)
			expect(await rejectionOf(move)).toMatchObject({ code: "SQLITE_LIFECYCLE_CONFLICT" });
		else await missingEvidence(move, "move revision");
		expect(moved).toBe(true);
		expect(calls.map((c) => c.phase)).not.toContain("completion");
		expect(snapshot()).toEqual(before);
	}
});

test("bound move replay requires a live revision beyond its precondition", async () => {
	const setup = await lifecycleFixture();
	const { executor, context, run, tenant } = setup;
	expect(await run("move")).toBe("applied");
	expect((await tenant.execute(grant)).code).toBe("APPLIED");
	expect(await run("move")).toBe("already_applied");
	await executor.query(`UPDATE project SET ${context.revisionColumn}=0 WHERE id='p'`);
	const snapshot = observeWrites(setup);
	const before = snapshot();
	await missingEvidence(run("move"), "move revision");
	expect(snapshot()).toEqual(before);
});

for (const action of [
	"member.granted",
	"resource.moved",
	"resource.initialized",
	"resource.deleted",
]) {
	test(`same-owner replay refuses duplicated ${action} origin`, async () => {
		const setup = await lifecycleFixture();
		const { tenant, run, recreate } = setup;
		if (action === "member.granted") expect((await tenant.execute(grant)).code).toBe("APPLIED");
		if (action === "resource.moved") expect(await run("move")).toBe("applied");
		if (action === "resource.deleted") {
			expect(await run("delete")).toBe("applied");
			await duplicateAudit(setup, action);
			await recreate();
		}
		expect((await tenant.execute(sameOwner)).code).toBe("ALREADY_APPLIED");
		if (action !== "resource.deleted") await duplicateAudit(setup, action);
		if (!tenant.lookupExecution) throw new Error("missing lookup");
		await missingEvidence(tenant.execute(sameOwner));
		await missingEvidence(tenant.lookupExecution(sameOwner));
	});
}

for (const mode of ["execute", "lookupExecution"] as const) {
	for (const scenario of [
		"after recreation",
		"after transfers",
		"current incarnation",
		"null incarnation",
	]) {
		test(`same-owner ${mode} refuses a duplicate deletion (${scenario})`, async () => {
			const setup = await lifecycleFixture();
			const { tenant, invited, run, recreate, context, executor } = setup;
			expect(await run("delete")).toBe("applied");
			await recreate();
			const result = { code: "ALREADY_APPLIED", sharingRevision: "1" };
			expect(await tenant.execute(sameOwner)).toMatchObject(result);
			if (scenario === "after transfers") {
				expect((await tenant.execute(transfer)).code).toBe("APPLIED");
				const next = { ...transfer, to: { type: "user", id: "c" }, idempotencyKey: "next" };
				expect((await invited.execute(next)).code).toBe("APPLIED");
			}
			if (!tenant.lookupExecution) throw new Error("missing lookup");
			expect(await tenant.execute(sameOwner)).toMatchObject(result);
			expect(await tenant.lookupExecution(sameOwner)).toMatchObject({
				status: "committed",
				result,
			});
			await duplicateAudit(setup, "resource.deleted");
			if (scenario === "current incarnation" || scenario === "null incarnation") {
				// Place the duplicate before initialization to isolate the incarnation check.
				const incarnation =
					scenario === "current incarnation"
						? `(SELECT incarnation_id FROM ${context.ownerTable})`
						: "NULL";
				await executor.query(
					`UPDATE ${context.auditTable} SET rowid=-1, incarnation_id=${incarnation} WHERE event_id='duplicate'`,
				);
			}
			await missingEvidence(
				mode === "execute" ? tenant.execute(sameOwner) : tenant.lookupExecution(sameOwner),
				"missing audit",
			);
		});
	}
}

test("same-owner replay refuses a malformed deletion incarnation before initialization", async () => {
	const { tenant, run, recreate, context, executor } = await lifecycleFixture();
	expect(await run("delete")).toBe("applied");
	await recreate();
	expect((await tenant.execute(sameOwner)).code).toBe("ALREADY_APPLIED");
	await executor.query(
		`UPDATE ${context.auditTable} SET incarnation_id='' WHERE action='resource.deleted'`,
	);
	await missingEvidence(tenant.execute(sameOwner), "missing audit");
});

test("same-tenant move rejects an incarnation replaced by its callback", async () => {
	const setup = await lifecycleFixture();
	const { context, run } = setup;
	const snapshot = observeWrites(setup);
	const before = snapshot();
	const result = await rejectionOf(
		run("move", "0", "1", async (tx) => {
			await tx.query(`UPDATE ${context.ownerTable} SET incarnation_id='replacement'`);
		}),
	);
	expect(result.message).toContain("did not preserve the retained owner");
	expect(snapshot()).toEqual(before);
});

test("same-owner replay refuses competing move and grant origins", async () => {
	const { tenant, context, executor, run } = await lifecycleFixture();
	expect(await run("move")).toBe("applied");
	expect((await tenant.execute(sameOwner)).code).toBe("ALREADY_APPLIED");
	expect((await tenant.execute(grant)).code).toBe("APPLIED");
	await executor.query(
		`UPDATE ${context.idempotencyTable} SET resulting_sharing_revision=1 WHERE idempotency_key='grant'`,
	);
	await missingEvidence(tenant.execute(sameOwner));
});

test("receipt probe preserves a worker failure while draining an unawaited statement", async () => {
	const { tenant, hooks } = await lifecycleFixture();
	let statement: Promise<Error> | undefined;
	hooks.fence = async (tx) => {
		statement = rejectionOf(tx.query("SELECT * FROM absent_table"));
	};
	if (!tenant.lookupExecution) throw new Error("missing lookup");
	const error = await rejectionOf(tenant.lookupExecution(grant));
	if (!statement) throw new Error("missing worker statement");
	expect(error).toBe(await statement);
});

test("standalone initialization leaves no writer barrier for absent resources or group owners", async () => {
	const { adapter, file, calls, hooks } = await fixture();
	const observer = file.connect();
	const count = () =>
		observer.query("SELECT count(*) AS n FROM rolebook_control_tenant_writer_barrier").get();
	expect(count()).toEqual({ n: 0 });
	expect(await adapter.initializeResource({ ...initial, owner: { type: "team", id: "g" } })).toBe(
		"group_owner",
	);
	expect(count()).toEqual({ n: 0 });
	expect(await adapter.initializeResource({ ...initial, resourceId: "absent" })).toBe("not_found");
	expect(count()).toEqual({ n: 0 });
	expect(calls.map((call) => call.phase)).toEqual(["read", "read"]);
	const refusal = new Error("deny initialization");
	hooks.fence = async () => {
		throw refusal;
	};
	for (const input of [
		{ ...initial, owner: { type: "team", id: "g" } },
		{ ...initial, resourceId: "absent" },
	]) {
		expect(await rejectionOf(adapter.initializeResource(input))).toBe(refusal);
		expect(count()).toEqual({ n: 0 });
	}
});

for (const [candidate, outcome] of [
	[owner, "already_initialized"],
	[recipient, "owner_mismatch"],
] as const) {
	test(`standalone initialization retries under one invocation and discards ${outcome} fence writes`, async () => {
		const { adapter, file, hooks, calls } = await fixture();
		const observer = file.connect();
		observer.run("CREATE TABLE scratch (attempt INTEGER)");
		hooks.fence = async (tx, phase) => {
			expect(phase).toBe("lifecycle");
			await tx.query("INSERT INTO scratch VALUES (?)", [calls.length]);
			if (calls.length === 1) throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
		};
		expect(await adapter.initializeResource(initial)).toBe("applied");
		expect(calls).toHaveLength(2);
		expect(calls[0]?.invocation).toBe(calls[1]?.invocation);
		expect(calls[0]?.tx).not.toBe(calls[1]?.tx);
		expect(observer.query("SELECT * FROM scratch").all()).toEqual([{ attempt: 2 }]);
		observer.run("DELETE FROM scratch");
		expect(await adapter.initializeResource({ ...initial, owner: candidate })).toBe(outcome);
		expect(calls).toHaveLength(3);
		expect(observer.query("SELECT * FROM scratch").all()).toEqual([]);
	});
}

function queuedFailure() {
	let statement: Promise<Error> | undefined;
	return {
		queue(tx: ParameterizedSqliteExecutor) {
			statement = rejectionOf(tx.query("SELECT * FROM absent_table"));
		},
		async check(operation: Promise<unknown>) {
			const error = await rejectionOf(operation);
			if (!statement) throw new Error("missing worker statement");
			expect(error).toBe(await statement);
			expect(error.message).toContain("absent_table");
		},
	};
}

for (const operation of ["move", "delete"] as const) {
	test(`queued statement failure overrides ${operation} replay`, async () => {
		const setup = await lifecycleFixture();
		const { run, hooks } = setup;
		expect(await run(operation)).toBe("applied");
		const snapshot = observeWrites(setup);
		const before = snapshot();
		const failure = queuedFailure();
		hooks.fence = async (tx, phase) => {
			if (phase === "replay") failure.queue(tx);
		};
		await failure.check(run(operation));
		expect(snapshot()).toEqual(before);
	});
}

test("queued statement failure overrides hooked grant replay", async () => {
	const setup = await lifecycleFixture();
	const { tenant, hooks, kitToken } = setup;
	expect(await tenant.execute(grant)).toMatchObject({ code: "APPLIED" });
	const snapshot = observeWrites(setup);
	const before = snapshot();
	const failure = queuedFailure();
	const transactionHooks: MutationTransactionHooks = {
		deadline: { remainingMs: () => 10000 },
		async enter(tx) {
			await tx.query("UPDATE project SET version='changed' WHERE id='other'");
		},
		async beforeCommit() {
			throw new Error("unexpected commit");
		},
	};
	bridge.authorizeBoundHooks(kitToken, transactionHooks);
	const port = mutationTransactionPort(tenant);
	if (!port) throw new Error("missing transaction port");
	hooks.fence = async (tx, phase) => {
		if (phase === "replay") failure.queue(tx);
	};
	await failure.check(port.execute(grant, transactionHooks));
	expect(snapshot()).toEqual(before);
});

test("queued statement failure overrides a lifecycle conflict but preserves a callback error", async () => {
	const setup = await lifecycleFixture();
	const { adapter, run, hooks } = setup;
	const snapshot = observeWrites(setup);
	const before = snapshot();
	const callbackError = new Error("application refused");
	let statement: Promise<Error> | undefined;
	const error = await rejectionOf(
		adapter.withLifecycleTransaction(async (tx) => {
			await tx.query("UPDATE project SET version='changed'");
			statement = rejectionOf(tx.query("SELECT * FROM absent_table"));
			throw callbackError;
		}),
	);
	expect(error).toBe(callbackError);
	expect((await statement)?.message).toContain("absent_table");
	expect(snapshot()).toEqual(before);
	const failure = queuedFailure();
	hooks.fence = async (tx, phase) => {
		if (phase === "read") failure.queue(tx);
	};
	await failure.check(run("move", "9"));
	expect(snapshot()).toEqual(before);
});

test("queued statement failure survives standalone and wrapped initialization replay", async () => {
	const setup = await lifecycleFixture();
	const { adapter, hooks } = setup;
	const snapshot = observeWrites(setup);
	const before = snapshot();
	const standalone = queuedFailure();
	hooks.fence = async (tx) => {
		await tx.query("UPDATE project SET version='changed' WHERE id='other'");
		standalone.queue(tx);
	};
	await standalone.check(adapter.initializeResource(initial));
	expect(snapshot()).toEqual(before);
	delete hooks.fence;
	const wrapped = queuedFailure();
	await wrapped.check(
		adapter.withLifecycleTransaction(async (tx) => {
			await tx.query("UPDATE project SET version='changed' WHERE id='other'");
			const result = await adapter.initializeResourceInTransaction(tx, initial);
			expect(result).toBe("already_initialized");
			wrapped.queue(tx);
			return result;
		}),
	);
	expect(snapshot()).toEqual(before);
});

test("rollback result cannot hide a sticky transaction error", async () => {
	const { executor } = database();
	const failure = new Error("rollback only");
	expect(
		await rejectionOf(
			withImmediateRetry(executor, async (tx) => {
				markImmediateTransactionRollbackOnly(tx, failure);
				throw new ReceiptRollbackOutcome("ignored");
			}),
		),
	).toBe(failure);
});

test("rollback result cannot hide unfinished lifecycle verification", async () => {
	const { adapter, hooks } = await fixture();
	const reached = gate();
	const release = gate();
	let pending: Promise<Error> | undefined;
	hooks.fence = async () => {
		reached.open();
		await release.promise;
	};
	try {
		const error = await rejectionOf(
			adapter.withLifecycleTransaction(async (tx) => {
				pending = rejectionOf(adapter.initializeResourceInTransaction(tx, initial));
				await reached.promise;
				throw new ReceiptRollbackOutcome("ignored");
			}),
		);
		expect(error.message).toContain("Unfinished membership verification");
	} finally {
		release.open();
		await pending;
	}
});
