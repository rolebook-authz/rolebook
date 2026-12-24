/**
 * A change whose outcome was lost is resolved from Sharing's own idempotency record
 * (`TenantSharing.lookupExecution`), never by calling Sharing's `execute` again; only a record that
 * proves the commit changes the receipt, and every other answer leaves it `unknown`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ConnectorStateStore, ConsoleSharing } from "../src/index.js";
import { createSqlConnectorStateStore } from "../src/index.js";
import { DANA, ENVIRONMENT, OTHER_TENANT, OWNER, PROJECT, TENANT } from "./fixture.js";
import { grant, scenario, until } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});
async function start() {
	current = await scenario();
	return current;
}

type Harness = Awaited<ReturnType<typeof scenario>>["harness"];
type Tenant = ReturnType<ConsoleSharing["forTenant"]>;
const DAY = 24 * 60 * 60 * 1_000;

/**
 * The harness Sharing with `execute` replaced by `run`, which gets the real tenant. Every `execute`
 * and every lookup that reached Sharing is counted; `lookup: false` removes the lookup.
 */
function wrapped(
	harness: Harness,
	run: (tenant: Tenant, command: Parameters<Tenant["execute"]>[0]) => ReturnType<Tenant["execute"]>,
	options: { readonly lookup?: boolean } = {},
) {
	const executed: unknown[] = [];
	const lookups: unknown[] = [];
	const real = harness.sharing;
	const sharing: ConsoleSharing = {
		inspectionEnabled: real.inspectionEnabled ?? false,
		forTenant(context) {
			const tenant = real.forTenant(context);
			const lookup = tenant.lookupExecution;
			const { lookupExecution: _omitted, ...rest } = tenant;
			return {
				...rest,
				execute: (command: Parameters<Tenant["execute"]>[0]) => {
					executed.push(command);
					return run(tenant, command);
				},
				...(options.lookup === false || !lookup
					? {}
					: {
							lookupExecution: (command: Parameters<Tenant["execute"]>[0]) => {
								lookups.push(command);
								return lookup(command);
							},
						}),
			} as Tenant;
		},
		policies: real.policies,
		customRoles: real.customRoles,
		current: () => real.current(),
		refresh: () => real.refresh(),
	};
	return { sharing, executed, lookups };
}

const stateOf = (harness: Harness): ConnectorStateStore =>
	createSqlConnectorStateStore({
		executor: harness.executor,
		dialect: "sqlite",
		environmentId: ENVIRONMENT,
	});

async function lookupFrame(
	s: Awaited<ReturnType<typeof scenario>>,
	frame: { commandId: string | null; id: string; expiresAt: string },
) {
	await s.cloud.signAndSend("command.lookup", {
		tenantId: TENANT,
		commandId: frame.commandId ?? frame.id,
		resource: PROJECT,
		executeExpiresAt: frame.expiresAt,
	});
	return s.result();
}

