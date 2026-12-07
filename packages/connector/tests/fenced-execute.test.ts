/**
 * `sharing.execute` on the fenced path, over the wire: the harness store and Sharing share one
 * SQLite executor, so each change commits its receipt in Sharing's own transaction. The port of
 * Sharing's tenant is wrapped to stage what a real deployment meets: a higher sequence committed
 * first, a call that runs past its deadline, a call lost in flight, a late commit.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MUTATION_TX_DEADLINE_MS } from "@rolebook/connector-protocol";
import {
	type MutationTransactionPort,
	mutationTransactionPort,
	registerMutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { ConsoleSharing } from "../src/index.js";
import { createSqlConnectorStateStore } from "../src/index.js";
import { DANA, ENVIRONMENT } from "./fixture.js";
import { grant, scenario } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});

type Harness = Awaited<ReturnType<typeof scenario>>["harness"];

/** The harness Sharing, whose tenants carry `wrap` of their own port. */
function wrapPort(
	harness: Harness,
	wrap: (port: MutationTransactionPort) => MutationTransactionPort,
): ConsoleSharing {
	const real = harness.sharing;
	return {
		inspectionEnabled: real.inspectionEnabled ?? false,
		forTenant(context) {
			const tenant = real.forTenant(context);
			const port = mutationTransactionPort(tenant);
			if (!port) throw new Error("the harness tenant has a port");
			const copy = { ...tenant };
			registerMutationTransactionPort(copy, wrap(port));
			return copy;
		},
		policies: real.policies,
		customRoles: real.customRoles,
		current: () => real.current(),
		refresh: () => real.refresh(),
	};
}

async function start(
	wrap: (port: MutationTransactionPort, harness: Harness) => MutationTransactionPort,
	commandTimeoutMs?: number,
) {
	current = await scenario();
	const harness = current.harness;
	await current.restart({
		sharing: wrapPort(harness, (port) => wrap(port, harness)),
		...(commandTimeoutMs ? { commandTimeoutMs } : {}),
	});
	const state = createSqlConnectorStateStore({
		executor: harness.executor,
		dialect: "sqlite",
		environmentId: ENVIRONMENT,
	});
	return { s: current, harness, state };
}

describe("fenced sharing.execute", () => {
	test("a plain fenced change commits its receipt with the change, once", async () => {
		let calls = 0;
		const { s, harness, state } = await start((port) => ({
			adapter: port.adapter,
			execute: (command, hooks) => {
				calls += 1;
				return port.execute(command, hooks);
			},
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		const result = await s.result();
		expect(result).toMatchObject({ ok: true, result: { mutation: { ok: true, code: "APPLIED" } } });
		const revision = (result as unknown as { result: { mutation: { sharingRevision: string } } })
			.result.mutation.sharingRevision;
		expect(await state.readReceipt(frame.commandId ?? "")).toMatchObject({
			state: "committed",
			outcome: revision,
		});
		expect(await state.highestCommittedSeq()).toBe(frame.seq);
		// The same envelope again answers its stored result; Sharing is not called again.
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { sharingRevision: revision } },
		});
		expect(calls).toBe(1);
		expect(await harness.membership(DANA)).toBe("viewer");
	});

	test("a change a higher committed sequence overtook is refused STALE, and stays STALE", async () => {
		const { s, harness, state } = await start((port, harness) => ({
			adapter: port.adapter,
			async execute(command, hooks) {
				// Another instance's higher sequence committed while this call waited.
				await harness.executor.query(
					"INSERT INTO rolebook_connector_watermark (environment_id, committed_seq) VALUES (?, 1000) ON CONFLICT (environment_id) DO UPDATE SET committed_seq = 1000",
					[ENVIRONMENT],
				);
				return port.execute(command, hooks);
			},
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect(await state.readReceipt(frame.commandId ?? "")).toMatchObject({
			state: "refused",
			outcome: "STALE",
		});
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect(await harness.membership(DANA)).toBeUndefined();
	});

	test("a call whose transaction starts past the deadline is recorded expired", async () => {
		const { s, harness, state } = await start((port, harness) => ({
			adapter: port.adapter,
			async execute(command, hooks) {
				// The writer's clock is past the signed expiry plus the transaction deadline.
				harness.offset.ms += 2 * MUTATION_TX_DEADLINE_MS + 60_000;
				try {
					return await port.execute(command, hooks);
				} finally {
					harness.offset.ms -= 2 * MUTATION_TX_DEADLINE_MS + 60_000;
				}
			},
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("expired");
		expect(await harness.membership(DANA)).toBeUndefined();
	});

	test("a call lost in flight is unknown; a late commit carries its own receipt", async () => {
		let late: Promise<unknown> | undefined;
		const { s, harness, state } = await start(
			(port) => ({
				adapter: port.adapter,
				execute(command, hooks) {
					// The call outlives the command timeout, then commits.
					late = Bun.sleep(400).then(() => port.execute(command, hooks));
					return late as ReturnType<MutationTransactionPort["execute"]>;
				},
			}),
			200,
		);
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
		await late;
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
		expect(await harness.membership(DANA)).toBe("viewer");
	});

	test("a call that fails without committing is recorded unknown", async () => {
		const { s, state } = await start((port) => ({
			adapter: port.adapter,
			async execute() {
				throw new Error("connection reset");
			},
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
	});

	test("a replay that runs no completion hook is recorded from its result", async () => {
		const { s, harness, state } = await start((port, harness) => ({
			adapter: port.adapter,
			async execute(command, hooks) {
				// Sharing already holds this key (an earlier call committed without its receipt): the
				// hooked call is a replay and runs no completion hook.
				await harness.sharing
					.forTenant({
						tenantId: "ws_northwind",
						actor: { type: "service", id: "rolebook-console" },
					})
					.execute(command);
				return port.execute(command, hooks);
			},
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: true, result: { mutation: { ok: true } } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		expect(await harness.membership(DANA)).toBe("viewer");
	});

	test("a port that cannot plan leaves the change on the unfenced path", async () => {
		const { s, harness, state } = await start((port) => ({
			adapter: () => {
				throw new Error("no adapter view");
			},
			execute: port.execute,
		}));
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: true, result: { mutation: { ok: true } } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		expect(await harness.membership(DANA)).toBe("viewer");
		expect(
			(await harness.executor.query("SELECT * FROM rolebook_connector_watermark")).rows,
		).toEqual([]);
	});
});
