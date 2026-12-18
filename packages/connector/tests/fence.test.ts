/**
 * The fenced change path and proof of absence, below the wire:
 * - on SQLite (Bun and libSQL) a change commits its receipt and the sequence watermark in Sharing's
 *   own transaction, a fault rolls all of it back, and absence is never proved;
 * - on PGlite with a stand-in proof, every branch of the guard and of `proveAbsence` is pinned
 *   deterministically (PGlite is not a verified server, so the proof is supplied by the test);
 * - on a real PostgreSQL 17/18 primary (ROLEBOOK_POSTGRES_TEST_URL), the same path runs bounded
 *   with the adapter's own proof.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
	generateSigningKeyPair,
	LOOKUP_MARGIN_MS,
	MAX_INSTANCE_SKEW_MS,
	MUTATION_TX_DEADLINE_MS,
} from "@rolebook/connector-protocol";
import {
	type MutationProof,
	type MutationSqlTransaction,
	type MutationTransactionHooks,
	type MutationTransactionPort,
	mutationTransactionPort,
	registerMutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	type FenceOutcome,
	type FencePlan,
	FenceRejectedError,
	fenceHooks,
	fenceRejection,
	LOOKUP_PROOF_DELAY_MS,
	planFence,
	proveAbsence,
	startCall,
} from "../src/fence.js";
import {
	type ConnectorStateStore,
	type ConsoleSharing,
	connectorStateMigrations,
	createMemoryConnectorStateStore,
	createSqlConnectorStateStore,
} from "../src/index.js";
import { type ResolvedOptions, resolveOptions } from "../src/options.js";
import { connectorSqlInternals } from "../src/state-store.js";
import {
	CONSOLE,
	DANA,
	ENVIRONMENT,
	type Harness,
	OTHER_TENANT,
	openHarness,
	PRIYA,
	PROJECT,
	SERVICE_KEY,
	schema,
	TENANT,
} from "./fixture.js";
import { openPostgresHarness, type PostgresHarness, postgresUrl } from "./postgres-fixture.js";

type SharingCommand = Parameters<MutationTransactionPort["execute"]>[0];

const key = await generateSigningKeyPair();
const URL_ = "ws://127.0.0.1:9/connect";

function optionsFor(
	sharing: ConsoleSharing,
	state: ConnectorStateStore,
	overrides: { clock?: () => Date; commandTimeoutMs?: number } = {},
): ResolvedOptions {
	return resolveOptions({
		url: URL_,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [key],
		sharing,
		consolePrincipal: CONSOLE,
		isTenantEnabled: (tenantId) => tenantId === TENANT || tenantId === OTHER_TENANT,
		schema,
		state,
		...overrides,
	});
}

let ids = 0;
const hash = (n: number) => n.toString(16).padStart(64, "0");

interface Admitted {
	readonly commandId: string;
	readonly payloadHash: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly seq: number;
	readonly expiresAt: number;
}

/** Admit and start one change on `state`, as the connector does before its one call. */
async function started(
	state: ConnectorStateStore,
	seq: number,
	expiresAt: number,
	start: "plain" | "proof" | "none" = "plain",
): Promise<Admitted> {
	ids += 1;
	const admitted: Admitted = {
		commandId: `cmd_${ids}_${seq}`,
		payloadHash: hash(ids),
		tenantId: TENANT,
		resourceType: "project",
		resourceId: PROJECT.id,
		seq,
		expiresAt,
	};
	expect(await state.admitCommand(admitted)).toBe("admitted");
	const own = { commandId: admitted.commandId, payloadHash: admitted.payloadHash };
	const waitUntil = expiresAt + 30_000;
	if (start === "plain")
		expect(await state.transition({ ...own, from: ["pending"], to: "started", waitUntil })).toBe(
			true,
		);
	if (start === "proof")
		expect(await connectorSqlInternals(state)?.startWithProof({ ...own, waitUntil })).toBe(true);
	return admitted;
}

const grant = (subject: { type: string; id: string }, role: string, idempotencyKey: string) =>
	({
		kind: "grantRole",
		resource: PROJECT,
		subject,
		role,
		idempotencyKey,
	}) as SharingCommand;

