import { afterAll, describe, expect, test } from "bun:test";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import { sharingAdapterContractSubjects } from "@rolebook/sharing-testkit";
import {
	MutationDeadlineExceededError,
	type MutationTransactionHooks,
	type MutationTransactionPort,
	mutationTransactionAdapter,
	mutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	withHookedSerializableRetry,
	postgresMutationSql,
	registerPostgresMutationTransactions,
} from "../src/mutation-transaction.js";
import {
	createPgExecutor,
	type CreatePgExecutorOptions,
	DISARM_TRANSACTION_TIMEOUT_SQL,
	LOCAL_INNER_BOUNDS_SQL,
	MIN_BOUNDED_BUDGET_MS,
	openPgBoundedMutationTransaction,
	openPgReadCommittedTransaction,
	type PgPoolConnection,
	provenServerVersion,
	SERVER_VERSION_SQL,
	settingMilliseconds,
} from "../src/pg-executor.js";
import { asSerializablePostgresTransaction, type ParameterizedSqlExecutor } from "../src/sql.js";
import type { PostgresAdapterContext } from "../src/statements.js";
import { closePolicyDatabases, policyVersionsPostgresFactory } from "./policy-postgres-harness.js";

const { owner: contractOwner, viewer: contractViewer } = sharingAdapterContractSubjects;

interface Session {
	version: number | string;
	transaction_timeout: string | null;
	statement_timeout: string;
	lock_timeout: string;
}

const PG18: Session = {
	version: 180001,
	transaction_timeout: "0",
	statement_timeout: "0",
	lock_timeout: "0",
};

/** Reading the session's own waits: utility statements only, so no snapshot is taken. */
const READ_INNER_BOUNDS = [SERVER_VERSION_SQL, "SHOW statement_timeout", "SHOW lock_timeout"];
const READ_BOUNDS = [
	SERVER_VERSION_SQL,
	"SHOW transaction_timeout",
	"SHOW statement_timeout",
	"SHOW lock_timeout",
];
const setLocal = (name: string, ms: number) => `SET LOCAL ${name}_timeout = '${ms}ms'`;
const armed = (transactionMs: number, statementMs: number, lockMs: number) => [
	setLocal("transaction", transactionMs),
	setLocal("statement", statementMs),
	setLocal("lock", lockMs),
];

function fixture(
	session: Session = PG18,
	hook?: (sql: string, values: readonly unknown[]) => Promise<void> | void,
	extra: Record<string, Record<string, unknown>> = {},
	options?: CreatePgExecutorOptions,
) {
	const calls: { sql: string; values: readonly unknown[] }[] = [];
	const released: (Error | boolean | undefined)[] = [];
	let connections = 0;
	const client: PgPoolConnection = {
		async query(sql: string, values: unknown[] = []) {
			calls.push({ sql, values });
			await hook?.(sql, values);
			if (sql === SERVER_VERSION_SQL)
				return { rows: [{ server_version_num: String(session.version) }], rowCount: 1 };
			for (const name of ["transaction_timeout", "statement_timeout", "lock_timeout"] as const)
				if (sql === `SHOW ${name}`) return { rows: [{ [name]: session[name] }], rowCount: 1 };
			if (sql === "SHOW transaction_isolation")
				return { rows: [{ transaction_isolation: "serializable" }], rowCount: 1 };
			for (const [prefix, row] of Object.entries(extra))
				if (sql.startsWith(prefix)) return { rows: [row], rowCount: 1 };
			return sql === "COMMIT"
				? { rows: [], rowCount: 0, command: "COMMIT" }
				: { rows: [], rowCount: 0 };
		},
		release(error) {
			released.push(error);
		},
	};
	const executor = createPgExecutor(
		{
			async connect() {
				connections++;
				return client;
			},
		},
		options,
	);
	return {
		executor,
		calls,
		released,
		statements: () => calls.map((call) => call.sql),
		connections: () => connections,
	};
}

const budget = (...values: number[]) => {
	let index = 0;
	return { remainingMs: () => values[Math.min(index++, values.length - 1)] as number };
};

/** A budget that only `spend` moves: a statement takes exactly the time a test gives it. */
const clock = (ms: number) => {
	let left = ms;
	return {
		remainingMs: () => left,
		spend(elapsed: number) {
			left -= elapsed;
		},
	};
};

