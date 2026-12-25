import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import {
	ConsistencyUnavailableError,
	createSharing,
	defineSharing,
	createHmacInvitationTokens,
	generateInvitationTokenKey,
	generateListingCursorKey,
	InvalidCursorError,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	bindMutationHooks,
	membershipBridgeV1 as bridge,
	MutationDeadlineExceededError,
	MembershipBridgeError,
	type MembershipFence,
	type MembershipDispatchRequest,
	type MembershipPlan,
	type MembershipPhase,
	type MutationTransactionHooks,
	mutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import {
	createPostgresSharingAdapter,
	getPostgresAdapterAuthority,
	type CreatePostgresSharingAdapterOptions,
} from "../src/adapter.js";
import { createResourceSharingMigrations, type PostgresResourceDescriptor } from "../src/index.js";
import {
	attestedPgBoundTransaction,
	createPgExecutor,
	openPgBoundTransaction,
	openPgReadCommittedTransaction,
	openPgReadPageLease,
	PostgresCommitOutcomeUnknownError,
	DISARM_TRANSACTION_TIMEOUT_SQL,
	type PgPoolConnection,
} from "../src/pg-executor.js";
import {
	asSerializablePostgresTransaction,
	attestedScopedPgTransaction,
	isRetryableSerializationError,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	markSerializableTransactionRollbackOnly,
	RollbackOutcome,
	withSerializableRetry,
} from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing test capability or evidence");
	return value;
}
const budget = { remainingMs: () => 5000 };
const done = async () => true;

// A thrown value whose prototype cannot be inspected, and errors whose classified fields throw.
function opaqueThrown() {
	const inspectFailure = new Error("inspected");
	const value: unknown = new Proxy(Object.create(null), {
		getPrototypeOf() {
			throw inspectFailure;
		},
	});
	return { inspectFailure, value };
}
function throwingFields(...fields: readonly ("code" | "cause")[]) {
	const inspectFailure = new Error("inspected");
	const error = new Error("fence failed");
	for (const field of fields)
		Object.defineProperty(error, field, {
			get() {
				throw inspectFailure;
			},
		});
	return { inspectFailure, error };
}

// Exercise acknowledgements and lost checkouts that cannot be produced by a healthy pool.
function driver() {
	const trace: string[] = [];
	const released: (boolean | Error | undefined)[] = [];
	const settings: Record<string, string> = {
		server_version_num: "180007",
		transaction_timeout: "0",
		statement_timeout: "0",
		lock_timeout: "0",
		transaction_isolation: "serializable",
		transaction_read_only: "off",
	};
	const pool = Object.assign(new EventEmitter(), {
		options: { pipeline: false },
		async connect(): Promise<PgPoolConnection> {
			pool.emit("acquire", client);
			return client;
		},
	});
	const client = Object.assign(new EventEmitter(), {
		status: "I",
		pipeline: false,
		getTransactionStatus() {
			return client.status;
		},
		release(discard?: boolean | Error) {
			released.push(discard);
			pool.emit("release", undefined, client);
		},
		async query(sql: string, _values?: unknown[]) {
			trace.push(sql);
			const command = sql.split(" ")[0] as string;
			if (command === "BEGIN") client.status = "T";
			if (command === "ROLLBACK" || command === "COMMIT") client.status = "I";
			const rows: Record<string, unknown>[] =
				command === "SHOW" ? [{ [sql.slice(5)]: settings[sql.slice(5)] }] : [];
			return { rows, rowCount: rows.length, command };
		},
	});
	const executor = createPgExecutor(pool);
	return { client, pool, executor, trace, released, settings };
}

describe("membership checkout ownership", () => {
	test("rollback failures override recoverable outcomes but preserve application exceptions", async () => {
		for (const original of [
			new RollbackOutcome("already_initialized"),
			new Error("callback"),
			{ reason: "callback" },
		]) {
			const { executor, client, released } = driver();
			const query = client.query;
			const failure = new Error("rollback failed");
			client.query = async (sql) => {
				if (sql === "ROLLBACK") throw failure;
				return query(sql);
			};
			await expect(
				openPgBoundTransaction(executor, async () => {
					throw original;
				}),
			).rejects.toBe(original instanceof RollbackOutcome ? failure : original);
			expect(released).toEqual([true]);
		}
	});

	test("a recoverable result cannot hide a sticky rollback-only error", async () => {
		const { executor, trace } = driver();
		const failure = new Error("rollback only");
		await expect(
			withSerializableRetry(executor, async (tx) => {
				markSerializableTransactionRollbackOnly(tx, failure);
				throw new RollbackOutcome("ignored");
			}),
		).rejects.toBe(failure);
		expect(trace.at(-1)).toBe("ROLLBACK");
	});

	test("draining a failed statement invalidates only a recoverable rollback result", async () => {
		for (const original of [new RollbackOutcome("already_applied"), new Error("callback")]) {
			const { executor, client, trace } = driver();
			const query = client.query;
			const failure = new Error("query failed");
			client.query = async (sql) => {
				if (sql !== "SELECT pending") return query(sql);
				await Bun.sleep(5);
				throw failure;
			};
			await expect(
				openPgBoundTransaction(executor, async (tx) => {
					void tx.query("SELECT pending").catch(() => undefined);
					await Bun.sleep(1);
					throw original;
				}),
			).rejects.toBe(original instanceof RollbackOutcome ? failure : original);
			expect(trace.at(-1)).toBe("ROLLBACK");
		}
	});

	test("requires pool events, status and exact transaction tags without releasing a proxy", async () => {
		const { pool, released } = driver();
		await expect(
			openPgBoundTransaction(createPgExecutor({ connect: pool.connect }), done),
		).rejects.toThrow();
		expect(released).toEqual([]);
		const proxied = driver();
		proxied.pool.connect = async () => {
			const proxy = new Proxy(proxied.client, {});
			proxied.pool.emit("acquire", proxy);
			return proxy;
		};
		await expect(openPgBoundTransaction(proxied.executor, done)).rejects.toThrow();
		expect(proxied.released).toEqual([]);
		for (const missing of ["getTransactionStatus", "pipeline", "BEGIN", "COMMIT", "idle"]) {
			const fixture = driver();
			Reflect.deleteProperty(fixture.client, missing);
			const query = fixture.client.query;
			fixture.client.query = async (sql) => {
				const result = await query(sql);
				if (result.command === missing) Reflect.deleteProperty(result, "command");
				if (sql === "COMMIT" && missing === "idle") fixture.client.status = "T";
				return result;
			};
			await expect(openPgBoundTransaction(fixture.executor, done)).rejects.toThrow();
			expect(fixture.released).toEqual([true]);
		}
	});
	test("refuses an unannounced, returned or concurrently claimed client without releasing it", async () => {
		const { pool, client, executor, released } = driver();
		const connect = pool.connect;
		pool.connect = async () => client;
		await expect(openPgBoundTransaction(executor, done)).rejects.toBeInstanceOf(
			ConsistencyUnavailableError,
		);
		pool.connect = async () => {
			await connect();
			pool.emit("release", undefined, client);
			return client;
		};
		await expect(openPgBoundTransaction(executor, done)).rejects.toThrow();
		pool.connect = connect;
		await openPgBoundTransaction(executor, async () => {
			pool.connect = async () => client;
			await expect(openPgBoundTransaction(executor, done)).rejects.toThrow();
			expect(released).toEqual([]);
		});
		expect(released).toEqual([false]);
		expect(pool.listenerCount("acquire")).toBe(1);
		expect(client.listenerCount("error")).toBe(0);
	});
	test("rejects a late checkout, sibling query and lost commit acknowledgement", async () => {
		const late = driver();
		const connect = late.pool.connect;
		let resume!: () => void;
		const paused = new Promise<void>((resolve) => {
			resume = resolve;
		});
		late.pool.connect = async () => {
			await paused;
			return connect();
		};
		await expect(
			openPgBoundTransaction(late.executor, done, { remainingMs: () => 10 }),
		).rejects.toThrow();
		resume();
		await Bun.sleep(5);
		expect(late.released).toEqual([true]);
		expect(late.trace).toEqual([]);
		const sibling = driver();
		await expect(
			openPgBoundTransaction(sibling.executor, async (tx) => {
				await Promise.allSettled([tx.query("SELECT 1"), tx.query("SELECT 2")]);
			}),
		).rejects.toThrow("sequential");
		expect(sibling.trace).not.toContain("SELECT 2");
		expect(sibling.trace.at(-1)).toBe("ROLLBACK");
		const lost = driver();
		const query = lost.client.query;
		lost.client.query = async (sql) => {
			if (sql === "COMMIT") throw Object.assign(new Error("lost"), { cause: { code: "40001" } });
			return query(sql);
		};
		const error = await openPgBoundTransaction(lost.executor, done).catch(
			(cause: unknown) => cause,
		);
		expect(error).toBeInstanceOf(PostgresCommitOutcomeUnknownError);
		expect(isRetryableSerializationError(error)).toBe(false);
		expect(lost.trace.at(-1)).toBe("SHOW transaction_read_only");
		expect(lost.released).toEqual([true]);
	});
	test("does not commit or release a replaced checkout", async () => {
		const { pool, client, executor, trace, released } = driver();
		await expect(
			openPgBoundTransaction(executor, async () => {
				pool.emit("release", undefined, client);
				pool.emit("acquire", client);
			}),
		).rejects.toThrow();
		expect(trace).not.toContain("COMMIT");
		expect(released).toEqual([]);
	});
	test("refuses pipeline and discards a dirty checkout before BEGIN, including after synchronization", async () => {
		const f = driver();
		f.pool.options.pipeline = true;
		await expect(openPgBoundTransaction(f.executor, done)).rejects.toThrow();
		expect(f.released).toEqual([]);
		for (const dirty of ["pipeline", "T", "E", "unknown", "sync"]) {
			const { client, executor, trace, released } = driver();
			if (dirty === "pipeline") client.pipeline = true;
			else if (dirty === "sync") {
				const query = client.query;
				client.query = async (sql) => {
					client.status = "T";
					return query(sql);
				};
			} else client.status = dirty;
			await expect(openPgBoundTransaction(executor, done)).rejects.toThrow();
			expect(trace).toEqual(dirty === "sync" ? [""] : []);
			expect(released).toEqual([true]);
		}
	});
	test("bounds synchronization and refuses unknown servers before any caller SQL", async () => {
		const stalled = driver();
		const query = stalled.client.query;
		stalled.client.query = async (sql, values) =>
			sql === "" ? new Promise(() => {}) : query(sql, values);
		await expect(
			openPgBoundTransaction(stalled.executor, done, { remainingMs: () => 20 }),
		).rejects.toThrow();
		expect(stalled.trace).toEqual([]);
		expect(stalled.released).toEqual([true]);
		for (const version of ["160004", "190000", "unknown"]) {
			const { executor, trace, released, settings } = driver();
			settings.server_version_num = version;
			let entered = false;
			await expect(
				openPgBoundTransaction(
					executor,
					async () => {
						entered = true;
					},
					budget,
				),
			).rejects.toBeInstanceOf(ConsistencyUnavailableError);
			expect(entered).toBe(false);
			// SHOW transaction_timeout would fail on an older server: it is never sent.
			expect(trace).toEqual([
				"",
				"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
				"SHOW server_version_num",
				"ROLLBACK",
			]);
			expect(released).toEqual([false]);
		}
	});
	test("arms every bound inside the transaction, stopping a longer running timer first", async () => {
		for (const [own, disarmed, armed] of [
			["0", false, "5000ms"],
			["2s", false, "2000ms"],
			["1min", true, "5000ms"],
		] as const) {
			const { executor, trace, released, settings } = driver();
			settings.transaction_timeout = own;
			expect(await openPgBoundTransaction(executor, done, budget)).toBe(true);
			const bound = Number.parseInt(armed, 10);
			expect(trace).toEqual([
				"",
				"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
				"SHOW server_version_num",
				"SHOW transaction_timeout",
				"SHOW statement_timeout",
				"SHOW lock_timeout",
				...(disarmed ? [DISARM_TRANSACTION_TIMEOUT_SQL] : []),
				`SET LOCAL transaction_timeout = '${armed}'`,
				`SET LOCAL statement_timeout = '${bound - 1}ms'`,
				`SET LOCAL lock_timeout = '${bound - 2}ms'`,
				"SHOW transaction_isolation",
				"SHOW transaction_read_only",
				"COMMIT",
			]);
			expect(released).toEqual([false]);
		}
	});
	/** A budget that a statement spends: `spend[sql]` milliseconds pass while `sql` runs. */
	function timed(own: string, ms: number, spend: Record<string, number>) {
		const d = driver();
		d.settings.transaction_timeout = own;
		let left = ms;
		const query = d.client.query;
		d.client.query = async (sql, values) => {
			left -= spend[sql] ?? 0;
			return query(sql, values);
		};
		return { ...d, deadline: { remainingMs: () => left } };
	}
	test("setup time never extends a session timer that was shorter than the budget at BEGIN", async () => {
		for (const slow of [
			"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
			"SHOW server_version_num",
			"SHOW lock_timeout",
		]) {
			// 3,000 ms of budget is left when only 2,000 ms of the 4,000 ms timer is.
			const { executor, trace, deadline } = timed("4s", 5000, { [slow]: 2000 });
			expect(await openPgBoundTransaction(executor, done, deadline)).toBe(true);
			expect(trace).not.toContain(DISARM_TRANSACTION_TIMEOUT_SQL);
			expect(trace.filter((sql) => sql.startsWith("SET LOCAL"))).toEqual([
				"SET LOCAL transaction_timeout = '2000ms'",
				"SET LOCAL statement_timeout = '1999ms'",
				"SET LOCAL lock_timeout = '1998ms'",
			]);
		}
	});
	test("limits too short for three positive bounds refuse the transaction, never set 0", async () => {
		for (const [name, value] of [
			["transaction_timeout", "1ms"],
			["transaction_timeout", "2ms"],
			["statement_timeout", "1ms"],
		] as const) {
			const { executor, trace, released, settings } = driver();
			settings[name] = value;
			let entered = false;
			await expect(
				openPgBoundTransaction(
					executor,
					async () => {
						entered = true;
					},
					budget,
				),
			).rejects.toBeInstanceOf(ConsistencyUnavailableError);
			expect(entered).toBe(false);
			expect(trace.slice(-2)).toEqual(["SHOW lock_timeout", "ROLLBACK"]);
			expect(released).toEqual([false]);
		}
	});
	test("a bound that cannot be read, disarmed or armed runs no caller SQL and never commits", async () => {
		for (const refused of [
			"SHOW server_version_num",
			"SHOW transaction_timeout",
			"SHOW statement_timeout",
			"SHOW lock_timeout",
			DISARM_TRANSACTION_TIMEOUT_SQL,
			"SET LOCAL transaction_timeout = '5000ms'",
			"SET LOCAL statement_timeout = '4999ms'",
			"SET LOCAL lock_timeout = '4998ms'",
		]) {
			const { client, executor, trace, released, settings } = driver();
			settings.transaction_timeout = "1min";
			const failure = new Error("setting refused");
			const query = client.query;
			client.query = async (sql, values) => {
				const answer = await query(sql, values);
				if (sql !== refused) return answer;
				client.status = "E";
				throw failure;
			};
			let entered = false;
			await expect(
				openPgBoundTransaction(
					executor,
					async () => {
						entered = true;
					},
					budget,
				),
			).rejects.toBe(failure);
			expect(entered).toBe(false);
			expect(trace.slice(-2)).toEqual([refused, "ROLLBACK"]);
			expect(released).toEqual([false]);
		}
	});
	test("a budget spent between stopping the timer and setting ours rolls back", async () => {
		// Nothing left at all, and too little left for three bounds.
		for (const elapsed of [6000, 4998]) {
			const { executor, trace, released, deadline } = timed("1min", 5000, {
				[DISARM_TRANSACTION_TIMEOUT_SQL]: elapsed,
			});
			let entered = false;
			await expect(
				openPgBoundTransaction(
					executor,
					async () => {
						entered = true;
					},
					deadline,
				),
			).rejects.toBeInstanceOf(MutationDeadlineExceededError);
			expect(entered).toBe(false);
			expect(trace.slice(-2)).toEqual([DISARM_TRANSACTION_TIMEOUT_SQL, "ROLLBACK"]);
			expect(released).toEqual([false]);
		}
	});
	test("rejects bad acknowledgements and session loss, drains before rollback", async () => {
		for (const fault of ["BEGIN", "SHOW", "COMMIT", "ROLLBACK", "error", "drain", "lost"]) {
			const { client, executor, trace, released } = driver();
			const query = client.query;
			client.query = async (sql) => {
				const result = await query(sql);
				if (result.command === fault) result.command = "UNKNOWN";
				if (fault === "SHOW" && sql.startsWith("SHOW")) result.rows.push({});
				if (sql === "SELECT pending") {
					await Bun.sleep(10);
					trace.push("settled");
				}
				if (sql === "SELECT lost") client.status = "I";
				return result;
			};
			const run = openPgBoundTransaction(executor, async (tx) => {
				if (fault === "error") client.emit("error", new Error("lost"));
				if (fault === "ROLLBACK") throw new Error("abort");
				if (fault === "drain") {
					void tx.query("SELECT pending");
					await Bun.sleep(1);
				}
				if (fault === "lost") await tx.query("SELECT lost");
			});
			await expect(run).rejects.toBeInstanceOf(
				fault === "COMMIT" ? PostgresCommitOutcomeUnknownError : Error,
			);
			if (fault === "drain") expect(trace.slice(-2)).toEqual(["settled", "ROLLBACK"]);
			if (!["SHOW", "drain"].includes(fault)) expect(released).toEqual([true]);
		}
	});
	test("a caught control statement or nested transaction poisons the owner", async () => {
		for (const sql of [
			"BEGIN",
			"COMMIT",
			"END",
			"ROLLBACK",
			"SAVEPOINT x",
			"RELEASE x",
			"PREPARE TRANSACTION 'x'",
			"SET TRANSACTION READ ONLY",
			"SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
			"SELECT 1; COMMIT",
			"nested",
		]) {
			const { executor, trace } = driver();
			await expect(
				openPgBoundTransaction(executor, async (tx) => {
					const attempted =
						sql === "nested"
							? tx.transaction({ isolationLevel: "serializable" }, done)
							: tx.query(` ; -- empty\r\n /* a /* b */ c */ ${sql}`);
					await expect(attempted).rejects.toThrow();
				}),
			).rejects.toThrow();
			expect(trace.at(-1)).toBe("ROLLBACK");
		}
		for (const code of ["40001", "40P01"])
			expect(
				isRetryableSerializationError(
					Object.assign(new MembershipBridgeError("POISONED"), { cause: { code } }),
				),
			).toBe(false);
	});

	test("classifiers never replace an opaque value or an error with throwing fields", async () => {
		const opaque = opaqueThrown().value;
		const errors = [
			opaque,
			...[["code"], ["cause"], ["code", "cause"]].map(
				(fields) => throwingFields(...(fields as ("code" | "cause")[])).error,
			),
		];
		for (const error of errors) {
			expect(isRetryableSerializationError(error)).toBe(false);
			expect(isRetryableSerializationError({ cause: error })).toBe(false);
			const { executor, trace } = driver();
			await expect(
				withSerializableRetry(executor, async () => {
					throw error;
				}),
			).rejects.toBe(error);
			expect(trace.at(-1)).toBe("ROLLBACK");
		}
		expect(isRetryableSerializationError({ cause: { code: "40001" } })).toBe(true);
	});

	test("rollback failure preserves an opaque application exception on both transaction paths", async () => {
		for (const route of ["bound", "executor"] as const) {
			const { value } = opaqueThrown();
			const { executor, client, released } = driver();
			const query = client.query;
			client.query = async (sql) => {
				if (sql === "ROLLBACK") throw new Error("rollback failed");
				return query(sql);
			};
			const run = async () => {
				throw value;
			};
			await expect(
				route === "bound"
					? openPgBoundTransaction(executor, run)
					: executor.transaction({ isolationLevel: "serializable" }, run),
			).rejects.toBe(value);
			expect(released).toEqual([true]);
		}
	});

	test("a lost commit acknowledgement with uninspectable fields keeps its original cause", async () => {
		for (const route of ["bound", "executor"] as const)
			for (const kind of ["opaque", "code", "cause"] as const) {
				const failure = kind === "opaque" ? opaqueThrown().value : throwingFields(kind).error;
				const { executor, client, released } = driver();
				const query = client.query;
				client.query = async (sql) => {
					if (sql === "COMMIT") throw failure;
					return query(sql);
				};
				const error = await (
					route === "bound"
						? openPgBoundTransaction(executor, done)
						: executor.transaction({ isolationLevel: "serializable" }, done)
				).catch((cause: unknown) => cause);
				expect(error).toBeInstanceOf(PostgresCommitOutcomeUnknownError);
				expect((error as Error).cause).toBe(failure);
				expect(isRetryableSerializationError(error)).toBe(false);
				expect(released).toEqual([true]);
			}
	});
});