const changeRole = (subject: { type: string; id: string }, role: string, idempotencyKey: string) =>
	({
		kind: "changeRole",
		resource: PROJECT,
		subject,
		role,
		idempotencyKey,
	}) as SharingCommand;

const outcome = (): FenceOutcome => ({ revision: undefined, rejected: undefined });
const budget = { remainingMs: () => 20_000 };

async function caught(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => undefined,
		(error: unknown) => error,
	);
}

/** Hooks whose `beforeCommit` completes and then fails: nothing of the call may commit. */
function faultAfterCommit(hooks: MutationTransactionHooks): MutationTransactionHooks {
	return {
		...hooks,
		async beforeCommit(tx, revision) {
			await hooks.beforeCommit(tx, revision);
			throw new Error("injected fault after beforeCommit");
		},
	};
}

describe.each(["bun", "libsql", "better-sqlite3", "node:sqlite"] as const)(
	"fenced changes on SQLite (%s)",
	(driver) => {
		let harness: Harness | undefined;
		afterEach(async () => {
			await harness?.dispose();
			harness = undefined;
		});
		async function open() {
			harness = await openHarness({ driver });
			const state = createSqlConnectorStateStore({
				executor: harness.executor,
				dialect: "sqlite",
				environmentId: ENVIRONMENT,
			});
			const options = optionsFor(harness.sharing, state, { clock: harness.clock });
			const tenant = harness.sharing.forTenant({ tenantId: TENANT, actor: CONSOLE });
			const plan = await planFence(options, tenant, "project");
			if (!plan) throw new Error("the store and Sharing share one SQLite executor");
			const internals = connectorSqlInternals(state);
			if (!internals) throw new Error("a SQL store has internals");
			const watermark = async () =>
				(
					await harness?.executor.query(
						`SELECT committed_seq FROM ${internals.tables.watermark} WHERE environment_id = ?`,
						[ENVIRONMENT],
					)
				)?.rows.map((row) => Number(row.committed_seq));
			return { harness, state, options, plan, watermark };
		}

		test("a change commits its receipt and the watermark in Sharing's own transaction", async () => {
			const { harness, state, plan, watermark } = await open();
			expect(plan.proof).toBe(false);
			expect(plan.adapter.dialect).toBe("sqlite");
			const admitted = await started(state, 1, harness.clock().getTime() + 60_000);
			const seen = outcome();
			const result = await plan.port.execute(
				grant(DANA, "viewer", "fenced-1"),
				fenceHooks(plan, admitted, budget, seen),
			);
			expect(result).toMatchObject({ ok: true, code: "APPLIED" });
			const revision = (result as { sharingRevision: string }).sharingRevision;
			expect(seen).toEqual({ revision, rejected: undefined });
			expect(await state.readReceipt(admitted.commandId)).toMatchObject({
				state: "committed",
				outcome: revision,
			});
			expect(await watermark()).toEqual([1]);
			expect(await state.highestCommittedSeq()).toBe(1);
			expect(await harness.membership(DANA)).toBe("viewer");
		});

		test("a fault after beforeCommit rolls back the change, its receipt and the watermark", async () => {
			const { harness, state, plan, watermark } = await open();
			const admitted = await started(state, 1, harness.clock().getTime() + 60_000);
			const audits = await harness.auditCount();
			const error = await caught(
				plan.port.execute(
					grant(DANA, "viewer", "fault-1"),
					faultAfterCommit(fenceHooks(plan, admitted, budget, outcome())),
				),
			);
			expect((error as Error).message).toBe("injected fault after beforeCommit");
			expect((await state.readReceipt(admitted.commandId))?.state).toBe("started");
			expect(await watermark()).toEqual([]);
			expect(await harness.membership(DANA)).toBeUndefined();
			expect(await harness.auditCount()).toBe(audits);
		});

		test("a lower sequence that runs after a higher one committed rolls back stale", async () => {
			const { harness, state, plan, watermark } = await open();
			const expiresAt = harness.clock().getTime() + 60_000;
			const lower = await started(state, 1, expiresAt);
			const higher = await started(state, 2, expiresAt);
			// The lower writer was paused before its transaction; the higher one commits first.
			expect(
				await plan.port.execute(
					grant(DANA, "viewer", "higher"),
					fenceHooks(plan, higher, budget, outcome()),
				),
			).toMatchObject({ ok: true });
			const seen = outcome();
			const error = await caught(
				plan.port.execute(
					changeRole(PRIYA, "viewer", "lower"),
					fenceHooks(plan, lower, budget, seen),
				),
			);
			expect(fenceRejection(error, seen)?.reason).toBe("stale");
			expect(seen.revision).toBeUndefined();
			expect(await harness.membership(PRIYA)).toBe("editor");
			expect((await state.readReceipt(lower.commandId))?.state).toBe("started");
			expect(await watermark()).toEqual([2]);
		});

		test("each hook refusal rolls the change back and is recognized as the fence's own", async () => {
			const { harness, state, plan } = await open();
			const now = harness.clock().getTime();
			const refuse = async (
				hooksPlan: FencePlan,
				admitted: Admitted,
				reason: FenceRejectedError["reason"],
				subject = DANA,
			) => {
				const seen = outcome();
				const error = await caught(
					hooksPlan.port.execute(
						grant(subject, "viewer", `refused-${admitted.commandId}-${reason}`),
						fenceHooks(hooksPlan, admitted, budget, seen),
					),
				);
				expect(error).toBeInstanceOf(FenceRejectedError);
				expect(fenceRejection(error, seen)?.reason).toBe(reason);
				expect(await harness.membership(subject)).toBeUndefined();
			};
			const live = await started(state, 1, now + 60_000);
			// Not this admission: another payload hash, or a receipt that was never started.
			await refuse(plan, { ...live, payloadHash: hash(999_999) }, "admission");
			await refuse(plan, await started(state, 2, now + 60_000, "none"), "admission");
			// Past the signed expiry plus the transaction deadline, by the writer's own clock.
			await refuse(plan, await started(state, 3, now - MUTATION_TX_DEADLINE_MS - 1), "expired");
			// Not the store's database, or a start recorded bounded that runs unbounded.
			await refuse(
				{ ...plan, store: { ...plan.store, executor: { query: plan.store.executor.query } } },
				live,
				"database",
			);
			await refuse({ ...plan, proof: true }, live, "database");
		});

		test("no proof of absence on SQLite, and no plan without a shared SQL store", async () => {
			const { harness, state, options } = await open();
			const params = {
				commandId: "never_received",
				tenantId: TENANT,
				resource: PROJECT,
				executeExpiresAt: new Date(
					harness.clock().getTime() - LOOKUP_PROOF_DELAY_MS - 1,
				).toISOString(),
			};
			expect(await proveAbsence(options, params, true)).toEqual({
				found: false,
				definitive: false,
			});
			const memory = optionsFor(
				harness.sharing,
				createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
			);
			expect(memory.stateSql).toBeUndefined();
			expect(await proveAbsence(memory, params, true)).toEqual({
				found: false,
				definitive: false,
			});
			const tenant = harness.sharing.forTenant({ tenantId: TENANT, actor: CONSOLE });
			expect(await planFence(memory, tenant, "project")).toBeUndefined();
			// A tenant without the port, a type Sharing does not manage, or a store on another executor.
			expect(await planFence(options, {}, "project")).toBeUndefined();
			expect(await planFence(options, tenant, "invoice")).toBeUndefined();
			const elsewhere = createSqlConnectorStateStore({
				executor: { query: (sql, values) => harness.executor.query(sql, values) },
				dialect: "sqlite",
				environmentId: ENVIRONMENT,
			});
			expect(await planFence(optionsFor(harness.sharing, elsewhere), tenant, "project")).toBe(
				undefined,
			);
			expect(state).toBeDefined();
		});
	},
);