describe("a lost outcome is resolved from Sharing's idempotency record", () => {
	test("a call that throws after its commit is recorded committed at once, with one execute", async () => {
		const s = await start();
		let revision: string | undefined;
		const seen = wrapped(s.harness, async (tenant, command) => {
			const committed = await tenant.execute(command);
			if (committed.ok) revision = committed.sharingRevision;
			throw new Error("connection reset after commit");
		});
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: true, code: "ALREADY_APPLIED", sharingRevision: revision } },
		});
		expect((await stateOf(s.harness).readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		expect(await lookupFrame(s, frame)).toMatchObject({
			ok: true,
			result: { found: true, sharingRevision: revision },
		});
		expect(seen.executed).toHaveLength(1);
		expect(seen.lookups).toHaveLength(1);
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});

	test("a commit recorded from the lookup but not read back answers unknown, then committed", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let readFails = false;
		const store: ConnectorStateStore = {
			...state,
			async completeReceipt(input) {
				await state.completeReceipt(input);
				readFails = true;
			},
			async readReceipt(commandId) {
				if (readFails) {
					readFails = false;
					throw new Error("connection reset");
				}
				return state.readReceipt(commandId);
			},
		};
		const seen = wrapped(s.harness, async (tenant, command) => {
			await tenant.execute(command);
			throw new Error("connection reset after commit");
		});
		await s.restart({ state: store, sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
		expect(seen.executed).toHaveLength(1);
	});

	test("a late commit that could not be recorded is resolved on redelivery, never executed again", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let completeFails = true;
		const store: ConnectorStateStore = {
			...state,
			async completeReceipt(input) {
				if (completeFails) throw new Error("database unavailable");
				return state.completeReceipt(input);
			},
		};
		let release: () => void = () => undefined;
		const late = new Promise<void>((resolve) => {
			release = resolve;
		});
		let committed = false;
		const seen = wrapped(s.harness, async (tenant, command) => {
			await late;
			const result = await tenant.execute(command);
			committed = result.ok;
			return result;
		});
		await s.restart({ state: store, sharing: seen.sharing, commandTimeoutMs: 200 });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		release();
		await until(() => committed);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
		completeFails = false;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: true, code: "ALREADY_APPLIED" } },
		});
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
		expect(seen.executed).toHaveLength(1);
	});

	test("a pruned record leaves the outcome unknown, though the change is in place", async () => {
		const s = await start();
		const seen = wrapped(s.harness, async (tenant, command) => {
			const committed = await tenant.execute(command);
			expect(committed.ok).toBe(true);
			// Retention prunes the record (at its one-day minimum) before the outcome is read.
			s.harness.offset.ms = DAY + 1_000;
			const pruned = await s.harness.adapter.pruneSettledRecords({
				scope: { tenantId: TENANT },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 100,
			});
			s.harness.offset.ms = 0;
			expect(pruned.deleted.idempotency).toBeGreaterThanOrEqual(1);
			throw new Error("connection reset after commit");
		});
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Outcome unknown", retryable: false },
		});
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await stateOf(s.harness).readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
		// Not found is not "did not happen": the grant is there.
		expect(await s.harness.membership(DANA)).toBe("viewer");
		expect(await lookupFrame(s, frame)).toMatchObject({
			ok: true,
			result: { found: false, definitive: false },
		});
		expect(seen.executed).toHaveLength(1);
		expect(seen.lookups.length).toBeGreaterThanOrEqual(2);
	});

	test("a resource moved to another tenant leaves the outcome unknown", async () => {
		const s = await start();
		const adapter = s.harness.adapter;
		const seen = wrapped(s.harness, async (tenant, command) => {
			const committed = await tenant.execute(command);
			expect(committed.ok).toBe(true);
			const access = await adapter.readAccess({
				tenantId: TENANT,
				resourceId: PROJECT.id,
				requiredEligibleSubjects: [],
			});
			if (!access) throw new Error("the project is readable before the move");
			const moved = await adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: TENANT,
					toTenantId: OTHER_TENANT,
					resourceId: PROJECT.id,
					actor: OWNER,
					requiredEligibleSubjects: [],
					idempotencyKey: "move-after-commit",
					idempotencyFingerprint: "move-after-commit",
					occurredAt: new Date(),
					expectedResourceVersion: "v1",
					expectedSharingRevision: access.sharingRevision,
					resultingResourceVersion: "v2",
					moveResource: async (inner) => {
						const result = await inner.query(
							"UPDATE project SET workspace_id = ?, version = 'v2' WHERE workspace_id = ? AND id = ? AND version = 'v1' RETURNING 1",
							[OTHER_TENANT, TENANT, PROJECT.id],
						);
						return result.rows.length === 1 ? "applied" : "conflict";
					},
				}),
			);
			expect(moved).toBe("applied");
			throw new Error("connection reset after commit");
		});
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await stateOf(s.harness).readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
		expect(seen.executed).toHaveLength(1);
		expect(seen.lookups.length).toBeGreaterThanOrEqual(2);
	});

	test("another command recorded under the key is no proof: the outcome stays unknown", async () => {
		const s = await start();
		const seen = wrapped(s.harness, async (tenant, command) => {
			// A different command commits under this command's key.
			const other = await tenant.execute({ ...command, role: "editor" } as never);
			expect(other.ok).toBe(true);
			throw new Error("connection reset");
		});
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await stateOf(s.harness).readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
		expect(seen.executed).toHaveLength(1);
	});

	test("a Sharing tenant without lookupExecution leaves a lost outcome unknown", async () => {
		const s = await start();
		const seen = wrapped(
			s.harness,
			async (tenant, command) => {
				await tenant.execute(command);
				throw new Error("connection reset after commit");
			},
			{ lookup: false },
		);
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect(seen.executed).toHaveLength(1);
		expect(seen.lookups).toHaveLength(0);
	});

	test("a call given up on while it runs is not looked up until a redelivery", async () => {
		const s = await start();
		const seen = wrapped(s.harness, () => new Promise(() => undefined));
		await s.restart({ sharing: seen.sharing, commandTimeoutMs: 200 });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect(seen.lookups).toHaveLength(0);
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect(seen.lookups).toHaveLength(1);
		expect(seen.executed).toHaveLength(1);
	});
});