describe("PostgreSQL native transaction bound", () => {
	test("only PostgreSQL 17 and 18 are proven", () => {
		expect(provenServerVersion(170000)).toBe(true);
		expect(provenServerVersion(189999)).toBe(true);
		expect(provenServerVersion(169999)).toBe(false);
		expect(provenServerVersion(190000)).toBe(false);
		expect(provenServerVersion(170000.5)).toBe(false);
		expect(provenServerVersion("170000")).toBe(false);
		expect(MIN_BOUNDED_BUDGET_MS).toBe(3);
	});

	test("duration settings parse as current_setting prints them", () => {
		expect(settingMilliseconds("0")).toBe(0);
		expect(settingMilliseconds("250")).toBe(250);
		expect(settingMilliseconds("250ms")).toBe(250);
		expect(settingMilliseconds(" 30s ")).toBe(30_000);
		expect(settingMilliseconds("2min")).toBe(120_000);
		expect(settingMilliseconds("1h")).toBe(3_600_000);
		expect(settingMilliseconds("1d")).toBe(86_400_000);
		// A positive bound below one millisecond stays a bound.
		expect(settingMilliseconds("500us")).toBe(1);
		expect(settingMilliseconds("1500us")).toBe(1);
		expect(() => settingMilliseconds("soon")).toThrow();
		expect(() => settingMilliseconds("-1s")).toThrow();
		expect(() => settingMilliseconds(5)).toThrow();
	});

	test("PostgreSQL 18: the bound is armed inside the transaction, before any caller SQL", async () => {
		const f = fixture();
		const info = await openPgBoundedMutationTransaction(
			f.executor,
			budget(10_000),
			async (tx, info) => {
				await tx.query("UPDATE business");
				return info;
			},
		);
		expect(info).toEqual({ bounded: true });
		// Nothing runs outside BEGIN..COMMIT: a transaction-mode pooler could send it elsewhere.
		expect(f.statements()).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			...READ_BOUNDS,
			...armed(10_000, 9_999, 9_998),
			"SHOW transaction_isolation",
			"UPDATE business",
			"COMMIT",
		]);
		expect(f.released).toEqual([false]);
	});

	test("nothing before the caller's SQL takes the SERIALIZABLE snapshot", async () => {
		// PostgreSQL takes it at the first SELECT, and a LOCK TABLE after that waits for a concurrent
		// commit without making it visible. SHOW and SET LOCAL are utility statements.
		for (const session of [
			PG18,
			{ ...PG18, transaction_timeout: "1min" },
			{ ...PG18, version: 160004 },
		]) {
			const f = fixture(
				session,
				undefined,
				{},
				{
					tenantRlsContext: { setting: "app.tenant_id", getTenantId: () => "tenant_a" },
				},
			);
			await openPgBoundedMutationTransaction(f.executor, budget(10_000), async (tx) => {
				await tx.query("LOCK TABLE membership IN SHARE MODE");
			});
			const setup = f
				.statements()
				.slice(1, f.statements().indexOf("LOCK TABLE membership IN SHARE MODE"));
			expect(setup.length).toBeGreaterThan(0);
			for (const sql of setup) expect(sql).toMatch(/^(SHOW|SET LOCAL) /);
		}
	});

	test("stricter existing settings are kept, looser ones are clamped below the budget", async () => {
		const strict = fixture({
			version: "170004",
			transaction_timeout: "5s",
			statement_timeout: "2s",
			lock_timeout: "1s",
		});
		await openPgBoundedMutationTransaction(strict.executor, budget(10_000), async () => 1);
		// The session's own timer already runs and is the stricter one: it is not restarted.
		expect(strict.statements()).not.toContain(DISARM_TRANSACTION_TIMEOUT_SQL);
		expect(strict.statements()).toEqual(expect.arrayContaining(armed(5_000, 2_000, 1_000)));

		const deadline = clock(10_000);
		const loose = fixture(
			{
				version: 180000,
				transaction_timeout: "1min",
				statement_timeout: "1min",
				lock_timeout: "1min",
			},
			(sql) => {
				if (sql === DISARM_TRANSACTION_TIMEOUT_SQL) deadline.spend(1_000);
			},
		);
		await openPgBoundedMutationTransaction(loose.executor, deadline, async () => 1);
		// The running one-minute timer is stopped first: PostgreSQL would not shorten it. The budget
		// is read again after that, so the bound is the smaller remainder.
		expect(loose.statements().slice(0, 9)).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			...READ_BOUNDS,
			DISARM_TRANSACTION_TIMEOUT_SQL,
			...armed(9_000, 8_999, 8_998),
		]);
	});

	test("setup time never extends a session timer that was shorter than the budget at BEGIN", async () => {
		for (const slow of ["BEGIN ISOLATION LEVEL SERIALIZABLE", ...READ_BOUNDS]) {
			// 5,000 ms of budget and a 4,000 ms timer; 2,000 ms later 3,000 and 2,000 are left. A new
			// 3,000 ms timer would end the transaction 1,000 ms after the configured limit.
			const deadline = clock(5_000);
			const f = fixture({ ...PG18, transaction_timeout: "4s" }, (sql) => {
				if (sql === slow) deadline.spend(2_000);
			});
			await openPgBoundedMutationTransaction(f.executor, deadline, async () => 1);
			expect(f.statements()).not.toContain(DISARM_TRANSACTION_TIMEOUT_SQL);
			expect(f.statements().slice(5, 8)).toEqual(armed(2_000, 1_999, 1_998));
		}
		// Fractions of a millisecond round toward the shorter timer.
		const fractional = clock(5_000.5);
		const f = fixture({ ...PG18, transaction_timeout: "5s" }, (sql) => {
			if (sql === SERVER_VERSION_SQL) fractional.spend(0.75);
		});
		await openPgBoundedMutationTransaction(f.executor, fractional, async () => 1);
		expect(f.statements()).not.toContain(DISARM_TRANSACTION_TIMEOUT_SQL);
		expect(f.statements().slice(5, 8)).toEqual(armed(4_998, 4_997, 4_996));
	});

	test("a session timer with no time left refuses the transaction", async () => {
		const deadline = clock(5_000);
		const f = fixture({ ...PG18, transaction_timeout: "2s" }, (sql) => {
			if (sql === SERVER_VERSION_SQL) deadline.spend(2_000);
		});
		await expect(
			openPgBoundedMutationTransaction(f.executor, deadline, async () => 1) as Promise<number>,
		).rejects.toBeInstanceOf(ConsistencyUnavailableError);
		expect(f.statements()).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			...READ_BOUNDS,
			"ROLLBACK",
		]);
	});

	test("limits too short for three positive bounds refuse the transaction, never set 0", async () => {
		for (const [limits, version] of [
			[{ transaction_timeout: "1ms" }, 180001],
			[{ transaction_timeout: "2ms" }, 180001],
			[{ statement_timeout: "1ms" }, 180001],
			[{ statement_timeout: "1ms" }, 160004],
		] as const) {
			const f = fixture({ ...PG18, version, ...limits });
			let entered = false;
			await expect(
				openPgBoundedMutationTransaction(f.executor, budget(5_000), async () => {
					entered = true;
				}) as Promise<void>,
			).rejects.toBeInstanceOf(ConsistencyUnavailableError);
			expect(entered).toBe(false);
			expect(f.statements()).toEqual([
				"BEGIN ISOLATION LEVEL SERIALIZABLE",
				...(version === 160004 ? READ_INNER_BOUNDS : READ_BOUNDS),
				"ROLLBACK",
			]);
			expect(f.released).toEqual([false]);
		}
		const smallest = fixture({ ...PG18, transaction_timeout: "3ms" });
		await openPgBoundedMutationTransaction(smallest.executor, budget(5_000), async () => 1);
		expect(smallest.statements().slice(5, 8)).toEqual(armed(3, 2, 1));
	});

	test("PostgreSQL 16 and 19 are not proven: statement and lock bounds only, never 0", async () => {
		for (const session of [
			{ version: 160004, transaction_timeout: null, statement_timeout: "0", lock_timeout: "0" },
			{ version: 190000, transaction_timeout: "0", statement_timeout: "0", lock_timeout: "0" },
		]) {
			const f = fixture(session);
			const info = await openPgBoundedMutationTransaction(
				f.executor,
				budget(4_000),
				async (_tx, info) => info,
			);
			expect(info).toEqual({ bounded: false });
			expect(f.statements()).toEqual([
				"BEGIN ISOLATION LEVEL SERIALIZABLE",
				...READ_INNER_BOUNDS,
				setLocal("statement", 3_999),
				setLocal("lock", 3_998),
				"SHOW transaction_isolation",
				"COMMIT",
			]);
		}
	});

	test("a budget below the minimum never takes a connection", async () => {
		const f = fixture();
		await expect(
			openPgBoundedMutationTransaction(f.executor, budget(2), async () => 1) as Promise<number>,
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(f.connections()).toBe(0);
	});

	test("a budget spent during pool acquisition discards the connection without BEGIN", async () => {
		for (const spend of [5_000, 4_998]) {
			const deadline = clock(5_000);
			const statements: string[] = [];
			const released: (Error | boolean | undefined)[] = [];
			const executor = createPgExecutor({
				async connect() {
					deadline.spend(spend);
					return {
						async query(sql: string) {
							statements.push(sql);
							return { rows: [], rowCount: 0 };
						},
						release(error) {
							released.push(error);
						},
					};
				},
			});
			let entered = false;
			await expect(
				openPgBoundedMutationTransaction(executor, deadline, async () => {
					entered = true;
				}) as Promise<void>,
			).rejects.toBeInstanceOf(MutationDeadlineExceededError);
			expect(entered).toBe(false);
			expect(statements).toEqual([]);
			expect(released).toEqual([true]);
		}
	});

	test("a budget spent after BEGIN rolls back before a clean release", async () => {
		const deadline = clock(10_000);
		const f = fixture(PG18, (sql) => {
			if (sql === "BEGIN ISOLATION LEVEL SERIALIZABLE") deadline.spend(9_999);
		});
		let entered = false;
		await expect(
			openPgBoundedMutationTransaction(f.executor, deadline, async () => {
				entered = true;
			}) as Promise<void>,
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(entered).toBe(false);
		expect(f.statements()).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			...READ_BOUNDS,
			"ROLLBACK",
		]);
		expect(f.released).toEqual([false]);
	});

	test("a budget spent during any setup statement rolls back and runs no caller SQL", async () => {
		const tenantSql = `SET LOCAL "app"."tenant_id" = E'tenant_a'`;
		for (const last of [
			...READ_BOUNDS,
			DISARM_TRANSACTION_TIMEOUT_SQL,
			...armed(5_000, 4_999, 4_998),
			"SHOW transaction_isolation",
			tenantSql,
		]) {
			const deadline = clock(5_000);
			const f = fixture(
				{ ...PG18, transaction_timeout: "1min" },
				(sql) => {
					if (sql === last) deadline.spend(6_000);
				},
				{},
				{ tenantRlsContext: { setting: "app.tenant_id", getTenantId: () => "tenant_a" } },
			);
			let entered = false;
			await expect(
				openPgBoundedMutationTransaction(f.executor, deadline, async () => {
					entered = true;
				}) as Promise<void>,
			).rejects.toBeInstanceOf(MutationDeadlineExceededError);
			expect(entered).toBe(false);
			// Nothing follows the statement that spent the budget.
			expect(f.statements().slice(-2)).toEqual([last, "ROLLBACK"]);
			expect(f.released).toEqual([false]);
		}
	});

	test("a budget spent in the callback stops its next statement and COMMIT, even when caught", async () => {
		for (const spent of ["before", "during", "after"]) {
			const deadline = clock(5_000);
			const f = fixture(PG18, (sql) => {
				if (sql === "UPDATE one" && spent === "during") deadline.spend(6_000);
			});
			await expect(
				openPgBoundedMutationTransaction(f.executor, deadline, async (tx) => {
					if (spent === "before") deadline.spend(6_000);
					await tx.query("UPDATE one").catch(() => {});
					if (spent === "during") await tx.query("UPDATE two").catch(() => {});
					if (spent === "after") deadline.spend(6_000);
				}) as Promise<void>,
			).rejects.toBeInstanceOf(MutationDeadlineExceededError);
			expect(f.statements().slice(9)).toEqual(
				spent === "before" ? ["ROLLBACK"] : ["UPDATE one", "ROLLBACK"],
			);
			expect(f.released).toEqual([false]);
		}
	});

	test("a budget spent after calling tx.query and before awaiting it never reaches the driver", async () => {
		const deadline = clock(5_000);
		const f = fixture(PG18);
		await expect(
			openPgBoundedMutationTransaction(f.executor, deadline, async (tx) => {
				const pending = tx.query("UPDATE marker");
				deadline.spend(5_000);
				await pending.catch(() => {});
			}) as Promise<void>,
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(f.statements()).not.toContain("UPDATE marker");
		expect(f.statements().at(-1)).toBe("ROLLBACK");
		expect(f.released).toEqual([false]);
	});

	test("a budget that runs out while COMMIT is answered keeps the committed result", async () => {
		const deadline = clock(5_000);
		const f = fixture(PG18, (sql) => {
			if (sql === "COMMIT") deadline.spend(6_000);
		});
		expect(await openPgBoundedMutationTransaction(f.executor, deadline, async () => 1)).toBe(1);
		expect(f.released).toEqual([false]);
	});

	test("a bound that cannot be read or armed runs no caller SQL and never commits", async () => {
		for (const refused of [
			...READ_BOUNDS,
			DISARM_TRANSACTION_TIMEOUT_SQL,
			...armed(10_000, 9_999, 9_998),
		]) {
			const failure = new Error("setting refused");
			const f = fixture({ ...PG18, transaction_timeout: "1min" }, (sql) => {
				if (sql === refused) throw failure;
			});
			let entered = false;
			await expect(
				openPgBoundedMutationTransaction(f.executor, budget(10_000), async () => {
					entered = true;
				}) as Promise<void>,
			).rejects.toBe(failure);
			expect(entered).toBe(false);
			expect(f.statements().at(-1)).toBe("ROLLBACK");
			expect(f.statements()).not.toContain("COMMIT");
		}
	});

	test("a session the server ended is discarded", async () => {
		const failure = Object.assign(new Error("terminating connection due to transaction timeout"), {
			code: "25P04",
		});
		const f = fixture(PG18, (sql) => {
			// The server ended the session: the statement and the ROLLBACK both fail.
			if (sql === "UPDATE slow" || sql === "ROLLBACK") throw failure;
		});
		await expect(
			openPgBoundedMutationTransaction(f.executor, budget(10_000), async (tx) => {
				await tx.query("UPDATE slow");
			}) as Promise<void>,
		).rejects.toBe(failure);
		expect(f.statements().at(-1)).toBe("ROLLBACK");
		expect(f.released).toEqual([true]);
	});

	test("a connection that arrives after the budget is discarded unused", async () => {
		const released: unknown[] = [];
		let queried = false;
		let arrive: (client: PgPoolConnection) => void = () => {};
		const executor = createPgExecutor({
			connect: () =>
				new Promise<PgPoolConnection>((resolve) => {
					arrive = resolve;
				}),
		});
		await expect(
			openPgBoundedMutationTransaction(executor, budget(5), async () => 1) as Promise<number>,
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		arrive({
			async query() {
				queried = true;
				return { rows: [], rowCount: 0 };
			},
			release(error) {
				released.push(error);
			},
		});
		await Bun.sleep(1);
		expect(released).toEqual([true]);
		expect(queried).toBe(false);
	});

	test("a connection refused after the budget ran out is not an unhandled rejection", async () => {
		let refuse: (error: Error) => void = () => {};
		const executor = createPgExecutor({
			connect: () =>
				new Promise<PgPoolConnection>((_, reject) => {
					refuse = reject;
				}),
		});
		await expect(
			openPgBoundedMutationTransaction(executor, budget(5), async () => 1) as Promise<number>,
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		refuse(new Error("too many clients"));
		await Bun.sleep(1);
	});

	test("a pool that rejects within the budget surfaces its own error", async () => {
		const failure = new Error("too many clients");
		const executor = createPgExecutor({
			connect: async () => {
				throw failure;
			},
		});
		await expect(
			openPgBoundedMutationTransaction(executor, budget(5_000), async () => 1) as Promise<number>,
		).rejects.toBe(failure);
	});

	test("an executor that createPgExecutor did not make opens neither transaction", () => {
		const custom = {
			query: async () => ({ rows: [], rowCount: 0 }),
			transaction: async () => {
				throw new Error("unused");
			},
		} as unknown as ParameterizedSqlExecutor;
		expect(openPgBoundedMutationTransaction(custom, budget(5_000), async () => 1)).toBeUndefined();
		expect(openPgReadCommittedTransaction(custom, 100, async () => 1)).toBeUndefined();
	});

	test("a guard transaction is READ COMMITTED with bounded statements and locks", async () => {
		const f = fixture();
		expect(
			await openPgReadCommittedTransaction(f.executor, 500, async (tx) => {
				await tx.query("UPDATE guard");
				return "closed";
			}),
		).toBe("closed");
		expect(f.statements()).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			"SHOW transaction_isolation",
			"SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
			LOCAL_INNER_BOUNDS_SQL,
			"UPDATE guard",
			"COMMIT",
		]);
		expect(f.calls[3]?.values).toEqual(["500ms", "500ms"]);
		for (const bad of [0, 1.5, Number.NaN])
			expect(() => openPgReadCommittedTransaction(f.executor, bad, async () => 1)).toThrow(
				RangeError,
			);
	});
});