describe("fence rejections", () => {
	test("only the rejection the hooks threw is the fence's own", () => {
		const seen = outcome();
		expect(fenceRejection(new Error("other"), seen)).toBeUndefined();
		const rejected = new FenceRejectedError("stale");
		seen.rejected = rejected;
		expect(rejected.message).toContain("stale");
		expect(fenceRejection(rejected, seen)).toBe(rejected);
		expect(fenceRejection(new Error("wrapped", { cause: rejected }), seen)).toBe(rejected);
		expect(fenceRejection(new Error("other"), seen)).toBeUndefined();
		expect(fenceRejection("not an error", seen)).toBeUndefined();
		expect(fenceRejection(new FenceRejectedError("stale"), seen)).toBeUndefined();
	});

	test("the proof delay is the deadline, the lookup margin and twice the instance skew", () => {
		expect(LOOKUP_PROOF_DELAY_MS).toBe(
			MUTATION_TX_DEADLINE_MS + LOOKUP_MARGIN_MS + 2 * MAX_INSTANCE_SKEW_MS,
		);
		expect(LOOKUP_PROOF_DELAY_MS).toBe(160_000);
	});
});

/**
 * The connector tables on PGlite, with Sharing replaced by a stand-in tenant whose port reports a
 * PostgreSQL adapter on the store's executor and whose proof runs its guard in a PGlite
 * transaction. The stand-in's `execute` runs the hooks in one PGlite transaction around a recorded
 * effect, so the guard and the watermark are checked as SQL, not as mocks.
 */