const server = postgresTestUrl ? describe : describe.skip;
const actor = { type: "user", id: "owner" };
const tenantId = "tenant";
const project = { type: "project", id: "a" } as const;
const subject = { type: "user", id: "viewer" };
const policy = definePolicy({
	resources: { project: { actions: ["read", "manage", "inspect"] } },
	roles: {
		owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const principal = (subject: ResourceRef, workspace = tenantId) => ({
	eligible: true,
	subject,
	tenantScope: { type: "workspace", id: workspace },
	assignments: [],
});
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return principal(input.subject, input.tenantId);
	},
	async matchesInvitationRecipient({ principal, recipient }) {
		return (
			recipient.type === "subject" &&
			principal.subject.type === recipient.subject.type &&
			principal.subject.id === recipient.subject.id
		);
	},
};
const init = (resourceId: string) => ({
	tenantId,
	actor,
	owner: actor,
	resourceId,
	occurredAt: new Date(),
});
const grant = {
	kind: "grantRole",
	resource: project,
	subject,
	role: "viewer",
	idempotencyKey: "grant",
} as const;

server("private membership bridge on a one-slot PostgreSQL pool", () => {
	const schema = `bridge_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 1,
		connectionTimeoutMillis: 1500,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool, {
		tenantRlsContext: { setting: "app.tenant", getTenantId: () => tenantId },
	});
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
	};
	const kitToken = bridge.createKitToken();
	let generation = "9007199254740993";
	let veto = false;
	const scope = (subject: ResourceRef) =>
		bridge.verifiedScope(kitToken, {
			tenantId,
			subject,
			deploymentId: "deploy",
			restoreEpoch: "epoch",
			tenantCounter: "3",
			generation,
			releaseCheck: async () => {
				expect(pool.waitingCount).toBe(0);
				await executor.query("SELECT 1");
				return !veto;
			},
		});
	let pageReads = 0;
	let omitScope = false;
	let eligibilityReads = 0;
	const pageIdentity: NonNullable<CreatePostgresSharingAdapterOptions["pageIdentity"]> = {
		source: identity,
		resolver: {
			async resolveQueryPrincipalInTransaction({ executor: tx, subject }) {
				expect(attestedScopedPgTransaction(executor, tx)).toBe(false);
				expect((await tx.query("SHOW transaction_read_only")).rows[0]?.transaction_read_only).toBe(
					"on",
				);
				pageReads++;
				const resolution = {
					principal: principal(subject),
					authority: "complete-local-projection" as const,
					revisions: [
						{ domain: "identityProjection" as const, scope: "local", revision: generation },
					],
					expiryDependencies: [],
				};
				if (!omitScope) bridge.bindPageScope(resolution, scope(subject));
				return resolution;
			},
		},
	};
	const dispatches: MembershipDispatchRequest[] = [];
	const calls: { phase: MembershipPhase; plan: MembershipPlan; tx: object }[] = [];
	let fault: ((tx: ParameterizedSqlExecutor, phase: MembershipPhase) => Promise<void>) | undefined;
	let onBegin: (() => Promise<void>) | undefined;
	let fenceResult: { phase: MembershipPhase; value: unknown } | undefined;
	const fence: MembershipFence = async (tx, invocation, phase, plan, frame) => {
		attached.assertCurrent(tx, invocation, phase, frame);
		expect(attestedScopedPgTransaction(executor, tx)).toBe(true);
		expect(attestedPgBoundTransaction(executor, tx)).toBe(false);
		const sql = tx as ParameterizedSqlExecutor;
		expect((await sql.query("SHOW app.tenant")).rows[0]?.["app.tenant"]).toBe(tenantId);
		calls.push({ phase, plan, tx });
		if (phase === "read" && !bridge.readPageScope(tx)) bridge.bindPageScope(tx, scope(actor));
		await fault?.(sql, phase);
		attached.assertCurrent(tx, invocation, phase, frame);
		return (fenceResult?.phase === phase ? fenceResult.value : undefined) as true | undefined;
	};
	const options: CreatePostgresSharingAdapterOptions = {
		executor,
		resource,
		pageIdentity,
		lockEligibleSubjects:
			fence as unknown as CreatePostgresSharingAdapterOptions["lockEligibleSubjects"],
		async readEligibleSubjects() {
			eligibilityReads++;
			return { eligible: true, expiryDependencies: [] };
		},
	};
	const adapter = createPostgresSharingAdapter(options);
	const attachment = {
		protocol: bridge.protocol,
		dialect: "postgres" as const,
		executor,
		context: resource,
		pageIdentity,
		identity,
		fence,
		kitToken,
		dispatch: {
			async begin(_invocation: object, request: MembershipDispatchRequest) {
				dispatches.push(request);
				scope(actor);
				await onBegin?.();
			},
		},
	};
	const attached = bridge.attachAdapter(adapter, attachment);
	const projectSharing = (adapter: ReturnType<typeof createPostgresSharingAdapter>) =>
		createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter,
						ownershipRole: "owner",
						allowLeave: true,
						memberRoles: { viewer: "viewer" },
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
							inspect: "project:inspect",
						},
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: generateListingCursorKey(),
		});
	const sharing = projectSharing(adapter);
	bridge.attachSharingRuntime(sharing, { kitToken, identity });
	const tenant = sharing.forTenant({ tenantId, actor });
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(
			"CREATE TABLE project (workspace_id text NOT NULL,id text NOT NULL,version text NOT NULL, PRIMARY KEY(workspace_id,id))",
		);
		for (const migration of createResourceSharingMigrations(resource))
			await pool.query(migration.sql);
		for (const id of ["a", "b", "c", "d", "e"]) {
			await executor.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
				tenantId,
				id,
			]);
			expect(await adapter.initializeResource(init(id))).toBe("applied");
		}
	});
	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	test("registration requires the exact original checked objects and refuses direct calls", async () => {
		expect(() => bridge.attachAdapter(adapter, attachment)).toThrow();
		for (const changes of [
			{ executor: { ...executor } },
			{ beforeMutationSnapshot: async () => {} },
			{ pageIdentity: new Proxy(pageIdentity, {}) },
			{ lockEligibleSubjects: new Proxy(options.lockEligibleSubjects, {}) },
		]) {
			const other = createPostgresSharingAdapter({ ...options, ...changes });
			expect(() => bridge.attachAdapter(other, { ...attachment, ...changes })).toThrow();
		}
		await expect(
			required(adapter.readAccessBatch)({
				tenantId,
				resourceIds: [],
				requiredEligibleSubjects: [],
			}),
		).rejects.toMatchObject({ code: "NO_INVOCATION" });
		await expect(adapter.pruneSettledRecords({} as never)).rejects.toMatchObject({
			code: "UNSUPPORTED_ROUTE",
		});
		await expect(adapter.applyMutation({} as never)).rejects.toMatchObject({
			code: "NO_INVOCATION",
		});
	});
	test("public transactions, read leases, and copied or closed scopes never attest", async () => {
		const reject = async (tx: ParameterizedSqlExecutor) => {
			expect(attestedPgBoundTransaction(executor, tx)).toBe(false);
			expect(attestedScopedPgTransaction(executor, tx)).toBe(false);
			await expect(
				adapter.initializeResourceInTransaction(asSerializablePostgresTransaction(tx), init("a")),
			).rejects.toMatchObject({ code: "STALE_FRAME" });
		};
		await reject(executor);
		await executor.transaction({ isolationLevel: "serializable" }, reject);
		await expect(withSerializableRetry(executor, reject)).rejects.toThrow();
		await openPgReadCommittedTransaction(executor, 5000, reject);
		const lease = required(openPgReadPageLease(executor, budget));
		try {
			await reject(await lease.begin());
		} finally {
			lease.abort();
			await lease.settled;
		}
		const raw = await openPgBoundTransaction(executor, async (tx) => {
			expect(attestedPgBoundTransaction(executor, tx)).toBe(true);
			expect(attestedPgBoundTransaction(createPgExecutor(pool), tx)).toBe(false);
			return tx;
		});
		await reject(raw);
		const scoped = await adapter.withLifecycleTransaction(async (tx) => {
			await adapter.initializeResourceInTransaction(tx, init("a"));
			return tx;
		});
		await reject(scoped);
		await expect(scoped.query("SELECT 1")).rejects.toThrow("closed");
	});
	test("direct snapshots, batch, candidates and preview use the live invocation", async () => {
		expect((await tenant.authorize({ resource: project, action: "read" })).allowed).toBe(true);
		onBegin = async () => {
			expect(
				await required(adapter.readAccessBatch)({
					tenantId,
					resourceIds: ["a", "b"],
					requiredEligibleSubjects: [actor],
				}),
			).toHaveLength(2);
			expect(
				(
					await adapter.listCandidates({
						tenantId,
						principals: [actor],
						resourceIds: [],
						includeAllTenantResources: true,
						limit: 2,
					})
				).candidates,
			).toHaveLength(2);
			await expect(required(adapter.countRoleUsage)({ tenantId, roles: [] })).rejects.toMatchObject(
				{ code: "UNSUPPORTED_ROUTE" },
			);
		};
		try {
			await tenant.describeAccess({ resource: project });
		} finally {
			onBegin = undefined;
		}
		expect(
			(
				await required(tenant.previewCommand)({
					kind: "grantRole",
					resource: project,
					subject,
					role: "viewer",
				})
			).ok,
		).toBe(true);
		expect(calls.at(-1)?.plan.operation).toBe("previewCommand");
		expect(await required(tenant.lookupExecution)(grant)).toMatchObject({ status: "not_found" });
	});
	test("real SQLSTATE 40001 retries a fresh scope and produces one effect and one receipt", async () => {
		const writes: object[] = [];
		fault = async (tx, phase) => {
			if (phase !== "write") return;
			writes.push(tx);
			if (writes.length === 1) await tx.query("SELECT raise_serialization()");
		};
		await executor.query(
			"CREATE FUNCTION raise_serialization() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE = '40001'; END $$",
		);
		try {
			expect((await tenant.execute(grant)).code).toBe("APPLIED");
		} finally {
			fault = undefined;
		}
		expect(writes).toHaveLength(2);
		expect(writes[0]).not.toBe(writes[1]);
		expect(calls.at(-1)?.phase).toBe("completion");
		expect((await tenant.execute(grant)).code).toBe("ALREADY_APPLIED");
		expect(await required(tenant.lookupExecution)(grant)).toMatchObject({ status: "committed" });
		const { auditTable } = getPostgresAdapterAuthority(adapter);
		expect(
			(await executor.query(`SELECT * FROM ${auditTable} WHERE idempotency_key='grant'`)).rowCount,
		).toBe(1);
	});
	test("fresh same-owner transfer seals and completes without an audit event", async () => {
		const command = {
			kind: "transferOwnership",
			resource: project,
			to: actor,
			idempotencyKey: "same",
		} as const;
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(calls.at(-1)?.phase).toBe("completion");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(calls.at(-1)?.phase).toBe("replay");
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.plan).toMatchObject({
			operation: "transferOwnership",
			participants: [
				{ role: "actor", subject: actor },
				{ role: "formerOwner", subject: actor },
				{ role: "destination", subject: actor },
			],
		});
		expect(
			(
				await executor.query(
					`SELECT * FROM ${getPostgresAdapterAuthority(adapter).auditTable} WHERE idempotency_key='same'`,
				)
			).rowCount,
		).toBe(0);
	});
	test("issue replay proves the stored ID, issuer and recipient without returning a new token", async () => {
		const recipient = { type: "user", id: "invitee" };
		const command = {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: recipient },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "issue",
		} as const;
		const issue = await tenant.execute(command);
		if (!issue.ok || !issue.invitation) throw new Error(issue.code);
		const replay = await tenant.execute(command);
		expect(replay.code).toBe("ALREADY_APPLIED");
		expect(replay).not.toHaveProperty("invitation");
		expect(calls.at(-1)?.plan.invitationId).toBe(issue.invitation.id);
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.plan).toMatchObject({
			operation: "issueInvitation",
			invitationId: issue.invitation.id,
			participants: [
				{ role: "actor", subject: actor },
				{ role: "issuer", subject: actor },
				{ role: "recipient", subject: recipient },
			],
		});
		onBegin = async () => {
			expect(
				(
					await adapter.readInvitation({
						tenantId,
						resourceId: "a",
						invitationId: required(issue.invitation).id,
					})
				)?.id,
			).toBe(required(issue.invitation).id);
			expect(
				await required(adapter.listPendingInvitations)({ tenantId, resourceId: "a" }),
			).toHaveLength(1);
		};
		try {
			await tenant.permissions({ resource: project });
		} finally {
			onBegin = undefined;
		}
		await executor.query(
			`UPDATE ${getPostgresAdapterAuthority(adapter).invitationTable} SET created_by_id='foreign' WHERE invitation_id=$1`,
			[issue.invitation.id],
		);
		await expect(required(tenant.lookupExecution)(command)).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
	});
	test("read-only page evidence and live audit incarnation bind cursors and release veto", async () => {
		const first = await tenant.listAccess({ type: "project", limit: 1 });
		expect(first.nextCursor).toHaveLength(398);
		expect(
			(await tenant.listAccess({ type: "project", limit: 1, cursor: required(first.nextCursor) }))
				.resources,
		).toHaveLength(1);
		expect(
			(await tenant.listAccessible({ type: "project", action: "read", limit: 2 })).resources,
		).toHaveLength(2);
		expect(pageReads).toBeGreaterThanOrEqual(3);
		const history = await tenant.auditHistory({ resource: project, limit: 1 });
		if (!history.ok) throw new Error(history.code);
		expect(history.page.nextCursor).toHaveLength(1423);
		await tenant.auditHistory({
			resource: project,
			limit: 1,
			cursor: required(history.page.nextCursor),
		});
		generation = "9007199254740994";
		await expect(
			tenant.listAccess({ type: "project", limit: 1, cursor: required(first.nextCursor) }),
		).rejects.toBeInstanceOf(InvalidCursorError);
		await expect(
			tenant.auditHistory({
				resource: project,
				limit: 1,
				cursor: required(history.page.nextCursor),
			}),
		).rejects.toBeInstanceOf(InvalidCursorError);
		veto = true;
		try {
			await expect(tenant.listAccess({ type: "project", limit: 1 })).rejects.toThrow();
		} finally {
			veto = false;
		}
	});
	test("approved hooks are bounded, receive a separate view and precede the final check", async () => {
		const order: string[] = [];
		const hooks: MutationTransactionHooks = {
			deadline: budget,
			async enter(tx) {
				expect(tx.bounded).toBe(true);
				expect(attestedScopedPgTransaction(executor, tx)).toBe(false);
				expect(
					(await tx.query("SHOW transaction_timeout", [])).rows[0]?.transaction_timeout,
				).not.toBe("0");
				order.push("enter");
			},
			async beforeCommit() {
				order.push("hook");
			},
		};
		bridge.authorizeBoundHooks(kitToken, hooks);
		fault = async (_, phase) => {
			if (phase !== "read") order.push(phase);
		};
		try {
			const result = await required(mutationTransactionPort(tenant)).execute(
				{ ...grant, resource: { type: "project", id: "b" }, idempotencyKey: "hooked" },
				hooks,
			);
			expect(result.code).toBe("APPLIED");
			expect(order).toEqual(["enter", "write", "hook", "completion"]);
		} finally {
			fault = undefined;
		}
		expect((await executor.query("SHOW transaction_timeout")).rows[0]?.transaction_timeout).toBe(
			"0",
		);
	});
	test("caught poison cannot commit, including after a completion write", async () => {
		const command = {
			...grant,
			resource: { type: "project", id: "c" },
			idempotencyKey: "poison",
		} as const;
		const error = Object.assign(new MembershipBridgeError("POISONED"), {
			cause: { code: "40001" },
		});
		let completions = 0;
		fault = async (tx, phase) => {
			if (phase === "completion") {
				completions++;
				attached.poison(tx, error);
			}
		};
		try {
			await expect(tenant.execute(command)).rejects.toBe(error);
		} finally {
			fault = undefined;
		}
		expect(completions).toBe(1);
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "not_found" });
		await expect(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='invalid' WHERE id='c'");
				await tx.query("COMMIT").catch(() => undefined);
			}),
		).rejects.toThrow();
		expect(
			(await executor.query("SELECT version FROM project WHERE id='c'")).rows[0]?.version,
		).toBe("1");
	});
	test("the pool discards a live dirty client and a non-default timeout survives an abort", async () => {
		const dirty = await pool.connect();
		await dirty.query("BEGIN");
		dirty.release();
		await expect(openPgBoundTransaction(executor, done)).rejects.toBeInstanceOf(
			ConsistencyUnavailableError,
		);
		await executor.query("SET transaction_timeout = '8s'");
		try {
			await expect(
				openPgBoundTransaction(
					executor,
					async (tx) => {
						expect((await tx.query("SHOW transaction_timeout")).rows[0]?.transaction_timeout).toBe(
							"5s",
						);
						await tx.query("UPDATE project SET version='aborted' WHERE id='c'");
						throw new Error("cancel");
					},
					budget,
				),
			).rejects.toThrow("cancel");
			expect((await executor.query("SHOW transaction_timeout")).rows[0]?.transaction_timeout).toBe(
				"8s",
			);
			expect(
				(await executor.query("SELECT version FROM project WHERE id='c'")).rows[0]?.version,
			).toBe("1");
		} finally {
			await executor.query("RESET transaction_timeout");
		}
	});
	test("the server ends a transaction whose session timeout is longer than the budget", async () => {
		// Direct connection: the session SET and the transaction share this pool's one server session.
		await executor.query("SET transaction_timeout = '1min'");
		try {
			const started = performance.now();
			// The client's clock stops once the bounds are set, so only the server can end the work.
			let held: number | undefined;
			const remainingMs = () => held ?? 400 - (performance.now() - started);
			const error = await openPgBoundTransaction(
				executor,
				async (tx) => {
					held = remainingMs();
					await tx.query("UPDATE project SET version='expired' WHERE id='c'");
					while (performance.now() - started < 3_000) await tx.query("SELECT pg_sleep(0.05)");
				},
				{ remainingMs },
			).catch((caught: unknown) => caught);
			expect((error as { code?: string }).code).toBe("25P04");
			expect(performance.now() - started).toBeLessThan(3_000);
			expect(
				(await executor.query("SELECT version FROM project WHERE id='c'")).rows[0]?.version,
			).toBe("1");
		} finally {
			await executor.query("RESET transaction_timeout");
		}
	});
	test("poison after the last verification and a caught lifecycle failure force rollback", async () => {
		const failure = new MembershipBridgeError("POISONED");
		await expect(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='bad' WHERE id='c'");
				attached.poison(tx, failure);
			}),
		).rejects.toBe(failure);
		fault = async (_, phase) => {
			if (phase === "lifecycle") throw failure;
		};
		try {
			await expect(
				adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("UPDATE project SET version='bad' WHERE id='c'");
					await adapter.initializeResourceInTransaction(tx, init("c")).catch(() => undefined);
				}),
			).rejects.toBe(failure);
		} finally {
			fault = undefined;
		}
		expect(
			(await executor.query("SELECT version FROM project WHERE id='c'")).rows[0]?.version,
		).toBe("1");
	});
	test("lifecycle verifies existing owners, same-tenant moves, deletes and receipts", async () => {
		expect(await adapter.initializeResource(init("a"))).toBe("already_initialized");
		expect(await adapter.initializeResource({ ...init("a"), owner: subject })).toBe(
			"owner_mismatch",
		);
		expect(calls.at(-1)?.phase).toBe("lifecycle");
		const common = {
			actor,
			requiredEligibleSubjects: [actor],
			occurredAt: new Date(),
			expectedResourceVersion: "1",
			expectedSharingRevision: "0",
			idempotencyKey: "move",
			idempotencyFingerprint: "digest",
		};
		const move = {
			...common,
			resourceId: "d",
			fromTenantId: tenantId,
			toTenantId: tenantId,
			resultingResourceVersion: "2",
			async moveResource(tx: ParameterizedSqlExecutor) {
				await tx.query("UPDATE project SET version='2' WHERE id='d' AND version='1'");
				return "applied" as const;
			},
		};
		await expect(
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceMovedInTransaction(tx, { ...move, toTenantId: "other" }),
			),
		).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
		for (const expected of ["applied", "already_applied"] as const)
			expect(
				await adapter.withLifecycleTransaction((tx) =>
					adapter.resourceMovedInTransaction(tx, move),
				),
			).toBe(expected);
		const remove = {
			...common,
			tenantId,
			resourceId: "e",
			idempotencyKey: "delete",
			async deleteResource(tx: ParameterizedSqlExecutor) {
				await tx.query("DELETE FROM project WHERE id='e' AND version='1'");
				return "applied" as const;
			},
		};
		const del = () =>
			adapter.withLifecycleTransaction((tx) => adapter.resourceDeletedInTransaction(tx, remove));
		expect(await del()).toBe("applied");
		expect(await del()).toBe("already_applied");
		expect(calls.at(-1)?.phase).toBe("replay");
		await executor.query(
			`UPDATE ${getPostgresAdapterAuthority(adapter).lifecycleTable} SET expected_sharing_revision=NULL WHERE resource_id='e'`,
		);
		expect(await del()).toBe("conflict");
		expect(pool.totalCount).toBe(1);
	});

	const { auditTable, ownerTable, memberTable } = getPostgresAdapterAuthority(adapter);
	async function fresh(id: string) {
		await executor.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
			tenantId,
			id,
		]);
		expect(await adapter.initializeResource(init(id))).toBe("applied");
		return { type: "project", id } as const;
	}

	test("a live pool without checkout event forwarding cannot attest", async () => {
		const silent = createPgExecutor({ connect: () => pool.connect() });
		await expect(openPgBoundTransaction(silent, done)).rejects.toBeInstanceOf(
			ConsistencyUnavailableError,
		);
	});
	test("discards invalid fresh clients and returns the only pool slot", async () => {
		for (const bad of [{ pipeline: true }, { getTransactionStatus: undefined }]) {
			pool.once("acquire", (client) => {
				expect(Reflect.get(client, "pipeline")).toBe(false);
				Object.assign(client, bad);
			});
			await expect(openPgBoundTransaction(executor, done)).rejects.toBeInstanceOf(
				ConsistencyUnavailableError,
			);
			expect(pool.totalCount).toBe(0);
			expect(await openPgBoundTransaction(executor, done)).toBe(true);
		}
	});
	test("unverified lifecycle work rolls back, even after an earlier verified checkout", async () => {
		await adapter.withLifecycleTransaction((tx) =>
			adapter.initializeResourceInTransaction(tx, init("a")),
		);
		await expect(
			adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='bad' WHERE id='a'");
			}),
		).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
		expect(
			(await executor.query("SELECT version FROM project WHERE id='a'")).rows[0]?.version,
		).toBe("1");
	});
	test("initialize retries within one invocation and cannot refresh a generation", async () => {
		let starts = 0;
		const original = generation;
		onBegin = async () => {
			starts++;
		};
		fault = async (_, phase) => {
			if (phase !== "lifecycle") return;
			scope(actor);
			if (generation === original) {
				generation = "9007199254740995";
				throw Object.assign(new Error("retry"), { code: "40001" });
			}
		};
		try {
			await expect(adapter.initializeResource(init("b"))).rejects.toMatchObject({
				code: "PIN_MISMATCH",
			});
			expect(starts).toBe(1);
		} finally {
			generation = original;
			onBegin = undefined;
			fault = undefined;
		}
	});
	test("a caller-owned retry cannot replace a pinned lifecycle invocation", async () => {
		let runs = 0;
		await expect(
			adapter.withLifecycleTransaction(async (tx) => {
				runs++;
				await adapter.initializeResourceInTransaction(tx, init("b"));
				if (runs === 1) throw Object.assign(new Error("deadlock"), { code: "40P01" });
			}),
		).rejects.toMatchObject({ code: "40P01" });
		expect(runs).toBe(1);
	});
	const lifecycleInput = (resourceId: string) => ({
		resourceId,
		actor,
		requiredEligibleSubjects: [actor],
		occurredAt: new Date(),
		expectedResourceVersion: "1",
		expectedSharingRevision: "0",
		idempotencyKey: resourceId,
		idempotencyFingerprint: "digest",
	});
	test("nested lifecycle calls refuse before another checkout", async () => {
		const resource = await fresh("nested");
		const run = adapter.withLifecycleTransaction((tx) =>
			adapter.resourceDeletedInTransaction(tx, {
				...lifecycleInput(resource.id),
				tenantId,
				async deleteResource() {
					for (const nested of [
						() => adapter.initializeResource(init("a")),
						() => adapter.withLifecycleTransaction(done),
						() => adapter.initializeResourceInTransaction(tx, init("a")),
					]) {
						const promise = nested();
						expect(pool.waitingCount).toBe(0);
						await expect(promise).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
					}
					throw new Error("cancel");
				},
			}),
		);
		await expect(run).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
	});
	test("mutation and lifecycle idempotency keys occupy separate namespaces", async () => {
		const command = {
			...grant,
			resource: await fresh("namespace"),
			idempotencyKey: "resource.initialized",
		};
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
	});
	test("malformed, foreign or missing audit actors cannot attest either replay route", async () => {
		const command = { ...grant, resource: await fresh("evidence"), idempotencyKey: "evidence" };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		await executor.query(`ALTER TABLE ${auditTable} ALTER COLUMN actor_id DROP NOT NULL`);
		try {
			for (const value of ["foreign", "", null, undefined]) {
				if (value === undefined)
					await executor.query(`DELETE FROM ${auditTable} WHERE idempotency_key='evidence'`);
				else
					await executor.query(
						`UPDATE ${auditTable} SET actor_id=$1 WHERE idempotency_key='evidence'`,
						[value],
					);
				await expect(tenant.execute(command)).rejects.toBeInstanceOf(MembershipBridgeError);
				await expect(required(tenant.lookupExecution)(command)).rejects.toBeInstanceOf(
					MembershipBridgeError,
				);
			}
		} finally {
			await executor.query(`DELETE FROM ${auditTable} WHERE actor_id IS NULL`);
			await executor.query(`ALTER TABLE ${auditTable} ALTER COLUMN actor_id SET NOT NULL`);
		}
	});
	test("member changes, leave and invitation receipts reconstruct the committed parties", async () => {
		const resource = await fresh("actions");
		const viewer = sharing.forTenant({ tenantId, actor: subject });
		async function replay(api: typeof tenant, command: Parameters<typeof tenant.execute>[0]) {
			const result = await api.execute(command);
			expect(result.code).toBe("APPLIED");
			expect((await api.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(await required(api.lookupExecution)(command)).toMatchObject({ status: "committed" });
			await executor.query(
				`UPDATE ${auditTable} SET actor_id='foreign' WHERE resource_id=$1 AND idempotency_key=$2`,
				[resource.id, command.idempotencyKey],
			);
			await expect(api.execute(command)).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
			await expect(required(api.lookupExecution)(command)).rejects.toMatchObject({
				code: "EVIDENCE_MISSING",
			});
			await executor.query(
				`UPDATE ${auditTable} SET actor_id=$3 WHERE resource_id=$1 AND idempotency_key=$2`,
				[resource.id, command.idempotencyKey, api === tenant ? actor.id : subject.id],
			);
			return result;
		}
		await replay(tenant, { ...grant, resource });
		await replay(tenant, { ...grant, resource, kind: "changeRole", idempotencyKey: "change" });
		await replay(tenant, { kind: "revokeMember", resource, subject, idempotencyKey: "revoke" });
		const issue = {
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
		} as const;
		const first = await replay(tenant, { ...issue, idempotencyKey: "invite" });
		if (!first.ok || !first.invitation) throw new Error(first.code);
		await replay(tenant, {
			kind: "revokeInvitation",
			resource,
			invitationId: first.invitation.id,
			idempotencyKey: "revoke-invite",
		});
		const second = await replay(tenant, { ...issue, idempotencyKey: "invite-again" });
		if (!second.ok || !second.invitation) throw new Error(second.code);
		await replay(viewer, {
			kind: "acceptInvitation",
			resource,
			token: second.invitation.token,
			idempotencyKey: "accept",
		});
		await replay(viewer, { kind: "leave", resource, idempotencyKey: "leave" });
		await replay(tenant, {
			kind: "transferOwnership",
			resource,
			to: subject,
			idempotencyKey: "transfer",
		});
	});
	test("owner and child locks precede verification on no-op and ownership change", async () => {
		const resource = await fresh("locks");
		const trace: string[] = [];
		const client = await pool.connect();
		const query = client.query;
		client.query = new Proxy(query, {
			apply(target, receiver, args) {
				trace.push(String(args[0]));
				return Reflect.apply(target, receiver, args);
			},
		});
		client.release();
		fault = async (_, phase) => {
			trace.push(`verify:${phase}`);
		};
		try {
			for (const to of [actor, subject]) {
				trace.length = 0;
				const command = {
					kind: "transferOwnership",
					resource,
					to,
					idempotencyKey: `transfer-${to.id}`,
				} as const;
				expect((await tenant.execute(command)).code).toBe(
					to === actor ? "ALREADY_APPLIED" : "APPLIED",
				);
				const lock = (table: string) =>
					trace.findIndex((sql) => sql.includes(`FROM ${table}`) && sql.includes("FOR UPDATE"));
				expect(lock(ownerTable)).toBeGreaterThanOrEqual(0);
				expect(lock(ownerTable)).toBeLessThan(trace.indexOf("verify:write"));
				if (to !== actor) {
					expect(lock(memberTable)).toBeGreaterThan(lock(ownerTable));
					expect(lock(memberTable)).toBeLessThan(trace.indexOf("verify:write"));
				}
				expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
				expect(await required(tenant.lookupExecution)(command)).toMatchObject({
					status: "committed",
				});
			}
		} finally {
			fault = undefined;
			client.query = query;
		}
	});
	test("missing initialization provenance never authenticates a legacy owner", async () => {
		await fresh("legacy");
		await executor.query(`DELETE FROM ${auditTable} WHERE resource_id='legacy'`);
		await expect(adapter.initializeResource(init("legacy"))).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
		await executor.query(`UPDATE ${ownerTable} SET incarnation_id='' WHERE resource_id='legacy'`);
		await expect(adapter.initializeResource(init("legacy"))).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
	});
	test("delete replay requires the owner recorded for the deleted incarnation", async () => {
		const resource = await fresh("removed");
		expect(
			(
				await tenant.execute({
					kind: "transferOwnership",
					resource,
					to: subject,
					idempotencyKey: "new-owner",
				})
			).code,
		).toBe("APPLIED");
		const remove = () =>
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceDeletedInTransaction(tx, {
					...lifecycleInput(resource.id),
					tenantId,
					expectedSharingRevision: "1",
					async deleteResource(sql) {
						await sql.query("DELETE FROM project WHERE id='removed'");
						return "applied";
					},
				}),
			);
		expect(await remove()).toBe("applied");
		expect(await remove()).toBe("already_applied");
		expect(calls.at(-1)?.plan.participants).toContainEqual({
			role: "owner",
			subject,
			positive: true,
		});
		await executor.query(
			`DELETE FROM ${auditTable} WHERE incarnation_id=(SELECT incarnation_id FROM ${auditTable} WHERE resource_id='removed' AND action='resource.deleted') AND action<>'resource.deleted'`,
		);
		await expect(remove()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
		await executor.query(
			`DELETE FROM ${auditTable} WHERE resource_id='removed' AND action='resource.deleted'`,
		);
		await expect(remove()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
	});
	test("move replay validates canonical actor and tenant evidence", async () => {
		const resource = await fresh("moved");
		const move = () =>
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceMovedInTransaction(tx, {
					...lifecycleInput(resource.id),
					fromTenantId: tenantId,
					toTenantId: tenantId,
					resultingResourceVersion: "2",
					async moveResource(sql) {
						await sql.query("UPDATE project SET version='2' WHERE id='moved'");
						return "applied";
					},
				}),
			);
		expect(await move()).toBe("applied");
		for (const column of ["actor_id", "from_tenant_id", "to_tenant_id", "idempotency_key"]) {
			await executor.query(
				`UPDATE ${auditTable} SET ${column}='other' WHERE action='resource.moved' AND resource_id='moved'`,
			);
			await expect(move()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
			await executor.query(
				`UPDATE ${auditTable} SET ${column}=$1 WHERE action='resource.moved' AND resource_id='moved'`,
				[column === "actor_id" ? actor.id : column === "idempotency_key" ? resource.id : tenantId],
			);
		}
	});
	function moveInput(resourceId: string) {
		return {
			...lifecycleInput(resourceId),
			fromTenantId: tenantId,
			toTenantId: tenantId,
			resultingResourceVersion: "2",
			async moveResource(sql: ParameterizedSqlExecutor) {
				await sql.query("UPDATE project SET version='2' WHERE id=$1", [resourceId]);
				return "applied" as const;
			},
		};
	}
	function deleteInput(resourceId: string) {
		return {
			...lifecycleInput(resourceId),
			tenantId,
			async deleteResource(sql: ParameterizedSqlExecutor) {
				await sql.query("DELETE FROM project WHERE id=$1", [resourceId]);
				return "applied" as const;
			},
		};
	}
	for (const change of ["audit mismatch", "replacement resource"]) {
		test(`move replay checks the live incarnation before dispatch on ${change}`, async () => {
			const { id } = await fresh(change);
			const input = moveInput(id);
			const move = () =>
				adapter.withLifecycleTransaction((tx) => adapter.resourceMovedInTransaction(tx, input));
			expect(await move()).toBe("applied");
			if (change === "audit mismatch") {
				await executor.query(
					`UPDATE ${auditTable} SET incarnation_id='other' WHERE resource_id=$1 AND action='resource.moved'`,
					[id],
				);
			} else {
				await executor.query("DELETE FROM project WHERE id=$1", [id]);
				await fresh(id);
			}
			const before = calls.length;
			let dispatches = 0;
			onBegin = async () => {
				dispatches++;
			};
			try {
				await expect(move()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
				expect(dispatches).toBe(0);
				expect(calls).toHaveLength(before);
			} finally {
				onBegin = undefined;
			}
		});
	}
	test("delete replay conflicts with a recreated resource before and after initialization", async () => {
		const { id } = await fresh("recreated");
		const input = deleteInput(id);
		const remove = () =>
			adapter.withLifecycleTransaction((tx) => adapter.resourceDeletedInTransaction(tx, input));
		expect(await remove()).toBe("applied");
		await executor.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
			tenantId,
			id,
		]);
		expect(await remove()).toBe("conflict");
		expect(calls.at(-1)?.phase).toBe("read");
		expect(await adapter.initializeResource(init(id))).toBe("applied");
		expect(await remove()).toBe("conflict");
		expect(calls.at(-1)?.phase).toBe("read");
	});
	const transfer = (
		resource: Awaited<ReturnType<typeof fresh>>,
		to = subject,
		idempotencyKey = "transfer",
	) => ({ kind: "transferOwnership", resource, to, idempotencyKey }) as const;
	test("delete replay uses transaction order when ownership timestamps run backwards", async () => {
		const resource = await fresh("clock");
		expect((await tenant.execute(transfer(resource))).code).toBe("APPLIED");
		await executor.query(
			`UPDATE ${auditTable} SET occurred_at='2000-01-01' WHERE resource_id=$1 AND action='ownership.transferred'`,
			[resource.id],
		);
		const input = { ...deleteInput(resource.id), expectedSharingRevision: "1" };
		const remove = () =>
			adapter.withLifecycleTransaction((tx) => adapter.resourceDeletedInTransaction(tx, input));
		expect(await remove()).toBe("applied");
		expect(await remove()).toBe("already_applied");
		expect(calls.at(-1)?.plan.participants).toContainEqual({
			role: "owner",
			subject,
			positive: true,
		});
	});
	function expectTransfer(formerOwner: ResourceRef, destination: ResourceRef) {
		expect(calls.at(-1)).toMatchObject({
			phase: "replay",
			plan: {
				operation: "transferOwnership",
				participants: [
					{ role: "actor", subject: formerOwner, positive: true },
					{ role: "formerOwner", subject: formerOwner, positive: true },
					{ role: "destination", subject: destination, positive: true },
				],
			},
		});
	}
	for (const route of ["lookupExecution", "execute"]) {
		test(`${route} replays each transfer with its original former owner`, async () => {
			const resource = await fresh(`transfers-${route}`);
			const second = sharing.forTenant({ tenantId, actor: subject });
			const next = { type: "user", id: "next" };
			const firstCommand = transfer(resource);
			const secondCommand = transfer(resource, next, "second");
			expect((await tenant.execute(firstCommand)).code).toBe("APPLIED");
			expect((await second.execute(secondCommand)).code).toBe("APPLIED");
			for (const [api, command, from] of [
				[tenant, firstCommand, actor],
				[second, secondCommand, subject],
			] as const) {
				if (route === "lookupExecution")
					expect(await required(api.lookupExecution)(command)).toMatchObject({
						status: "committed",
					});
				else expect((await api.execute(command)).code).toBe("ALREADY_APPLIED");
				expectTransfer(from, command.to);
			}
			await executor.query(
				`DELETE FROM ${auditTable} WHERE resource_id=$1 AND action='resource.initialized'`,
				[resource.id],
			);
			await expect(required(tenant.lookupExecution)(firstCommand)).rejects.toMatchObject({
				code: "EVIDENCE_MISSING",
			});
		});
	}
	test("concurrent transfer writers agree on the former owner and one receipt", async () => {
		const resource = await fresh("simultaneous");
		const command = transfer(resource);
		const results = await Promise.all([tenant.execute(command), tenant.execute(command)]);
		expect(results.map((result) => result.code).sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
		expectTransfer(actor, subject);
		expect(
			(
				await executor.query(
					`SELECT event_id FROM ${auditTable} WHERE resource_id=$1 AND action='ownership.transferred'`,
					[resource.id],
				)
			).rowCount,
		).toBe(1);
	});
	test("lookup rejects a different audit operation with the same participants", async () => {
		const command = { ...grant, resource: await fresh("operation") };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		await executor.query(
			`UPDATE ${auditTable} SET action='member.role_changed' WHERE resource_id=$1 AND action='member.granted'`,
			[command.resource.id],
		);
		await expect(required(tenant.lookupExecution)(command)).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
	});
	test("lookup refuses a missing leave event even when the actor later owns the resource", async () => {
		const resource = await fresh("left");
		const viewer = sharing.forTenant({ tenantId, actor: subject });
		const command = { kind: "leave", resource, idempotencyKey: "leave" } as const;
		expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
		expect((await viewer.execute(command)).code).toBe("APPLIED");
		expect((await tenant.execute(transfer(resource))).code).toBe("APPLIED");
		await executor.query(
			`DELETE FROM ${auditTable} WHERE resource_id=$1 AND action='member.left'`,
			[resource.id],
		);
		await expect(required(viewer.lookupExecution)(command)).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
	});
	test("mutation replay and lookup require the live audit incarnation", async () => {
		const command = { ...grant, resource: await fresh("incarnation") };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		await executor.query(
			`UPDATE ${auditTable} SET incarnation_id='other' WHERE resource_id=$1 AND action='member.granted'`,
			[command.resource.id],
		);
		await expect(tenant.execute(command)).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
		await expect(required(tenant.lookupExecution)(command)).rejects.toMatchObject({
			code: "EVIDENCE_MISSING",
		});
	});
	test("only an applied lifecycle write commits independent application updates", async () => {
		const { id } = await fresh("atomic");
		const marker = await fresh("marker");
		const input = moveInput(id);
		let runs = 0;
		const move = (version: string) =>
			adapter.withLifecycleTransaction(async (tx) => {
				runs++;
				await tx.query("UPDATE project SET version=$1 WHERE id=$2", [version, marker.id]);
				const result = await adapter.resourceMovedInTransaction(tx, input);
				return { result, code: "40001" };
			});
		expect(await move("committed")).toEqual({ result: "applied", code: "40001" });
		expect(await move("replayed")).toEqual({ result: "already_applied", code: "40001" });
		expect(runs).toBe(2);
		expect(
			(await executor.query("SELECT version FROM project WHERE id=$1", [marker.id])).rows[0]
				?.version,
		).toBe("committed");
	});
	test("revision conflicts preserve the result and roll back application updates", async () => {
		const { id } = await fresh("stale");
		for (const operation of ["move", "delete"]) {
			const result = await adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
				const stale = { expectedResourceVersion: "changed", expectedSharingRevision: "2" };
				return operation === "move"
					? adapter.resourceMovedInTransaction(tx, { ...moveInput(id), ...stale })
					: adapter.resourceDeletedInTransaction(tx, { ...deleteInput(id), ...stale });
			});
			expect(result).toBe("conflict");
			expect(calls.at(-1)?.phase).toBe("read");
			expect(
				(await executor.query("SELECT version FROM project WHERE id=$1", [id])).rows[0]?.version,
			).toBe("1");
		}
	});
	test("initialization without a new owner row rolls back application updates", async () => {
		const { id } = await fresh("existing");
		for (const [request, expected] of [
			[init(id), "already_initialized"],
			[{ ...init(id), owner: subject }, "owner_mismatch"],
			[init("absent"), "not_found"],
		] as const) {
			expect(
				await adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
					return adapter.initializeResourceInTransaction(tx, request);
				}),
			).toBe(expected);
			expect(
				(await executor.query("SELECT version FROM project WHERE id=$1", [id])).rows[0]?.version,
			).toBe("1");
		}
	});
	test("empty and malformed reads still verify in their own snapshot", async () => {
		onBegin = async () => {
			const input = { tenantId, requiredEligibleSubjects: [actor] };
			const before = calls.length;
			expect(await required(adapter.readAccessBatch)({ ...input, resourceIds: [] })).toEqual([]);
			expect(
				await required(adapter.readAccessBatch)({
					...input,
					resourceIds: ["a"],
					requestingPrincipals: [],
				}),
			).toEqual([]);
			expect(
				await adapter.readAccess({ ...input, resourceId: "a", requestingPrincipals: [] }),
			).toBeUndefined();
			expect(calls.slice(before).map((call) => call.phase)).toEqual(["read", "read", "read"]);
			expect(new Set(calls.slice(before).map((call) => call.tx)).size).toBe(3);
		};
		try {
			await tenant.permissions({ resource: project });
		} finally {
			onBegin = undefined;
		}
	});
	test("eligible strict pages require a scope before eligibility", async () => {
		omitScope = true;
		const before = eligibilityReads;
		try {
			await expect(tenant.listAccess({ type: "project", limit: 1 })).rejects.toMatchObject({
				reason: "identity_evidence_missing",
			});
			expect(eligibilityReads).toBe(before);
		} finally {
			omitScope = false;
		}
	});

	const { idempotencyTable, lifecycleTable, invitationTable, revisionFloorTable } =
		getPostgresAdapterAuthority(adapter);
	async function snapshot(id: string) {
		const rows = [];
		for (const table of [
			"project",
			ownerTable,
			memberTable,
			invitationTable,
			idempotencyTable,
			lifecycleTable,
			auditTable,
			revisionFloorTable,
		]) {
			rows.push(
				(
					await executor.query(
						`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE ${table === "project" ? "id" : "resource_id"}=$1 ORDER BY 1`,
						[id],
					)
				).rows,
			);
		}
		return rows;
	}
	async function missingEvidence(operation: Promise<unknown>) {
		const error = await operation.catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(MembershipBridgeError);
		expect(error).toMatchObject({ code: "EVIDENCE_MISSING" });
	}
	describe("UUID lifecycle keys", () => {
		const workspace = "abcdefab-1234-1234-1234-1234567890ab";
		const alias = `{${workspace.toUpperCase()}}`;
		const descriptor: PostgresResourceDescriptor = {
			...resource,
			table: [schema, "uuid_project"],
			sharingTablePrefix: "uuid_project",
			hierarchyControl: { schema, prefix: "uuid_control" },
			tenantSqlType: "uuid",
			resourceSqlType: "uuid",
		};
		const token = bridge.createKitToken();
		const check: MembershipFence = async (tx, invocation, phase, _plan, frame) => {
			binding.assertCurrent(tx, invocation, phase, frame);
		};
		const bound = createPostgresSharingAdapter({
			...options,
			resource: descriptor,
			lockEligibleSubjects: check as unknown as typeof options.lockEligibleSubjects,
		});
		const binding = bridge.attachAdapter(bound, {
			...attachment,
			kitToken: token,
			context: descriptor,
			fence: check,
			dispatch: { begin() {} },
		});
		const plain = createPostgresSharingAdapter({
			...options,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		const runtime = projectSharing(bound);
		bridge.attachSharingRuntime(runtime, { kitToken: token, identity });
		const caller = runtime.forTenant({ tenantId: workspace, actor });
		const audit = getPostgresAdapterAuthority(bound).auditTable;
		beforeAll(async () => {
			await pool.query(
				"CREATE TABLE uuid_project (workspace_id uuid NOT NULL,id uuid NOT NULL,version text NOT NULL, PRIMARY KEY(workspace_id,id))",
			);
			for (const migration of createResourceSharingMigrations(descriptor))
				await pool.query(migration.sql);
		});

		for (const key of ["resourceId", "tenantId"] as const) {
			test(`invalid UUID ${key} rolls back bound initialization and deletion`, async () => {
				const id = crypto.randomUUID();
				const invalid = { tenantId: workspace, resourceId: id, [key]: "not-a-uuid" };
				const remove = { ...deleteInput(id), ...invalid };
				expect(
					await plain.withLifecycleTransaction((tx) =>
						plain.resourceDeletedInTransaction(tx, remove),
					),
				).toBe("not_found");
				const insert = (tx: ParameterizedSqlExecutor) =>
					tx.query("INSERT INTO uuid_project VALUES ($1,$2,'1')", [workspace, id]);
				expect(
					await bound.withLifecycleTransaction(async (tx) => {
						await insert(tx);
						return bound.initializeResourceInTransaction(tx, { ...init(id), ...invalid });
					}),
				).toBe("not_found");
				await missingEvidence(
					bound.withLifecycleTransaction(async (tx) => {
						await insert(tx);
						return bound.resourceDeletedInTransaction(tx, remove);
					}),
				);
				expect((await pool.query("SELECT 1 FROM uuid_project WHERE id=$1", [id])).rowCount).toBe(0);
			});
		}
		for (const key of ["resourceId", "fromTenantId", "toTenantId"] as const) {
			test(`invalid UUID ${key} rolls back a bound move`, async () => {
				const id = crypto.randomUUID();
				const move = {
					...moveInput(id),
					fromTenantId: workspace,
					toTenantId: workspace,
					[key]: "not-a-uuid",
				};
				expect(
					await plain.withLifecycleTransaction((tx) => plain.resourceMovedInTransaction(tx, move)),
				).toBe("not_found");
				await missingEvidence(
					bound.withLifecycleTransaction(async (tx) => {
						await tx.query("INSERT INTO uuid_project VALUES ($1,$2,'1')", [workspace, id]);
						return bound.resourceMovedInTransaction(tx, move);
					}),
				);
				expect((await pool.query("SELECT 1 FROM uuid_project WHERE id=$1", [id])).rowCount).toBe(0);
			});
		}
		for (const route of ["mixed spellings", "move replay", "same-owner replay"]) {
			test(`UUID tenant evidence for ${route}`, async () => {
				const id = crypto.randomUUID();
				await pool.query("INSERT INTO uuid_project VALUES ($1,$2,'1')", [workspace, id]);
				expect(await bound.initializeResource({ ...init(id), tenantId: workspace })).toBe(
					"applied",
				);
				const move = (fromTenantId: string, toTenantId: string) =>
					bound.withLifecycleTransaction((tx) =>
						bound.resourceMovedInTransaction(tx, {
							...moveInput(id),
							fromTenantId,
							toTenantId,
							async moveResource(sql) {
								await sql.query("UPDATE uuid_project SET version='2' WHERE id=$1", [id]);
								return "applied";
							},
						}),
					);
				expect(await move(alias, route === "mixed spellings" ? workspace : alias)).toBe("applied");
				const command = transfer({ type: "project", id }, actor, "same");
				const replay = () =>
					route === "same-owner replay" ? caller.execute(command) : move(workspace, workspace);
				if (route === "same-owner replay") {
					expect((await caller.execute(command)).code).toBe("ALREADY_APPLIED");
					expect(await replay()).toMatchObject({ code: "ALREADY_APPLIED" });
					expect(await required(caller.lookupExecution)(command)).toMatchObject({
						status: "committed",
					});
				} else expect(await replay()).toBe("already_applied");
				for (const column of ["from_tenant_id", "to_tenant_id"]) {
					await pool.query(
						`UPDATE ${audit} SET ${column}='not-a-uuid' WHERE resource_id=$1 AND action='resource.moved'`,
						[id],
					);
					await missingEvidence(replay());
					if (route === "same-owner replay")
						await missingEvidence(required(caller.lookupExecution)(command));
					await pool.query(
						`UPDATE ${audit} SET ${column}=$2 WHERE resource_id=$1 AND action='resource.moved'`,
						[id, workspace],
					);
				}
			});
		}
	});

	function lifecycleWrite(id: string, operation: "move" | "delete") {
		return adapter.withLifecycleTransaction((tx) =>
			operation === "move"
				? adapter.resourceMovedInTransaction(tx, moveInput(id))
				: adapter.resourceDeletedInTransaction(tx, deleteInput(id)),
		);
	}
	function directGrant(id: string) {
		return {
			...lifecycleInput(id),
			tenantId,
			requiredEligibleSubjects: [actor, subject],
			mutation: { kind: "grantRole", subject, role: "viewer" },
			audit: {
				...init(id),
				id,
				resourceType: project.type,
				action: "member.granted",
				subject,
				idempotencyKey: id,
			},
		} as const;
	}
	for (const [outcome, code] of [
		["missing", "NOT_FOUND_OR_DENIED"],
		["conflict", "CONFLICT"],
		["replay", "ALREADY_APPLIED"],
	] as const) {
		test(`hook entry writes roll back on ${outcome}`, async () => {
			const resource = await fresh(`hook-${outcome}`);
			const command = { ...grant, resource };
			if (outcome === "replay") expect((await tenant.execute(command)).code).toBe("APPLIED");
			const before = await snapshot(resource.id);
			let entered = 0;
			const hooks: MutationTransactionHooks = {
				deadline: budget,
				async enter(tx) {
					entered++;
					await tx.query("UPDATE project SET version=version || 'hook' WHERE id='a'");
					if (outcome === "missing")
						await tx.query("DELETE FROM project WHERE id=$1", [resource.id]);
					if (outcome === "conflict")
						await tx.query("UPDATE project SET version='changed' WHERE id=$1", [resource.id]);
				},
				async beforeCommit() {
					throw new Error("unexpected completion");
				},
			};
			bridge.authorizeBoundHooks(kitToken, hooks);
			const marker = await snapshot("a");
			expect((await required(mutationTransactionPort(tenant)).execute(command, hooks)).code).toBe(
				code,
			);
			expect(entered).toBeGreaterThan(0);
			expect(await snapshot("a")).toEqual(marker);
			expect(await snapshot(resource.id)).toEqual(before);
		});
	}
	for (const reason of [
		"policy_unfenced",
		"policy_generation_changed",
		"identity_ineligible",
	] as const) {
		test(`hook entry writes roll back on ${reason}`, async () => {
			const { id } = await fresh(reason);
			const plain = createPostgresSharingAdapter({
				...options,
				lockEligibleSubjects: async () => false,
				...(reason === "identity_ineligible"
					? {}
					: { fencePolicy: async () => "policy_generation_changed" as const }),
			});
			const before = await snapshot(id);
			const request = {
				...directGrant(id),
				...(reason === "policy_generation_changed"
					? { expectedPolicy: { generation: "1", tenantRolesRevision: "0" } }
					: {}),
			};
			const hooks: MutationTransactionHooks = {
				deadline: budget,
				async enter(tx) {
					await tx.query("UPDATE project SET version=version || 'hook' WHERE id='a'");
				},
				async beforeCommit() {
					throw new Error("unexpected completion");
				},
			};
			const marker = await snapshot("a");
			expect(await plain.applyMutation(bindMutationHooks(request, hooks))).toMatchObject({
				status: "invalid",
				reason,
			});
			expect(await snapshot("a")).toEqual(marker);
			expect(await snapshot(id)).toEqual(before);
		});
	}

	for (const rejected of [false, null, 0, "", "true", {}]) {
		test(`non-accepted fence return ${JSON.stringify(rejected)} rolls back every phase`, async () => {
			const resource = await fresh(`refusal-${JSON.stringify(rejected)}`);
			const { id } = resource;
			const command = { ...grant, resource };
			const before = await snapshot(id);
			try {
				for (const phase of ["read", "write", "completion", "lifecycle"] as const) {
					fenceResult = { phase, value: rejected };
					if (phase === "lifecycle") {
						await missingEvidence(lifecycleWrite(id, "move"));
						await missingEvidence(lifecycleWrite(id, "delete"));
						await missingEvidence(
							adapter.withLifecycleTransaction(async (tx) => {
								await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
								return adapter.initializeResourceInTransaction(tx, init(id));
							}),
						);
					} else if (phase === "read") {
						await missingEvidence(tenant.authorize({ resource, action: "read" }));
					} else {
						await missingEvidence(tenant.execute(command));
						await missingEvidence(tenant.execute(transfer(resource, actor)));
						const hooks: MutationTransactionHooks = {
							deadline: budget,
							async enter(tx) {
								await tx.query("UPDATE project SET version=version || 'hook' WHERE id='a'");
							},
							async beforeCommit() {},
						};
						const marker = await snapshot("a");
						bridge.authorizeBoundHooks(kitToken, hooks);
						await missingEvidence(
							required(mutationTransactionPort(tenant)).execute(command, hooks),
						);
						expect(await snapshot("a")).toEqual(marker);
					}
					expect(await snapshot(id)).toEqual(before);
				}
				fenceResult = { phase: "write", value: true };
				expect(await lifecycleWrite(id, "move")).toBe("applied");
				expect((await tenant.execute(command)).code).toBe("APPLIED");
				const committed = await snapshot(id);
				fenceResult = { phase: "replay", value: rejected };
				await missingEvidence(lifecycleWrite(id, "move"));
				await missingEvidence(tenant.execute(command));
				await missingEvidence(required(tenant.lookupExecution)(command));
				expect(await snapshot(id)).toEqual(committed);
			} finally {
				fenceResult = undefined;
			}
		});
	}

	for (const operation of ["grant", "transfer", "noop", "move", "delete"] as const) {
		test(`bound ${operation} refuses malformed incarnations before writing`, async () => {
			const resource = await fresh(`incarnation-${operation}`);
			const { id } = resource;
			await executor.query(`ALTER TABLE ${ownerTable} ALTER COLUMN incarnation_id DROP NOT NULL`);
			const client = await pool.connect();
			const query = client.query;
			const trace: string[] = [];
			client.query = new Proxy(query, {
				apply(target, receiver, args) {
					trace.push(String(args[0]));
					return Reflect.apply(target, receiver, args);
				},
			});
			client.release();
			try {
				for (const incarnation of [null, "", "x".repeat(129)]) {
					await executor.query(`UPDATE ${ownerTable} SET incarnation_id=$1 WHERE resource_id=$2`, [
						incarnation,
						id,
					]);
					const before = await snapshot(id);
					trace.length = 0;
					await missingEvidence(
						operation === "move" || operation === "delete"
							? lifecycleWrite(id, operation)
							: tenant.execute(
									operation === "grant"
										? { ...grant, resource }
										: transfer(resource, operation === "noop" ? actor : subject),
								),
					);
					expect(
						trace.filter((sql) =>
							[
								ownerTable,
								memberTable,
								idempotencyTable,
								auditTable,
								lifecycleTable,
								"project ",
							].some((table) =>
								["UPDATE ", "INSERT INTO ", "DELETE FROM "].some((prefix) =>
									sql.includes(prefix + table),
								),
							),
						),
					).toEqual([]);
					expect(await snapshot(id)).toEqual(before);
				}
			} finally {
				client.query = query;
				await executor.query(
					`UPDATE ${ownerTable} SET incarnation_id=DEFAULT WHERE incarnation_id IS NULL`,
				);
				await executor.query(`ALTER TABLE ${ownerTable} ALTER COLUMN incarnation_id SET NOT NULL`);
			}
		});
		test(`bound ${operation} rechecks incarnation after verification`, async () => {
			const resource = await fresh(`recheck-${operation}`);
			const { id } = resource;
			const before = await snapshot(id);
			fault = async (tx, phase) => {
				if (phase === "write" || phase === "lifecycle")
					await tx.query(`UPDATE ${ownerTable} SET incarnation_id='' WHERE resource_id=$1`, [id]);
			};
			try {
				await missingEvidence(
					operation === "move" || operation === "delete"
						? lifecycleWrite(id, operation)
						: tenant.execute(
								operation === "grant"
									? { ...grant, resource }
									: transfer(resource, operation === "noop" ? actor : subject),
							),
				);
			} finally {
				fault = undefined;
			}
			expect(await snapshot(id)).toEqual(before);
		});
	}
	for (const operation of ["move", "grant"]) {
		test(`unbound ${operation} backfills and stamps a legacy incarnation`, async () => {
			const { id } = await fresh(`legacy-${operation}`);
			const plain = createPostgresSharingAdapter({
				...options,
				lockEligibleSubjects: async () => true,
			});
			await executor.query(`ALTER TABLE ${ownerTable} ALTER COLUMN incarnation_id DROP NOT NULL`);
			try {
				await executor.query(`UPDATE ${ownerTable} SET incarnation_id=NULL WHERE resource_id=$1`, [
					id,
				]);
				if (operation === "move")
					expect(
						await plain.withLifecycleTransaction((tx) =>
							plain.resourceMovedInTransaction(tx, moveInput(id)),
						),
					).toBe("applied");
				else
					expect(await plain.applyMutation(directGrant(id))).toMatchObject({ status: "applied" });
				const row = (
					await executor.query(
						`SELECT o.incarnation_id FROM ${ownerTable} o JOIN ${auditTable} a USING(tenant_id,resource_id,incarnation_id) WHERE resource_id=$1 AND a.idempotency_key=$1`,
						[id],
					)
				).rows[0];
				expect(row?.incarnation_id).toMatch(/^[a-f0-9-]{36}$/);
			} finally {
				await executor.query(
					`UPDATE ${ownerTable} SET incarnation_id=DEFAULT WHERE incarnation_id IS NULL`,
				);
				await executor.query(`ALTER TABLE ${ownerTable} ALTER COLUMN incarnation_id SET NOT NULL`);
			}
		});
	}

	test("initialization requires matching original owner, valid actor and valid incarnation", async () => {
		for (const [column, value] of [
			["subject_type", "team"],
			["subject_id", "other"],
			["actor_id", ""],
			["actor_type", ""],
			["incarnation_id", "x".repeat(129)],
		] as const) {
			const { id } = await fresh(`init-${column}`);
			await executor.query(`UPDATE ${auditTable} SET ${column}=$1 WHERE resource_id=$2`, [
				value,
				id,
			]);
			if (column === "incarnation_id")
				await executor.query(`UPDATE ${ownerTable} SET incarnation_id=$1 WHERE resource_id=$2`, [
					value,
					id,
				]);
			await missingEvidence(adapter.initializeResource(init(id)));
		}
	});

	test("move replay uses the pre-move owner and rejects missing history", async () => {
		const resource = await fresh("pre-move");
		const { id } = resource;
		expect(await lifecycleWrite(id, "move")).toBe("applied");
		expect((await tenant.execute(transfer(resource))).code).toBe("APPLIED");
		await executor.query(
			`UPDATE ${auditTable} SET occurred_at='2000-01-01' WHERE resource_id=$1 AND action='ownership.transferred'`,
			[id],
		);
		expect(await lifecycleWrite(id, "move")).toBe("already_applied");
		expect(calls.at(-1)?.plan.participants).toContainEqual({
			role: "owner",
			subject: actor,
			positive: true,
		});
		await executor.query(
			`DELETE FROM ${auditTable} WHERE resource_id=$1 AND action='resource.initialized'`,
			[id],
		);
		await missingEvidence(lifecycleWrite(id, "move"));
	});

	for (const preceding of ["initial", "grant", "transfer", "move", "delete"] as const) {
		test(`same-owner replay after ${preceding} requires independent evidence`, async () => {
			const resource = await fresh(`proof-${preceding}`);
			const { id } = resource;
			if (preceding === "grant")
				expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
			if (preceding === "transfer")
				expect((await tenant.execute(transfer(resource))).code).toBe("APPLIED");
			if (preceding === "move" || preceding === "delete")
				expect(await lifecycleWrite(id, preceding)).toBe("applied");
			if (preceding === "delete") await fresh(id);
			const owner = preceding === "transfer" ? subject : actor;
			const caller = sharing.forTenant({ tenantId, actor: owner });
			const command = transfer(resource, owner, "same");
			for (let i = 0; i < 2; i++)
				expect((await caller.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(await required(caller.lookupExecution)(command)).toMatchObject({
				status: "committed",
			});
			const check = async () => {
				await missingEvidence(caller.execute(command));
				await missingEvidence(required(caller.lookupExecution)(command));
			};
			if (preceding === "initial") {
				for (const change of [
					"actor_id='other'",
					"actor_type='other'",
					"subject_id='other'",
					"subject_type='other'",
					"occurred_at=occurred_at+interval '1 microsecond'",
				]) {
					await executor.query(`UPDATE ${auditTable} SET ${change} WHERE resource_id=$1`, [id]);
					await check();
					await executor.query(
						`UPDATE ${auditTable} a SET actor_id=o.created_by_id,actor_type=o.created_by_type,subject_type=o.subject_type,subject_id=o.subject_id,occurred_at=o.created_at FROM ${ownerTable} o WHERE a.resource_id=$1 AND a.resource_id=o.resource_id`,
						[id],
					);
				}
			}
			if (preceding === "delete") {
				await executor.query(
					`UPDATE ${auditTable} SET delivery_xid=pg_current_xact_id() WHERE resource_id=$1 AND action='resource.deleted'`,
					[id],
				);
				await check();
			}
			if (preceding === "move") {
				await executor.query(
					`UPDATE ${auditTable} SET to_tenant_id='elsewhere' WHERE resource_id=$1 AND action='resource.moved'`,
					[id],
				);
				await check();
			}
			const actions = {
				initial: "resource.initialized",
				grant: "member.granted",
				transfer: "ownership.transferred",
				move: "resource.moved",
				delete: "resource.deleted",
			};
			await executor.query(`DELETE FROM ${auditTable} WHERE resource_id=$1 AND action=$2`, [
				id,
				actions[preceding],
			]);
			await check();
		});
	}
	test("a transfer cannot borrow later ownership as prior evidence", async () => {
		const resource = await fresh("prior");
		const command = transfer(resource);
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		await executor.query(
			`UPDATE ${auditTable} SET delivery_xid=pg_current_xact_id() WHERE resource_id=$1 AND action='resource.initialized'`,
			[resource.id],
		);
		await missingEvidence(tenant.execute(command));
		await missingEvidence(required(tenant.lookupExecution)(command));
	});

	test("a caught invalid incarnation makes the entire lifecycle transaction rollback-only", async () => {
		const { id } = await fresh("caught-invalid");
		await executor.query(`UPDATE ${ownerTable} SET incarnation_id='' WHERE resource_id=$1`, [id]);
		const before = await snapshot(id);
		let dispatched = false;
		onBegin = async () => {
			dispatched = true;
		};
		try {
			await missingEvidence(
				adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
					await adapter.resourceMovedInTransaction(tx, moveInput(id)).catch(() => undefined);
				}),
			);
		} finally {
			onBegin = undefined;
		}
		expect(dispatched).toBe(false);
		expect(await snapshot(id)).toEqual(before);
	});
	test("a move cannot replace the incarnation between its two lifecycle checks", async () => {
		const { id } = await fresh("changed-destination");
		const before = await snapshot(id);
		let checks = 0;
		fault = async (tx, phase) => {
			if (phase === "lifecycle" && ++checks === 2)
				await tx.query(
					`UPDATE ${ownerTable} SET incarnation_id='replacement' WHERE resource_id=$1`,
					[id],
				);
		};
		try {
			await missingEvidence(lifecycleWrite(id, "move"));
		} finally {
			fault = undefined;
		}
		expect(checks).toBe(2);
		expect(await snapshot(id)).toEqual(before);
	});
	test("a grant without its audit cannot prove its own revision on lookup", async () => {
		const resource = await fresh("no-grant");
		const command = { ...grant, resource };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		await executor.query(
			`DELETE FROM ${auditTable} WHERE resource_id=$1 AND action='member.granted'`,
			[resource.id],
		);
		await missingEvidence(required(tenant.lookupExecution)(command));
	});
	test("a second receipt without a native audit never proves a no-op revision", async () => {
		const resource = await fresh("no-receipt");
		expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
		const command = transfer(resource, actor, "same");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect((await tenant.execute({ ...command, idempotencyKey: "another" })).code).toBe(
			"ALREADY_APPLIED",
		);
		await executor.query(
			`DELETE FROM ${idempotencyTable} WHERE resource_id=$1 AND idempotency_key='grant'`,
			[resource.id],
		);
		await missingEvidence(tenant.execute(command));
		await missingEvidence(required(tenant.lookupExecution)(command));
	});
	for (const operation of ["move", "delete"] as const) {
		test(`${operation} replay and no-op provenance prefer initialization over an older transfer`, async () => {
			const resource = await fresh(`upgrade-${operation}`);
			const { id } = resource;
			await executor.query(
				`INSERT INTO ${auditTable}
(event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, incarnation_id, delivery_xid)
SELECT 'legacy', tenant_id, resource_id, actor_type, actor_id, 'ownership.transferred', 'user', 'other', occurred_at + interval '1 day', 'legacy', incarnation_id, NULL
FROM ${auditTable} WHERE resource_id=$1 AND action='resource.initialized'`,
				[id],
			);
			const command = transfer(resource, actor, "noop");
			expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(await required(tenant.lookupExecution)(command)).toMatchObject({
				status: "committed",
			});
			expect(await lifecycleWrite(id, operation)).toBe("applied");
			expect(await lifecycleWrite(id, operation)).toBe("already_applied");
			expect(calls.at(-1)?.plan.participants).toContainEqual({
				role: "owner",
				subject: actor,
				positive: true,
			});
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
			const project = await fresh(`journal-${kind}`);
			const owner = init(project.id).actor;
			const recipient = subject;
			const invited = sharing.forTenant({ tenantId, actor: recipient });
			const incarnationId = storedText(
				(
					await executor.query(`SELECT incarnation_id FROM ${ownerTable} WHERE resource_id=$1`, [
						project.id,
					])
				).rows[0]?.incarnation_id,
			);
			const issue = {
				kind: "issueInvitation",
				resource: project,
				idempotencyKey: "issue",
				recipient: { type: "subject", subject: recipient },
				role: "viewer",
				expiresAt: new Date(Date.now() + 3600000),
			} as const;
			const member = kind === "changeRole" || kind === "revokeMember" || kind === "leave";
			if (member)
				expect((await tenant.execute({ ...grant, resource: project })).code).toBe("APPLIED");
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
					command = transfer(project, kind === "sameOwner" ? owner : recipient, kind);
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
					`SELECT idempotency_fingerprint FROM ${idempotencyTable} WHERE idempotency_key = $1 AND resource_id = $2`,
					[idempotencyKey, project.id],
				)
			).rows[0];
			const audit = (
				await executor.query(
					`SELECT event_id FROM ${auditTable} WHERE idempotency_key = $1 AND resource_id = $2`,
					[idempotencyKey, project.id],
				)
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
			expect(calls.at(-1)?.tx).toBe(calls.find(({ phase }) => phase === "write")?.tx);
			expect(Object.isFrozen(calls.at(-1)?.plan)).toBe(true);
			expect(Object.isFrozen(calls.at(-1)?.plan.resource)).toBe(true);
			expect(Object.isFrozen(calls.at(-1)?.plan.participants)).toBe(true);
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

	test("mutation replay refuses invalid event IDs before verification and exposes valid IDs to the fence", async () => {
		const resource = await fresh("event-identity");
		const command = { ...grant, resource };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		const original = storedText(calls.at(-1)?.plan.eventId);
		for (const eventId of ["", "x".repeat(129), "replacement"]) {
			await executor.query(
				`UPDATE ${auditTable} SET event_id=$2 WHERE resource_id=$1 AND action='member.granted'`,
				[resource.id, eventId],
			);
			calls.length = 0;
			fault = async (_, phase) => {
				if (phase === "replay" && calls.at(-1)?.plan.eventId !== original)
					throw new MembershipBridgeError("EVIDENCE_MISSING");
			};
			try {
				await missingEvidence(tenant.execute(command));
				await missingEvidence(required(tenant.lookupExecution)(command));
				expect(calls.some(({ phase }) => phase === "replay")).toBe(eventId === "replacement");
			} finally {
				fault = undefined;
			}
		}
	});

	for (const standalone of [true, false]) {
		test(`${standalone ? "standalone" : "transactional"} initialization captures refs, time and getters synchronously`, async () => {
			const id = standalone ? "snapshot-standalone" : "snapshot-transaction";
			await executor.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
				tenantId,
				id,
			]);
			const candidate = { ...actor };
			const occurredAt = new Date("2025-03-04T10:11:12Z");
			let reads = 0;
			const input = {
				...init(id),
				actor: { ...actor },
				occurredAt,
				get owner() {
					return ++reads === 1 ? candidate : subject;
				},
			};
			const run = (tx?: SerializablePostgresTransaction) => {
				const result = tx
					? adapter.initializeResourceInTransaction(tx, input)
					: adapter.initializeResource(input);
				expect(reads).toBe(1);
				input.actor.id = "changed";
				candidate.id = "changed";
				input.resourceId = "changed";
				input.tenantId = "changed";
				occurredAt.setTime(0);
				return result;
			};
			expect(await (standalone ? run() : adapter.withLifecycleTransaction(run))).toBe("applied");
			expect(reads).toBe(1);
			expect(calls.at(-1)?.plan).toMatchObject({
				operation: "initialize",
				tenantId,
				resource: { type: "project", id },
				participants: [party("actor", actor), party("owner", actor)],
			});
			const audit = (
				await executor.query(
					`SELECT actor_id, subject_id, occurred_at FROM ${auditTable} WHERE resource_id=$1`,
					[id],
				)
			).rows[0];
			expect(audit).toEqual({
				actor_id: actor.id,
				subject_id: actor.id,
				occurred_at: new Date("2025-03-04T10:11:12Z"),
			});
		});
	}

	for (const operation of ["move", "delete"] as const) {
		test(`${operation} snapshots its journal and verifies completion and replay on their own transactions`, async () => {
			const resource = await fresh(`snapshot-${operation}`);
			const { id } = resource;
			const requiredSubject = { ...subject };
			const occurredAt = new Date("2025-03-04T10:11:12Z");
			let reads = 0;
			const input = {
				...deleteInput(id),
				...moveInput(id),
				actor: { ...actor },
				occurredAt,
				requiredEligibleSubjects: [requiredSubject],
				get idempotencyKey() {
					return ++reads === 1 ? id : "changed";
				},
			};
			calls.length = 0;
			expect(
				await adapter.withLifecycleTransaction((tx) => {
					const result =
						operation === "delete"
							? adapter.resourceDeletedInTransaction(tx, input)
							: adapter.resourceMovedInTransaction(tx, input);
					expect(reads).toBe(1);
					input.actor.id = "changed";
					requiredSubject.id = "changed";
					input.resourceId = "changed";
					input.tenantId = "changed";
					input.fromTenantId = "changed";
					input.toTenantId = "changed";
					input.resultingResourceVersion = "changed";
					input.expectedResourceVersion = "changed";
					input.idempotencyFingerprint = "changed";
					input.expectedSharingRevision = "7";
					input.requiredEligibleSubjects.length = 0;
					input.occurredAt.setTime(0);
					input.moveResource = async () => {
						throw new Error("changed callback");
					};
					input.deleteResource = input.moveResource;
					return result;
				}),
			).toBe("applied");
			expect(reads).toBe(1);
			const journal = {
				operation,
				tenantId,
				resource,
				idempotencyKey: id,
				idempotencyFingerprint: "digest",
				expectedResourceVersion: "1",
				expectedSharingRevision: "0",
			};
			expect(dispatches.at(-1)).toMatchObject({
				...journal,
				actor,
				lifecycle: { owner: actor, required: [subject] },
			});
			expect(Object.isFrozen(dispatches.at(-1))).toBe(true);
			const first = required(calls[0]);
			expect(first.phase).toBe("lifecycle");
			const plan = {
				...journal,
				lifecycleOperation: operation,
				participants: [party("actor", actor), party("owner", actor), party("subject", subject)],
			};
			expect(first.plan).toStrictEqual(plan);
			const audit = (
				await executor.query(
					`SELECT event_id, occurred_at, incarnation_id FROM ${auditTable} WHERE resource_id=$1 AND idempotency_key=$1`,
					[id],
				)
			).rows[0];
			expect(audit?.occurred_at).toEqual(new Date("2025-03-04T10:11:12Z"));
			const outcome = {
				...plan,
				eventId: storedText(audit?.event_id),
				incarnationId: storedText(audit?.incarnation_id),
				resultingSharingRevision: operation === "move" ? "1" : "0",
			};
			const completion = required(calls.at(-1));
			expect(completion.phase).toBe("completion");
			expect(completion.tx).toBe(first.tx);
			expect(completion.plan).toStrictEqual(outcome);
			expect(Object.isFrozen(completion.plan)).toBe(true);
			const replay = () =>
				adapter.withLifecycleTransaction((tx) =>
					operation === "delete"
						? adapter.resourceDeletedInTransaction(tx, {
								...deleteInput(id),
								requiredEligibleSubjects: [subject],
							})
						: adapter.resourceMovedInTransaction(tx, {
								...moveInput(id),
								requiredEligibleSubjects: [subject],
							}),
				);
			expect(await replay()).toBe("already_applied");
			expect(calls.at(-1)?.phase).toBe("replay");
			expect(calls.at(-1)?.tx).not.toBe(completion.tx);
			expect(calls.at(-1)?.plan).toStrictEqual(outcome);
			await executor.query(
				`UPDATE ${auditTable} SET event_id='other' WHERE resource_id=$1 AND idempotency_key=$1`,
				[id],
			);
			await missingEvidence(replay());
		});

		test(`${operation} completion refusal rolls back the callback, receipt, audit and floor`, async () => {
			const { id } = await fresh(`refuse-completion-${operation}`);
			const before = await snapshot(id);
			fenceResult = { phase: "completion", value: false };
			try {
				await missingEvidence(lifecycleWrite(id, operation));
			} finally {
				fenceResult = undefined;
			}
			expect(calls.at(-1)?.phase).toBe("completion");
			expect(await snapshot(id)).toEqual(before);
		});
	}

	for (const origin of ["initial", "grant", "move", "delete", "transfer"] as const) {
		test(`same-owner replay after ${origin} recovers the historical owner across a later transfer`, async () => {
			const resource = await fresh(`historical-${origin}`);
			const { id } = resource;
			if (origin === "grant")
				expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
			if (origin === "move" || origin === "delete")
				expect(await lifecycleWrite(id, origin)).toBe("applied");
			if (origin === "delete") await fresh(id);
			if (origin === "transfer")
				expect((await tenant.execute(transfer(resource))).code).toBe("APPLIED");
			const owner = origin === "transfer" ? subject : actor;
			const caller = sharing.forTenant({ tenantId, actor: owner });
			const command = transfer(resource, owner, "same");
			expect((await caller.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(
				(await caller.execute(transfer(resource, { type: "user", id: "next" }, "later"))).code,
			).toBe("APPLIED");
			expect((await caller.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(await required(caller.lookupExecution)(command)).toMatchObject({
				status: "committed",
			});
			expect(calls.at(-1)?.plan).toMatchObject({
				sameOwnerNoop: true,
				participants: [
					party("actor", owner),
					party("formerOwner", owner),
					party("destination", owner),
				],
			});
		});
	}

	async function duplicateAudit(id: string, action: string, incarnation?: string) {
		await executor.query(
			`INSERT INTO ${auditTable}
(event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, incarnation_id,from_tenant_id,to_tenant_id,delivery_xid)
SELECT 'duplicate',tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,COALESCE($3,incarnation_id),from_tenant_id,to_tenant_id,delivery_xid
FROM ${auditTable} WHERE resource_id=$1 AND action=$2 ORDER BY delivery_xid DESC LIMIT 1`,
			[id, action, incarnation ?? null],
		);
	}

	for (const scenario of [
		"duplicate",
		"after initialization",
		"live incarnation",
		"malformed incarnation",
	] as const) {
		test(`same-owner retry and lookup reject ambiguous deletion evidence (${scenario})`, async () => {
			const resource = await fresh(`duplicate-${scenario}`);
			const { id } = resource;
			expect(await lifecycleWrite(id, "delete")).toBe("applied");
			await fresh(id);
			const command = transfer(resource, actor, "noop");
			expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
			expect(await required(tenant.lookupExecution)(command)).toMatchObject({
				status: "committed",
			});
			if (scenario === "malformed incarnation") {
				await executor.query(
					`UPDATE ${auditTable} SET incarnation_id='' WHERE resource_id=$1 AND action='resource.deleted'`,
					[id],
				);
			} else {
				await duplicateAudit(
					id,
					"resource.deleted",
					scenario === "live incarnation"
						? storedText(calls.at(-1)?.plan.incarnationId)
						: undefined,
				);
				if (scenario === "after initialization")
					await executor.query(
						`UPDATE ${auditTable} SET delivery_xid=pg_current_xact_id() WHERE resource_id=$1 AND event_id='duplicate'`,
						[id],
					);
			}
			await missingEvidence(tenant.execute(command));
			await missingEvidence(required(tenant.lookupExecution)(command));
		});
	}

	test("reused grant keys select only the live incarnation and reject duplicate live audits", async () => {
		const resource = await fresh("reused-grant");
		const { id } = resource;
		const command = { ...grant, resource };
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		expect(
			await adapter.withLifecycleTransaction((tx) =>
				adapter.resourceDeletedInTransaction(tx, {
					...deleteInput(id),
					expectedSharingRevision: "1",
				}),
			),
		).toBe("applied");
		await fresh(id);
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
		await duplicateAudit(id, "member.granted");
		await missingEvidence(tenant.execute(command));
		await missingEvidence(required(tenant.lookupExecution)(command));
	});

	for (const origin of ["initial", "grant", "move", "competing"] as const) {
		test(`same-owner replay rejects multiple revision origins (${origin})`, async () => {
			const resource = await fresh(`origins-${origin}`);
			const { id } = resource;
			if (origin === "grant" || origin === "competing")
				expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
			if (origin === "move" || origin === "competing")
				expect(
					await adapter.withLifecycleTransaction((tx) =>
						adapter.resourceMovedInTransaction(tx, {
							...moveInput(id),
							expectedSharingRevision: origin === "move" ? "0" : "1",
						}),
					),
				).toBe("applied");
			const command = transfer(resource, actor, "noop");
			expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
			if (origin === "competing")
				await executor.query(
					`UPDATE ${idempotencyTable} SET resulting_sharing_revision=2 WHERE resource_id=$1 AND idempotency_key='grant'`,
					[id],
				);
			else
				await duplicateAudit(
					id,
					{ initial: "resource.initialized", grant: "member.granted", move: "resource.moved" }[
						origin
					],
				);
			await missingEvidence(tenant.execute(command));
			await missingEvidence(required(tenant.lookupExecution)(command));
		});
	}

	for (const floor of ["7", "9223372036854775807", "exhausted"]) {
		test(`move rolls back callback writes with revision floor ${floor}`, async () => {
			const { id } = await fresh(`floor-${floor}`);
			const expected = floor === "exhausted" ? "9223372036854775807" : "0";
			await executor.query(
				`UPDATE ${revisionFloorTable} SET sharing_revision=$2 WHERE resource_id=$1`,
				[id, floor === "exhausted" ? expected : floor],
			);
			await executor.query("UPDATE project SET rolebook_sharing_revision=$2 WHERE id=$1", [
				id,
				expected,
			]);
			const before = await snapshot(id);
			let ran = false;
			const input = moveInput(id);
			const result = adapter.withLifecycleTransaction((tx) =>
				adapter.resourceMovedInTransaction(tx, {
					...input,
					expectedSharingRevision: expected,
					async moveResource(sql) {
						ran = true;
						return input.moveResource(sql);
					},
				}),
			);
			if (floor === "exhausted")
				await expect(result).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
			else await missingEvidence(result);
			expect(ran).toBe(true);
			expect(await snapshot(id)).toEqual(before);
		});
	}
	test("move replay needs a live revision beyond its precondition", async () => {
		const { id } = await fresh("move-backwards");
		expect(await lifecycleWrite(id, "move")).toBe("applied");
		await executor.query("UPDATE project SET rolebook_sharing_revision=0 WHERE id=$1", [id]);
		await missingEvidence(lifecycleWrite(id, "move"));
	});
	test("same-tenant move rejects a callback that replaces the incarnation", async () => {
		const { id } = await fresh("move-replaced");
		const before = await snapshot(id);
		const input = moveInput(id);
		await missingEvidence(
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceMovedInTransaction(tx, {
					...input,
					async moveResource(sql) {
						await sql.query(
							`UPDATE ${ownerTable} SET incarnation_id='replacement' WHERE resource_id=$1`,
							[id],
						);
						return input.moveResource(sql);
					},
				}),
			),
		);
		expect(await snapshot(id)).toEqual(before);
	});

	for (const route of ["lookup", "execute"]) {
		for (const [status, lookup, code] of [
			["hit", "committed", "ALREADY_APPLIED"],
			["conflict", "different_command", "CONFLICT"],
			["miss", "not_found", "SHARING_REVISION_CHANGED"],
		] as const) {
			test(`${route} receipt probe rolls back verification writes on ${status}`, async () => {
				const resource = await fresh(`probe-${route}-${status}`);
				const marker = await fresh(`marker-${route}-${status}`);
				if (status !== "miss")
					expect((await tenant.execute({ ...grant, resource })).code).toBe("APPLIED");
				const command = {
					...grant,
					resource,
					subject: status === "conflict" ? { ...subject, id: "different" } : subject,
				};
				let writes = 0;
				// Execute first reads the authorization snapshot. Lookup probes the receipt directly.
				let authorizationRead = route === "execute";
				fault = async (tx, phase) => {
					if (authorizationRead) {
						authorizationRead = false;
						expect(phase).toBe("read");
						return;
					}
					if (writes) return;
					expect(phase).toBe(status === "hit" ? "replay" : "read");
					await tx.query("UPDATE project SET version='changed' WHERE id=$1", [marker.id]);
					writes++;
				};
				try {
					if (route === "lookup")
						expect(await required(tenant.lookupExecution)(command)).toMatchObject({
							status: lookup,
						});
					else
						expect((await tenant.execute({ ...command, expectedSharingRevision: "9" })).code).toBe(
							code,
						);
					expect(writes).toBe(1);
				} finally {
					fault = undefined;
				}
				expect(
					(await executor.query("SELECT version FROM project WHERE id=$1", [marker.id])).rows[0]
						?.version,
				).toBe("1");
			});
		}
	}
	for (const outcome of ["already_initialized", "owner_mismatch", "not_found"] as const) {
		test(`standalone initialization rolls back ${outcome} fence writes under one invocation`, async () => {
			const { id } = await fresh(`standalone-${outcome}`);
			const input = { ...init(id), owner: outcome === "owner_mismatch" ? subject : actor };
			if (outcome === "not_found") input.resourceId = "does-not-exist";
			const before = await snapshot(id);
			let attempts = 0;
			const starts = dispatches.length;
			fault = async (tx) => {
				await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
				if (++attempts === 1) {
					input.resourceId = "changed";
					throw Object.assign(new Error("retry"), { code: "40001" });
				}
			};
			try {
				expect(await adapter.initializeResource(input)).toBe(outcome);
				expect(dispatches.length - starts).toBe(1);
				expect(attempts).toBe(2);
			} finally {
				fault = undefined;
			}
			expect(await snapshot(id)).toEqual(before);
		});
	}

	for (const operation of ["initialize", "move", "delete"] as const) {
		const throwingCall = (tx: SerializablePostgresTransaction, read: () => never) => {
			const input = {
				...init("unused"),
				...moveInput("unused"),
				...deleteInput("unused"),
				get resourceId() {
					return read();
				},
			};
			if (operation === "initialize") return adapter.initializeResourceInTransaction(tx, input);
			if (operation === "move") return adapter.resourceMovedInTransaction(tx, input);
			return adapter.resourceDeletedInTransaction(tx, input);
		};
		for (const first of ["applied", "already_initialized", "none", "nested", "stale"] as const) {
			test(`${operation} admission precedes getters and caught errors stay sticky (${first})`, async () => {
				const id = `getters-${operation}-${first}`;
				if (first === "already_initialized") await fresh(id);
				const before = await snapshot(id);
				const failure = Object.assign(new Error("capture failed"), { code: "40001" });
				let reads = 0;
				let inner: unknown;
				const run = async (tx: SerializablePostgresTransaction) => {
					if (first !== "already_initialized")
						await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
							tenantId,
							id,
						]);
					else await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
					if (first === "applied" || first === "already_initialized")
						expect(await adapter.initializeResourceInTransaction(tx, init(id))).toBe(first);
					const pending =
						first === "nested" ? adapter.initializeResourceInTransaction(tx, init(id)) : undefined;
					inner = await throwingCall(tx, () => {
						reads++;
						throw failure;
					}).catch((error: unknown) => error);
					await pending?.catch(() => undefined);
					return "ignored";
				};
				const result =
					first === "stale"
						? withSerializableRetry(executor, run)
						: adapter.withLifecycleTransaction(run);
				const error = await result.catch((reason: unknown) => reason);
				expect(error).toBe(inner);
				if (first === "applied" || first === "none") {
					expect(error).toBe(failure);
					expect(reads).toBe(1);
				} else {
					expect(reads).toBe(0);
					expect(error).toBeInstanceOf(MembershipBridgeError);
					expect(error).toMatchObject({
						code: first === "stale" ? "STALE_FRAME" : "UNSUPPORTED_ROUTE",
					});
					if (first !== "stale")
						expect((error as Error).message).toContain(
							first === "nested" ? "nestedLifecycle" : "mixedLifecycle",
						);
				}
				expect(await snapshot(id)).toEqual(before);
			});
		}
	}

	for (const [first, second] of [
		["initialize", "owner_mismatch"],
		["initialize", "already_initialized"],
		["initialize", "not_found"],
		["initialize", "move replay"],
		["initialize", "delete replay"],
		["initialize", "move conflict"],
		["initialize", "delete conflict"],
		["move", "not_found"],
		["delete", "not_found"],
	] as const) {
		for (const caught of [true, false]) {
			test(`mixed lifecycle rolls back ${first} then ${second} (caught ${caught})`, async () => {
				const { id } = await fresh(`mixed-${first}-${second}-${caught}`);
				const other = `${id}-other`;
				if (second === "move replay" || second === "delete replay")
					expect(await lifecycleWrite(id, second === "move replay" ? "move" : "delete")).toBe(
						"applied",
					);
				const before = await snapshot(id);
				const empty = await snapshot(other);
				let inner: unknown;
				const result = adapter.withLifecycleTransaction(async (tx) => {
					await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
						tenantId,
						other,
					]);
					const applied =
						first === "initialize"
							? await adapter.initializeResourceInTransaction(tx, init(other))
							: first === "move"
								? await adapter.resourceMovedInTransaction(tx, moveInput(id))
								: await adapter.resourceDeletedInTransaction(tx, deleteInput(id));
					expect(applied).toBe("applied");
					const expectedSharingRevision = second.endsWith("conflict") ? "9" : "0";
					const next = second.startsWith("move")
						? adapter.resourceMovedInTransaction(tx, { ...moveInput(id), expectedSharingRevision })
						: second.startsWith("delete")
							? adapter.resourceDeletedInTransaction(tx, {
									...deleteInput(id),
									expectedSharingRevision,
								})
							: adapter.initializeResourceInTransaction(tx, {
									...init(second === "not_found" ? "absent" : id),
									owner: second === "owner_mismatch" ? subject : actor,
								});
					if (!caught) return next;
					return next.catch((reason: unknown) => {
						inner = reason;
					});
				});
				const error = await result.catch((reason: unknown) => reason);
				expect(error).toBeInstanceOf(MembershipBridgeError);
				expect(error).toMatchObject({
					code: "UNSUPPORTED_ROUTE",
					message: "membership bridge: mixedLifecycle",
				});
				if (caught) expect(inner).toBe(error);
				expect(await snapshot(id)).toEqual(before);
				expect(await snapshot(other)).toEqual(empty);
			});
		}
	}
	test("two applied initializations commit together", async () => {
		const ids = ["applied-first", "applied-second"];
		await adapter.withLifecycleTransaction(async (tx) => {
			for (const id of ids) {
				await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
					tenantId,
					id,
				]);
				expect(await adapter.initializeResourceInTransaction(tx, init(id))).toBe("applied");
			}
		});
		expect(
			(await executor.query(`SELECT 1 FROM ${ownerTable} WHERE resource_id=ANY($1::text[])`, [ids]))
				.rowCount,
		).toBe(2);
	});

	for (const route of [
		"move",
		"delete",
		"lookup",
		"grant",
		"hooked",
		"initialize",
		"wrapped",
		"conflict",
	]) {
		test(`queued statement failure overrides a recoverable ${route} result`, async () => {
			const resource = await fresh(`queued-${route}`);
			const { id } = resource;
			const command = { ...grant, resource };
			if (route === "move" || route === "delete")
				expect(await lifecycleWrite(id, route)).toBe("applied");
			if (["lookup", "grant", "hooked"].includes(route))
				expect((await tenant.execute(command)).code).toBe("APPLIED");
			const before = await snapshot(id);
			let statement: Promise<unknown> | undefined;
			const queue = (tx: ParameterizedSqlExecutor) => {
				statement = tx.query("SELECT * FROM absent_table").catch((error: unknown) => error);
			};
			fault = async (tx, phase) => {
				if (
					phase === "replay" ||
					(route === "initialize" && phase === "lifecycle") ||
					(route === "conflict" && phase === "read")
				)
					queue(tx);
			};
			const run = async () => {
				if (route === "lookup") return required(tenant.lookupExecution)(command);
				if (route === "grant") return tenant.execute(command);
				if (route === "hooked") {
					const hooks: MutationTransactionHooks = {
						deadline: budget,
						async enter(tx) {
							await tx.query("UPDATE project SET version='changed' WHERE id=$1", [id]);
						},
						async beforeCommit() {
							throw new Error("unexpected completion");
						},
					};
					bridge.authorizeBoundHooks(kitToken, hooks);
					return required(mutationTransactionPort(tenant)).execute(command, hooks);
				}
				if (route === "initialize")
					return adapter.initializeResource({ ...init(id), owner: subject });
				if (route === "wrapped")
					return adapter.withLifecycleTransaction(async (tx) => {
						const value = await adapter.initializeResourceInTransaction(tx, init(id));
						queue(tx);
						return value;
					});
				if (route === "conflict")
					return adapter.withLifecycleTransaction((tx) =>
						adapter.resourceMovedInTransaction(tx, {
							...moveInput(id),
							expectedSharingRevision: "9",
						}),
					);
				return lifecycleWrite(id, route === "move" ? "move" : "delete");
			};
			try {
				const error = await run().catch((reason: unknown) => reason);
				expect(error).toBe(await required(statement));
				expect(error).toMatchObject({ code: "42P01" });
			} finally {
				fault = undefined;
			}
			expect(await snapshot(id)).toEqual(before);
		});
	}

	const instant = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset);
	for (const operation of ["delete", "move"] as const) {
		for (const order of ["chronological", "same timestamp", "backdated"] as const) {
			test(`same-transaction initialization then ${operation} replays in ${order} order`, async () => {
				const id = `same-tx-${operation}-${order.replace(" ", "-")}`;
				const occurredAt = instant(
					order === "chronological" ? 2000 : order === "backdated" ? 0 : 1000,
				);
				const write = (tx: SerializablePostgresTransaction) =>
					operation === "move"
						? adapter.resourceMovedInTransaction(tx, { ...moveInput(id), occurredAt })
						: adapter.resourceDeletedInTransaction(tx, { ...deleteInput(id), occurredAt });
				expect(
					await adapter.withLifecycleTransaction(async (tx) => {
						await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
							tenantId,
							id,
						]);
						expect(
							await adapter.initializeResourceInTransaction(tx, {
								...init(id),
								occurredAt: instant(1000),
							}),
						).toBe("applied");
						return write(tx);
					}),
				).toBe("applied");
				const positions = await executor.query(
					`SELECT count(DISTINCT delivery_xid)::int AS n FROM ${auditTable} WHERE resource_id=$1`,
					[id],
				);
				expect(positions.rows[0]?.n).toBe(1);
				expect(await adapter.withLifecycleTransaction(write)).toBe("already_applied");
				expect(calls.at(-1)?.phase).toBe("replay");
				expect(calls.at(-1)?.plan.participants).toContainEqual(party("owner", actor));
			});
		}
	}

	test("same-transaction deletion and backdated re-initialization prove same-owner receipts", async () => {
		const resource = await fresh("same-tx-reinitialized");
		const { id } = resource;
		expect(
			await adapter.withLifecycleTransaction(async (tx) => {
				expect(
					await adapter.resourceDeletedInTransaction(tx, {
						...deleteInput(id),
						occurredAt: instant(5000),
					}),
				).toBe("applied");
				await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
					tenantId,
					id,
				]);
				return adapter.initializeResourceInTransaction(tx, { ...init(id), occurredAt: instant(0) });
			}),
		).toBe("applied");
		const command = transfer(resource, actor, "same-tx-noop");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(
			(await tenant.execute(transfer(resource, { type: "user", id: "next" }, "same-tx-later")))
				.code,
		).toBe("APPLIED");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
		expect(calls.at(-1)?.plan).toMatchObject({
			sameOwnerNoop: true,
			participants: [
				party("actor", actor),
				party("formerOwner", actor),
				party("destination", actor),
			],
		});
	});

	test("a deletion positioned after re-initialization cannot seed its revision", async () => {
		const resource = await fresh("later-deletion");
		const { id } = resource;
		expect(await lifecycleWrite(id, "delete")).toBe("applied");
		await fresh(id);
		const command = transfer(resource, actor, "later-deletion-noop");
		expect((await tenant.execute(command)).code).toBe("ALREADY_APPLIED");
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
		await executor.query(
			`UPDATE ${auditTable} SET delivery_xid=pg_current_xact_id() WHERE resource_id=$1 AND action='resource.deleted'`,
			[id],
		);
		await missingEvidence(tenant.execute(command));
		await missingEvidence(required(tenant.lookupExecution)(command));
		// A legacy deletion without a position precedes every positioned initialization.
		await executor.query(
			`UPDATE ${auditTable} SET delivery_xid=NULL WHERE resource_id=$1 AND action='resource.deleted'`,
			[id],
		);
		expect(await required(tenant.lookupExecution)(command)).toMatchObject({ status: "committed" });
	});

	for (const kind of ["callback", "getter", "fence"] as const) {
		test(`an opaque ${kind} failure escapes a bound lifecycle transaction unchanged`, async () => {
			const id = `opaque-${kind}`;
			const { value } = opaqueThrown();
			const before = await snapshot(id);
			if (kind === "fence")
				fault = async (_tx, phase) => {
					if (phase === "lifecycle") throw value;
				};
			try {
				const error = await adapter
					.withLifecycleTransaction(async (tx) => {
						await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
							tenantId,
							id,
						]);
						if (kind === "callback") throw value;
						return adapter.initializeResourceInTransaction(tx, {
							...init(id),
							...(kind === "getter"
								? {
										get owner(): ResourceRef {
											throw value;
										},
									}
								: {}),
						});
					})
					.catch((reason: unknown) => reason);
				expect(error).toBe(value);
			} finally {
				fault = undefined;
			}
			expect(await snapshot(id)).toEqual(before);
		});
	}

	for (const kind of ["opaque", "code", "cause"] as const) {
		test(`standalone initialization and mutation keep a failure with ${kind} inspection`, async () => {
			const id = `inspect-${kind}`;
			await executor.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
				tenantId,
				id,
			]);
			const failure = kind === "opaque" ? opaqueThrown().value : throwingFields(kind).error;
			const before = await snapshot(id);
			fault = async (_tx, phase) => {
				if (phase === "lifecycle") throw failure;
			};
			try {
				expect(await adapter.initializeResource(init(id)).catch((reason: unknown) => reason)).toBe(
					failure,
				);
			} finally {
				fault = undefined;
			}
			expect(await snapshot(id)).toEqual(before);
			expect(await adapter.initializeResource(init(id))).toBe("applied");
			const granted = await snapshot(id);
			// Sharing's own command runner classifies what escapes the adapter; an opaque value is
			// checked at the adapter's direct boundary below.
			if (kind !== "opaque") {
				fault = async (_tx, phase) => {
					if (phase === "completion") throw failure;
				};
				try {
					const command = { ...grant, resource: { type: "project", id } as const };
					expect(await tenant.execute(command).catch((reason: unknown) => reason)).toBe(failure);
				} finally {
					fault = undefined;
				}
			}
			const plain = createPostgresSharingAdapter({
				...options,
				lockEligibleSubjects: async () => true,
				async beforeMutationSnapshot() {
					throw failure;
				},
			});
			expect(await plain.applyMutation(directGrant(id)).catch((reason: unknown) => reason)).toBe(
				failure,
			);
			expect(await snapshot(id)).toEqual(granted);
		});
	}

	const unbound = () =>
		createPostgresSharingAdapter({ ...options, lockEligibleSubjects: async () => true });
	for (const outcome of ["not_found", "already_initialized", "owner_mismatch"] as const) {
		for (const order of ["after", "before"] as const) {
			test(`an unbound ${outcome} ${order} a bound initialization leaves the bound attempt intact`, async () => {
				const plain = unbound();
				const existing = await fresh(`scoped-${outcome}-${order}`);
				const id = `${existing.id}-new`;
				const unboundCall = (tx: SerializablePostgresTransaction) =>
					plain.initializeResourceInTransaction(tx, {
						...init(outcome === "not_found" ? `${id}-absent` : existing.id),
						owner: outcome === "owner_mismatch" ? subject : actor,
					});
				const result = await adapter.withLifecycleTransaction(async (tx) => {
					if (order === "before") expect(await unboundCall(tx)).toBe(outcome);
					await tx.query("INSERT INTO project(workspace_id,id,version) VALUES ($1,$2,'1')", [
						tenantId,
						id,
					]);
					expect(await adapter.initializeResourceInTransaction(tx, init(id))).toBe("applied");
					if (order === "after") expect(await unboundCall(tx)).toBe(outcome);
					return "committed";
				});
				expect(result).toBe("committed");
				expect(
					(await executor.query(`SELECT 1 FROM ${ownerTable} WHERE resource_id=$1`, [id])).rowCount,
				).toBe(1);
			});
		}
	}
});