const NOW_PREFIX = "SELECT (EXTRACT(EPOCH FROM";
const PRIMARY_PREFIX = "SELECT current_setting('server_version_num')::int AS version, pg_is_in";

function contextFor(sql: ParameterizedSqlExecutor, now?: Date): PostgresAdapterContext {
	return {
		sql,
		options: now ? { clock: { now: () => now } } : {},
	} as unknown as PostgresAdapterContext;
}

function proofFixture(primary: Record<string, unknown>, nowMs: unknown = 1_700_000_000_123.7) {
	const f = fixture(PG18, undefined, {
		[NOW_PREFIX]: { now_ms: nowMs },
		[PRIMARY_PREFIX]: primary,
	});
	const adapter = {};
	registerPostgresMutationTransactions(adapter, contextFor(f.executor));
	const port = mutationTransactionAdapter(adapter);
	if (!port) throw new Error("registered");
	return { ...f, port };
}

describe("PostgreSQL proof of absence", () => {
	test("a verified PostgreSQL 18 primary offers a clock and a READ COMMITTED guard", async () => {
		const f = proofFixture({ version: "180001", recovery: false });
		expect(f.port.dialect).toBe("postgres");
		expect(f.port.executor).toBe(f.executor);
		const proof = await f.port.proof();
		if (!proof) throw new Error("expected proof");
		expect(await proof.now()).toBe(1_700_000_000_123);
		const seen = await proof.guard(250, async (tx) => {
			expect(tx.dialect).toBe("postgres");
			expect(tx.bounded).toBe(false);
			expect(tx.executor).toBe(f.executor);
			expect(await tx.query("UPDATE guard", ["k"])).toEqual({ rows: [] });
			expect(await tx.query("UPDATE guard")).toEqual({ rows: [] });
			return tx.now();
		});
		expect(seen).toBe(1_700_000_000_123);
		expect(f.statements()).toContain("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
	});

	test("a standby, an unverified version or a custom executor offers no proof", async () => {
		expect(await proofFixture({ version: 180001, recovery: true }).port.proof()).toBeUndefined();
		expect(await proofFixture({ version: 160004, recovery: false }).port.proof()).toBeUndefined();
		expect(await proofFixture({ version: 190000, recovery: false }).port.proof()).toBeUndefined();
		const custom = {
			query: async () => ({ rows: [{ version: 180001, recovery: false }], rowCount: 1 }),
			transaction: async () => {
				throw new Error("unused");
			},
		} as unknown as ParameterizedSqlExecutor;
		const adapter = {};
		registerPostgresMutationTransactions(adapter, contextFor(custom));
		expect(await mutationTransactionAdapter(adapter)?.proof()).toBeUndefined();
	});

	test("a clock that does not answer a finite time fails closed", async () => {
		const proof = await proofFixture({ version: 180001, recovery: false }, null).port.proof();
		await expect(proof?.now() as Promise<number>).rejects.toThrow();
	});

	test("the configured adapter clock is the transaction's clock", async () => {
		const now = new Date("2026-01-01T00:00:00.000Z");
		const f = fixture(PG18, undefined, { [NOW_PREFIX]: { now_ms: now.getTime() } });
		const tx = postgresMutationSql(contextFor(f.executor, now), f.executor, true);
		expect(tx.bounded).toBe(true);
		expect(await tx.now()).toBe(now.getTime());
		expect(f.calls.at(-1)?.values).toEqual([now]);
	});
});

describe("hooked serializable retry", () => {
	const hooks = (remaining: number): MutationTransactionHooks => ({
		deadline: { remainingMs: () => remaining },
		enter: async () => {},
		beforeCommit: async () => {},
	});

	test("an original executor runs each attempt in its bounded transaction", async () => {
		const f = fixture();
		const bounded = await withHookedSerializableRetry(
			contextFor(f.executor),
			hooks(10_000),
			async (_transaction, hooked) => hooked.tx.bounded,
			undefined,
		);
		expect(bounded).toBe(true);
		expect(f.statements()).toEqual(expect.arrayContaining(armed(10_000, 9_999, 9_998)));
	});

	test("a custom executor gets an ordinary, unbounded transaction", async () => {
		const statements: string[] = [];
		const custom: ParameterizedSqlExecutor = {
			async query(sql: string) {
				statements.push(sql);
				return sql === "SHOW transaction_isolation"
					? { rows: [{ transaction_isolation: "serializable" }], rowCount: 1 }
					: { rows: [], rowCount: 0 };
			},
			async transaction(_options, run) {
				return run(asSerializablePostgresTransaction(custom));
			},
		} as ParameterizedSqlExecutor;
		const bounded = await withHookedSerializableRetry(
			contextFor(custom),
			hooks(10_000),
			async (_transaction, hooked) => hooked.tx.bounded,
			undefined,
		);
		expect(bounded).toBe(false);
		expect(statements).toEqual(["SHOW transaction_isolation"]);
	});

	test("a spent budget opens no attempt", async () => {
		const f = fixture();
		await expect(
			withHookedSerializableRetry(contextFor(f.executor), hooks(0), async () => 1, undefined),
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(f.connections()).toBe(0);
	});
});

describe("PostgreSQL flat mutations through the mutation-transaction port (PGlite)", () => {
	const versions = policyVersionsPostgresFactory();
	afterAll(closePolicyDatabases);

	async function open() {
		const fixture = await versions.create();
		await fixture.seed("project_1");
		const port = mutationTransactionPort(
			fixture.sharing.forTenant({ tenantId: "tenant_a", actor: contractOwner }),
		);
		if (!port) throw new Error("a versioned tenant exposes the mutation-transaction port");
		return { fixture, port };
	}
	const grant = (idempotencyKey: string) =>
		({
			kind: "grantRole",
			resource: { type: "project", id: "project_1" },
			subject: contractViewer,
			role: "viewer",
			idempotencyKey,
		}) as Parameters<MutationTransactionPort["execute"]>[0];

	test("hooks run in the writer's transaction; a custom executor runs them unbounded", async () => {
		const { port } = await open();
		const seen: string[] = [];
		const result = await port.execute(grant("pg-hooked"), {
			deadline: { remainingMs: () => 10_000 },
			async enter(tx) {
				expect(tx.dialect).toBe("postgres");
				expect(tx.bounded).toBe(false);
				expect(Number.isSafeInteger(await tx.now())).toBe(true);
				expect((await tx.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
				seen.push("enter");
			},
			async beforeCommit(_tx, revision) {
				seen.push(`beforeCommit ${revision}`);
			},
		});
		expect(result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(seen).toEqual([
			"enter",
			`beforeCommit ${(result as { sharingRevision: string }).sharingRevision}`,
		]);
	});

	test("a fault in beforeCommit rolls the change back", async () => {
		const { fixture, port } = await open();
		const error = await port
			.execute(grant("pg-fault"), {
				deadline: { remainingMs: () => 10_000 },
				enter: async () => {},
				beforeCommit: async () => {
					throw new Error("beforeCommit fault");
				},
			})
			.then(
				() => undefined,
				(caught: unknown) => caught,
			);
		expect((error as Error).message).toBe("beforeCommit fault");
		const access = await fixture.sharing
			.forTenant({ tenantId: "tenant_a", actor: contractOwner })
			.describeAccess({ resource: { type: "project", id: "project_1" } });
		expect(
			access.ok && access.access.members.some((member) => member.subject.id === contractViewer.id),
		).toBe(false);
	});
});