describe("proof of absence on PostgreSQL statements (PGlite, stand-in proof)", () => {
	let database: PGlite | undefined;
	afterEach(async () => {
		await database?.close();
		database = undefined;
	});

	async function open(
		config: {
			now?: number;
			databaseNow?: () => number;
			proof?: boolean;
			commandTimeoutMs?: number;
			guardDelayMs?: number;
		} = {},
	) {
		database = new PGlite();
		const db = database;
		const executor = {
			async query(sql: string, values: readonly (string | number | null)[] = []) {
				return { rows: (await db.query<Record<string, unknown>>(sql, [...values])).rows };
			},
		};
		for (const sql of connectorStateMigrations({ dialect: "postgres" })) await executor.query(sql);
		await executor.query("CREATE TABLE effect (id text PRIMARY KEY)");
		const state = createSqlConnectorStateStore({
			executor,
			dialect: "postgres",
			environmentId: ENVIRONMENT,
		});
		const now = config.now ?? Date.parse("2026-06-01T00:00:00.000Z");
		const clock = { now };
		const view = (tx: { query: typeof db.query }, bounded: boolean): MutationSqlTransaction => ({
			dialect: "postgres",
			executor,
			bounded,
			async query(sql, values = []) {
				return { rows: (await tx.query<Record<string, unknown>>(sql, [...values])).rows };
			},
			async now() {
				return clock.now;
			},
		});
		const proof: MutationProof = {
			now: async () => (config.databaseNow ? config.databaseNow() : clock.now),
			async guard(timeoutMs, operation) {
				expect(timeoutMs).toBe(config.commandTimeoutMs ?? 30_000);
				if (config.guardDelayMs) await Bun.sleep(config.guardDelayMs);
				return db.transaction((tx) => operation(view(tx, false)));
			},
		};
		const port: MutationTransactionPort = {
			adapter: (type) =>
				type === "project"
					? {
							dialect: "postgres",
							executor,
							proof: async () => (config.proof === false ? undefined : proof),
						}
					: undefined,
			async execute(command, hooks) {
				const id = (command as { idempotencyKey: string }).idempotencyKey;
				return db.transaction(async (tx) => {
					const sql = view(tx, true);
					await hooks.enter(sql);
					await tx.query("INSERT INTO effect (id) VALUES ($1)", [id]);
					await hooks.beforeCommit(sql, `rev-${id}`);
					return { ok: true, code: "APPLIED", sharingRevision: `rev-${id}` } as never;
				});
			},
		};
		const tenant = {};
		registerMutationTransactionPort(tenant, port);
		const sharing = {
			forTenant: () => tenant,
			inspectionEnabled: false,
		} as unknown as ConsoleSharing;
		const options = optionsFor(sharing, state, {
			clock: () => new Date(clock.now),
			...(config.commandTimeoutMs ? { commandTimeoutMs: config.commandTimeoutMs } : {}),
		});
		const effects = async () =>
			(await executor.query("SELECT id FROM effect ORDER BY id")).rows.map((row) => row.id);
		const guardState = async (commandId: string) =>
			(
				await executor.query("SELECT state FROM rolebook_connector_guard WHERE command_id = $1", [
					commandId,
				])
			).rows.map((row) => row.state);
		return { executor, state, options, clock, tenant, port, effects, guardState };
	}

	const lookupOf = (admitted: { commandId: string; expiresAt: number }, overrides = {}) => ({
		commandId: admitted.commandId,
		tenantId: TENANT,
		resource: PROJECT,
		executeExpiresAt: new Date(admitted.expiresAt).toISOString(),
		...overrides,
	});

	test("never received: definitive only strictly after E + 160000, synchronized", async () => {
		const f = await open();
		const E = f.clock.now - LOOKUP_PROOF_DELAY_MS;
		const never = { commandId: "never_received", expiresAt: E };
		const at = async (offset: number, synchronized = true) =>
			proveAbsence(f.options, lookupOf({ ...never, expiresAt: E - offset }), synchronized);
		expect(await at(-1)).toEqual({ found: false, definitive: false }); // E + 159999
		expect(await at(0)).toEqual({ found: false, definitive: false }); // E + 160000
		expect(await at(1, false)).toEqual({ found: false, definitive: false }); // unsynchronized
		expect(await f.guardState("never_received")).toEqual([]);
		expect(await at(1)).toEqual({ found: false, definitive: true }); // E + 160001
		expect(await f.guardState("never_received")).toEqual(["closed"]);
		// An expiry that does not parse proves nothing.
		expect(
			await proveAbsence(f.options, lookupOf(never, { executeExpiresAt: "soon" }), true),
		).toEqual({ found: false, definitive: false });
	});

	test("a delayed delivery whose guard a lookup closed is refused before any effect", async () => {
		const f = await open();
		// The lookup ran first, for an expiry long past; the change then arrives with a later one.
		const late = { commandId: "cmd_late_1", expiresAt: f.clock.now - LOOKUP_PROOF_DELAY_MS - 1 };
		expect(await proveAbsence(f.options, lookupOf(late), true)).toEqual({
			found: false,
			definitive: true,
		});
		const admitted = await started(f.state, 1, f.clock.now + 60_000, "proof");
		const plan = await planFence(f.options, f.tenant, "project");
		expect(plan?.proof).toBe(true);
		if (!plan) throw new Error("planned");
		const seen = outcome();
		const error = await caught(
			f.port.execute(
				grant(DANA, "viewer", "late"),
				fenceHooks(plan, { ...admitted, commandId: "cmd_late_1" }, budget, seen),
			),
		);
		expect(fenceRejection(error, seen)?.reason).toBe("closed");
		expect(await f.effects()).toEqual([]);
	});

	test("a start is recorded bounded only under a plan with proof", async () => {
		const f = await open();
		const plan = await planFence(f.options, f.tenant, "project");
		const proofOf = async (commandId: string) =>
			(
				await f.executor.query(
					"SELECT state, proof FROM rolebook_connector_admission WHERE command_id = $1",
					[commandId],
				)
			).rows[0];
		const start = async (seq: number, startPlan: FencePlan | undefined) => {
			const admitted = await started(f.state, seq, f.clock.now + 60_000, "none");
			const change = {
				commandId: admitted.commandId,
				payloadHash: admitted.payloadHash,
				waitUntil: admitted.expiresAt + 30_000,
			};
			expect(await startCall(f.options, startPlan, change)).toBe(true);
			// Only a pending admission starts.
			expect(await startCall(f.options, startPlan, change)).toBe(false);
			return proofOf(admitted.commandId);
		};
		expect(await start(1, plan)).toEqual({ state: "started", proof: "bounded" });
		expect(await start(2, plan && { ...plan, proof: false })).toEqual({
			state: "started",
			proof: null,
		});
		expect(await start(3, undefined)).toEqual({ state: "started", proof: null });
	});

	test("a bounded writer claims its guard; a lookup after its commit finds the receipt", async () => {
		const f = await open();
		const admitted = await started(f.state, 1, f.clock.now + 60_000, "proof");
		expect((await f.state.readReceipt(admitted.commandId))?.state).toBe("started");
		const plan = await planFence(f.options, f.tenant, "project");
		if (!plan) throw new Error("planned");
		const seen = outcome();
		expect(
			await f.port.execute(grant(DANA, "viewer", "w1"), fenceHooks(plan, admitted, budget, seen)),
		).toMatchObject({ ok: true, sharingRevision: "rev-w1" });
		expect(await f.guardState(admitted.commandId)).toEqual(["claimed"]);
		// A second attempt of the same call reclaims the guard it holds.
		f.clock.now += LOOKUP_PROOF_DELAY_MS + 60_001;
		expect(await proveAbsence(f.options, lookupOf(admitted), true)).toEqual({
			found: true,
			sharingRevision: "rev-w1",
		});
		// The committed receipt wins and the guard transaction rolled back: it is still claimed.
		expect(await f.guardState(admitted.commandId)).toEqual(["claimed"]);
	});

	test("a fault after beforeCommit leaves no effect, receipt, watermark or guard", async () => {
		const f = await open();
		const admitted = await started(f.state, 1, f.clock.now + 60_000, "proof");
		const plan = await planFence(f.options, f.tenant, "project");
		if (!plan) throw new Error("planned");
		const error = await caught(
			f.port.execute(
				grant(DANA, "viewer", "w-fault"),
				faultAfterCommit(fenceHooks(plan, admitted, budget, outcome())),
			),
		);
		expect((error as Error).message).toBe("injected fault after beforeCommit");
		expect(await f.effects()).toEqual([]);
		expect(await f.guardState(admitted.commandId)).toEqual([]);
		expect((await f.state.readReceipt(admitted.commandId))?.state).toBe("started");
		expect((await f.executor.query("SELECT * FROM rolebook_connector_watermark")).rows).toEqual([]);
	});

	test("receipts that cannot be proved absent", async () => {
		const f = await open();
		const E = f.clock.now + 60_000;
		const plain = await started(f.state, 1, E, "plain");
		const proved = await started(f.state, 2, E, "proof");
		const unknownProved = await started(f.state, 3, E, "proof");
		await f.state.transition({
			commandId: unknownProved.commandId,
			payloadHash: unknownProved.payloadHash,
			from: ["started"],
			to: "unknown",
		});
		const legacy = await started(f.state, 4, E, "plain");
		await f.state.transition({
			commandId: legacy.commandId,
			payloadHash: legacy.payloadHash,
			from: ["started"],
			to: "unknown",
		});
		const expired = await started(f.state, 5, E, "none");
		await f.state.transition({
			commandId: expired.commandId,
			payloadHash: expired.payloadHash,
			from: ["pending"],
			to: "expired",
		});
		f.clock.now = E + LOOKUP_PROOF_DELAY_MS + 1;
		const answer = (admitted: Admitted, overrides = {}) =>
			proveAbsence(f.options, lookupOf(admitted, overrides), true);
		const not = { found: false, definitive: false } as const;
		// Started or unknown without a bounded start: it may have run unbounded, unguarded.
		expect(await answer(plain)).toEqual(not);
		expect(await answer(legacy)).toEqual(not);
		// Another resource, tenant or expiry than the receipt's: not this command.
		expect(await answer(proved, { resource: { type: "project", id: "prj_other" } })).toEqual(not);
		expect(await answer(proved, { tenantId: OTHER_TENANT })).toEqual(not);
		expect(await answer(proved, { executeExpiresAt: new Date(E - 1).toISOString() })).toEqual(not);
		// A bounded start that never committed, an unknown bounded call, an expired admission.
		expect(await answer(proved)).toEqual({ found: false, definitive: true });
		expect(await answer(unknownProved)).toEqual({ found: false, definitive: true });
		expect(await answer(expired)).toEqual({ found: false, definitive: true });
		// A committed receipt with no revision is not proof of anything.
		await f.executor.query(
			"UPDATE rolebook_connector_admission SET state = 'committed', outcome = NULL WHERE command_id = $1",
			[plain.commandId],
		);
		expect(await answer(plain)).toEqual(not);
	});

	test("no proof without a verified primary, a matching adapter, a close clock or time to ask", async () => {
		const not = { found: false, definitive: false } as const;
		const never = (now: number) => ({
			commandId: "never",
			tenantId: TENANT,
			resource: PROJECT,
			executeExpiresAt: new Date(now - LOOKUP_PROOF_DELAY_MS - 1).toISOString(),
		});
		let f = await open({ proof: false });
		expect(await proveAbsence(f.options, never(f.clock.now), true)).toEqual(not);
		expect((await planFence(f.options, f.tenant, "project"))?.proof).toBe(false);
		await database?.close();
		// The primary's clock is more than the instance skew away from this one.
		f = await open({ databaseNow: () => Date.parse("2026-06-01T00:01:00.001Z") });
		expect(await proveAbsence(f.options, never(f.clock.now), true)).toEqual(not);
		await database?.close();
		// The type has no adapter, or Sharing's tenant has no port at all.
		f = await open();
		expect(
			await proveAbsence(
				f.options,
				{ ...never(f.clock.now), resource: { type: "x", id: "1" } },
				true,
			),
		).toEqual(not);
		const bare = optionsFor(
			{ forTenant: () => ({}), inspectionEnabled: false } as unknown as ConsoleSharing,
			f.state,
			{ clock: () => new Date(f.clock.now) },
		);
		expect(await proveAbsence(bare, never(f.clock.now), true)).toEqual(not);
		await database?.close();
		// A guard that cannot finish within the command timeout proves nothing.
		f = await open({ commandTimeoutMs: 1_000, guardDelayMs: 1_500 });
		expect(await proveAbsence(f.options, never(f.clock.now), true)).toEqual(not);
	});

	test("a proof that throws while planning still plans the change, unproved", async () => {
		const f = await open();
		const tenant = {};
		registerMutationTransactionPort(tenant, {
			adapter: () => ({
				dialect: "postgres",
				executor: f.executor,
				proof: async () => {
					throw new Error("primary unreachable");
				},
			}),
			execute: f.port.execute,
		});
		expect(mutationTransactionPort(tenant)).toBeDefined();
		expect((await planFence(f.options, tenant, "project"))?.proof).toBe(false);
	});
});

const pgSuite = postgresUrl ? describe : describe.skip;

pgSuite("fenced changes on a real PostgreSQL primary", () => {
	let harness: PostgresHarness | undefined;
	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
	});
	async function open(commandTimeoutMs?: number) {
		harness = await openPostgresHarness();
		const state = harness.state();
		const options = optionsFor(harness.sharing, state, {
			clock: harness.clock,
			...(commandTimeoutMs ? { commandTimeoutMs } : {}),
		});
		const tenant = harness.sharing.forTenant({ tenantId: TENANT, actor: CONSOLE });
		const plan = await planFence(options, tenant, "project");
		if (!plan) throw new Error("the store and Sharing share one checked pool");
		return { harness, state, options, plan };
	}
	const rows = (sql: string) => harness?.query(sql) ?? Promise.resolve([]);

	test("a bounded change commits its receipt and watermark; a fault commits none of it", async () => {
		const { harness, state, plan } = await open();
		expect(plan.proof).toBe(true);
		const expiresAt = harness.clock().getTime() + 60_000;
		const admitted = await started(state, 1, expiresAt, "proof");
		const bounded: boolean[] = [];
		const hooks = fenceHooks(plan, admitted, budget, outcome());
		const result = await plan.port.execute(grant(DANA, "viewer", "pg-1"), {
			...hooks,
			async enter(tx) {
				bounded.push(tx.bounded);
				await hooks.enter(tx);
			},
		});
		expect(result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(bounded).toEqual([true]);
		expect(await state.readReceipt(admitted.commandId)).toMatchObject({ state: "committed" });
		expect(await rows("SELECT committed_seq::int AS s FROM rolebook_connector_watermark")).toEqual([
			{ s: 1 },
		]);
		const faulty = await started(state, 2, expiresAt, "proof");
		const error = await caught(
			plan.port.execute(
				changeRole(PRIYA, "viewer", "pg-2"),
				faultAfterCommit(fenceHooks(plan, faulty, budget, outcome())),
			),
		);
		expect((error as Error).message).toBe("injected fault after beforeCommit");
		expect((await state.readReceipt(faulty.commandId))?.state).toBe("started");
		expect(await harness.membership(PRIYA)).toBe("editor");
		expect(await rows("SELECT committed_seq::int AS s FROM rolebook_connector_watermark")).toEqual([
			{ s: 1 },
		]);
		expect(
			await rows(
				`SELECT state FROM rolebook_connector_guard WHERE command_id = '${faulty.commandId}'`,
			),
		).toEqual([]);
	});

	test("a lower sequence that runs after a higher one committed rolls back stale", async () => {
		const { harness, state, plan } = await open();
		const expiresAt = harness.clock().getTime() + 60_000;
		const lower = await started(state, 1, expiresAt, "proof");
		const higher = await started(state, 2, expiresAt, "proof");
		await plan.port.execute(
			grant(DANA, "viewer", "pg-higher"),
			fenceHooks(plan, higher, budget, outcome()),
		);
		const seen = outcome();
		const error = await caught(
			plan.port.execute(
				changeRole(PRIYA, "viewer", "pg-lower"),
				fenceHooks(plan, lower, budget, seen),
			),
		);
		expect(fenceRejection(error, seen)?.reason).toBe("stale");
		expect(await harness.membership(PRIYA)).toBe("editor");
	});

	test("lookup boundaries, a delayed delivery, and a writer that still holds its guard", async () => {
		const { harness, state, options, plan } = await open(1_500);
		const now = () => harness.clock().getTime();
		const never = (offset: number) => ({
			commandId: "pg_never",
			tenantId: TENANT,
			resource: PROJECT,
			executeExpiresAt: new Date(now() - LOOKUP_PROOF_DELAY_MS - offset).toISOString(),
		});
		// The clock moves between the expiry and the check: just inside the delay is never proof.
		expect(await proveAbsence(options, never(-1_000), true)).toEqual({
			found: false,
			definitive: false,
		});
		expect(await proveAbsence(options, never(1_000), true)).toEqual({
			found: false,
			definitive: true,
		});
		// The closed guard stops the change if it is ever delivered.
		const late = await started(state, 1, now() + 60_000, "proof");
		const seen = outcome();
		const error = await caught(
			plan.port.execute(
				grant(DANA, "viewer", "pg-late"),
				fenceHooks(plan, { ...late, commandId: "pg_never" }, budget, seen),
			),
		);
		expect(fenceRejection(error, seen)?.reason).toBe("closed");
		expect(await harness.membership(DANA)).toBeUndefined();
		// A writer inside its transaction holds the guard; a lookup with a short command timeout
		// waits on it and gives up, proving nothing. Once the writer commits, its receipt is found.
		const holder = await started(state, 2, now() + 60_000, "proof");
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let claimed: () => void = () => {};
		const claim = new Promise<void>((resolve) => {
			claimed = resolve;
		});
		const hooks = fenceHooks(plan, holder, budget, outcome());
		const writing = plan.port.execute(grant(DANA, "viewer", "pg-held"), {
			...hooks,
			async enter(tx) {
				await hooks.enter(tx);
				claimed();
				await held;
			},
		});
		await claim;
		harness.offset.ms += LOOKUP_PROOF_DELAY_MS + 60_001;
		const lookup = {
			commandId: holder.commandId,
			tenantId: TENANT,
			resource: PROJECT,
			executeExpiresAt: new Date(holder.expiresAt).toISOString(),
		};
		expect(await proveAbsence(options, lookup, true)).toEqual({
			found: false,
			definitive: false,
		});
		harness.offset.ms -= LOOKUP_PROOF_DELAY_MS + 60_001;
		release();
		const written = await writing;
		expect(written).toMatchObject({ ok: true });
		harness.offset.ms += LOOKUP_PROOF_DELAY_MS + 60_001;
		expect(await proveAbsence(options, lookup, true)).toEqual({
			found: true,
			sharingRevision: (written as { sharingRevision: string }).sharingRevision,
		});
	});
});
