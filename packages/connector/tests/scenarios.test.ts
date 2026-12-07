import { afterEach, describe, expect, test } from "bun:test";
import { generateSigningKeyPair, signEnvelope } from "@rolebook/connector-protocol";
import type { ConsoleSharing } from "../src/index.js";
import {
	CONSOLE,
	DANA,
	DISABLED_TENANT,
	OTHER_TENANT,
	PRIYA,
	PROJECT,
	SERVICE_KEY,
	TENANT,
} from "./fixture.js";
import { grant, scenario, until } from "./support.js";

type Tenant = ReturnType<ConsoleSharing["forTenant"]>;
/** The application's Sharing with `execute` replaced; every other member delegates. */
function wrap(
	real: ConsoleSharing,
	execute: (tenant: Tenant) => Tenant["execute"],
): ConsoleSharing {
	return {
		inspectionEnabled: real.inspectionEnabled ?? false,
		forTenant(context) {
			const tenant = real.forTenant(context);
			return { ...tenant, execute: execute(tenant) } as Tenant;
		},
	};
}

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});
async function start(options: Parameters<typeof scenario>[0] = {}) {
	current = await scenario(options);
	return current;
}

describe("network partition", () => {
	test("reconnects with backoff while local sharing keeps working", async () => {
		const s = await start();
		await s.restartCloud();
		await until(() => s.events.some((event) => event.type === "disconnected"));
		const disconnected = s.events.find((event) => event.type === "disconnected");
		expect(disconnected).toMatchObject({ type: "disconnected" });
		expect((disconnected as { retryInMs?: number }).retryInMs).toBeGreaterThanOrEqual(0);
		// The application's own sharing does not depend on the console connection.
		const local = await s.harness.sharing
			.forTenant({ tenantId: TENANT, actor: { type: "user", id: "usr_owner" } })
			.execute({
				kind: "grantRole",
				resource: PROJECT,
				subject: DANA,
				role: "viewer",
				idempotencyKey: "local-during-partition",
			});
		expect(local).toMatchObject({ ok: true, code: "APPLIED" });
		expect(await s.cloud.nextFrame("hello", 5000)).toMatchObject({ highestAppliedSeq: 0 });
		await s.cloud.signAndSend("sharing.execute", {
			...grant(DANA),
			change: { ...grant(DANA).change, kind: "changeRole", role: "editor" },
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: true, code: "APPLIED" } },
		});
		expect(await s.harness.membership(DANA)).toBe("editor");
	});

	test("a result lost to a partition is recovered by redelivery, applied once", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		const lost = await s.result();
		await s.restartCloud();
		await s.cloud.nextFrame("hello", 5000);
		// The same envelope answers the stored result; a new envelope for the command, its receipt.
		s.cloud.send(frame);
		expect(await s.result()).toEqual(lost);
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			id: `${frame.id}.redelivered`,
			commandId: frame.commandId,
			seq: frame.seq,
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});
});

describe("replay and duplicates", () => {
	test("a replayed envelope answers the stored result without running again", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		const first = await s.result();
		expect(first).toMatchObject({ ok: true, result: { mutation: { code: "APPLIED" } } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toEqual(first);
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});

	test("a replay after a restart answers from the durable receipt", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		await s.restart();
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});

	test("concurrent duplicate deliveries apply once", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		s.cloud.resend(frame.id);
		s.cloud.resend(frame.id);
		const first = await s.result();
		expect(first).toMatchObject({ ok: true, result: { mutation: { code: "APPLIED" } } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toEqual(first);
		expect(await s.harness.auditCount("member.granted")).toBe(2);
		expect(s.connector.maxConcurrentMutations).toBe(1);
	});

	test("the same command ID under a new envelope is deduplicated by its receipt", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 5 });
		await s.result();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			id: `${frame.id}.again`,
			commandId: frame.commandId,
			seq: 5,
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
	});
});

describe("reordered delivery", () => {
	test("a lower sequence that arrives late is refused STALE and not applied", async () => {
		const s = await start();
		const promote = {
			...grant(PRIYA),
			change: { kind: "changeRole" as const, resource: PROJECT, subject: PRIYA, role: "viewer" },
		};
		await s.cloud.signAndSend("sharing.execute", promote, { seq: 2 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect(await s.harness.membership(DANA)).toBeUndefined();
		expect(await s.harness.membership(PRIYA)).toBe("viewer");
	});
});

describe("signing keys", () => {
	test("an unknown key ID is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { kid: "sk_0000000000000000" });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNKNOWN_KEY" } });
		// The answer is sent, then the connection is dropped: the peer is not the console.
		await until(() =>
			s.events.some((event) => event.type === "disconnected" && event.code === 4400),
		);
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});

	test("a revoked key is refused after the key set is rotated", async () => {
		const s = await start();
		const next = await generateSigningKeyPair();
		await s.restart({ signingKeys: [{ kid: next.kid, publicKey: next.publicKey }] });
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNKNOWN_KEY" } });
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});

	test("a known key ID with another key's signature is refused", async () => {
		const s = await start();
		const other = await generateSigningKeyPair();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		s.cloud.send(await signEnvelope({ ...frame, id: "forged", kid: s.key.kid }, other.privateKey));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BAD_SIGNATURE" } });
		// The answer is sent, then the connection is dropped: the peer is not the console.
		await until(() =>
			s.events.some((event) => event.type === "disconnected" && event.code === 4400),
		);
	});
});

describe("binding", () => {
	test("another environment is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { environmentId: "env_other" });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "WRONG_ENVIRONMENT" } });
	});

	test("a tenant the console is not enabled for is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", { ...grant(DANA), tenantId: DISABLED_TENANT });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});

	test("a resource of another tenant is not found and not changed", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", { ...grant(DANA), tenantId: OTHER_TENANT });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: false, code: "NOT_FOUND_OR_DENIED" } },
		});
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});

	test("a tenant gate that throws fails closed", async () => {
		const s = await start({
			overrides: {
				isTenantEnabled: () => {
					throw new Error("directory down");
				},
			},
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", retryable: true },
		});
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});
});

describe("expiry", () => {
	test("an expired command is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			expiresAt: new Date(Date.now() - 1).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
	});

	test("a validity window longer than any command TTL is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
	});

	test("a command issued in the future beyond the skew is refused", async () => {
		const s = await start();
		const at = Date.now() + 120_000;
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			issuedAt: new Date(at).toISOString(),
			expiresAt: new Date(at + 60_000).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "CLOCK_SKEW" } });
	});
});

describe("crash between commit and report", () => {
	test("redelivery reports the commit Sharing recorded, and the change exists once", async () => {
		const s = await start();
		const real = s.harness.sharing;
		let crash: (() => void) | undefined;
		let revision: string | undefined;
		const crashing: ConsoleSharing = wrap(real, (tenant) => async (command) => {
			const committed = await tenant.execute(command);
			expect(committed).toMatchObject({ ok: true, code: "APPLIED" });
			if (committed.ok) revision = committed.sharingRevision;
			crash?.();
			throw new Error("process died after commit");
		});
		await s.restart({ sharing: crashing });
		// The console replaces this connection, so the result of the first attempt never arrives.
		crash = () => s.cloud.close(4409);
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await until(() => s.events.some((event) => event.type === "halted"));
		await expect(s.result(300)).rejects.toThrow("Timed out");
		await s.restart({ sharing: real });
		s.cloud.resend(frame.id);
		// Sharing's idempotency record proves the commit: it is reported, and Sharing is not called
		// again (the grant is audited once beside the seed's).
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: true, code: "ALREADY_APPLIED", sharingRevision: revision } },
		});
		expect(await s.harness.membership(DANA)).toBe("viewer");
		expect(await s.harness.auditCount("member.granted")).toBe(2);
		await s.cloud.signAndSend("command.lookup", {
			tenantId: TENANT,
			commandId: frame.commandId ?? frame.id,
			resource: PROJECT,
			executeExpiresAt: frame.expiresAt,
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { found: true, sharingRevision: revision },
		});
	});

	test("an execution that throws is never reported as applied and leaves no receipt", async () => {
		const s = await start();
		const failing = wrap(s.harness.sharing, () => async () => {
			throw new Error("database unavailable");
		});
		await s.restart({ sharing: failing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Outcome unknown" },
		});
		await s.cloud.signAndSend("command.lookup", {
			tenantId: TENANT,
			commandId: frame.commandId ?? frame.id,
			resource: PROJECT,
			executeExpiresAt: frame.expiresAt,
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { found: false, definitive: false },
		});
	});
});

describe("sharing refusal", () => {
	test("a refused transaction is reported refused, never applied, and keeps its sequence", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend(
			"sharing.execute",
			grant({ type: "user", id: "usr_stranger" }),
			{ seq: 3 },
		);
		const refused = await s.result();
		expect(refused).toMatchObject({ ok: true, result: { mutation: { ok: false } } });
		expect(JSON.stringify(refused)).not.toContain("APPLIED");
		await s.cloud.signAndSend("command.lookup", {
			tenantId: TENANT,
			commandId: frame.commandId ?? frame.id,
			resource: PROJECT,
			executeExpiresAt: frame.expiresAt,
		});
		expect(await s.result()).toMatchObject({ ok: true, result: { found: false } });
		// The refused command keeps its sequence: a lower one is stale.
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 2 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect(await s.harness.membership(DANA)).toBeUndefined();
		expect(s.events).toContainEqual(
			expect.objectContaining({ type: "command", outcome: "refused" }),
		);
	});
});

describe("fail closed on the unknown", () => {
	test("an unknown frame type closes the connection and the connector reconnects", async () => {
		const s = await start();
		s.cloud.send({ type: "mystery", v: 1 } as never);
		await until(() => s.events.some((event) => event.type === "frame_rejected"));
		expect(await s.cloud.nextFrame("hello", 5000)).toMatchObject({ environmentId: "env_test" });
	});

	test("an unsupported protocol version is rejected", async () => {
		const s = await start();
		s.cloud.send({ type: "ping", v: 2, nonce: "x" } as never);
		await until(() => s.events.some((event) => event.type === "frame_rejected"));
		await expect(s.cloud.nextFrame("pong", 300)).rejects.toThrow("Timed out");
	});

	test("an unknown command name is rejected as a frame", async () => {
		const s = await start();
		const frame = await signEnvelope(
			{
				type: "command",
				v: 1,
				id: "rcmd_unknown",
				commandId: null,
				environmentId: "env_test",
				seq: 0,
				issuedAt: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 10_000).toISOString(),
				kid: s.key.kid,
				name: "people.delete" as never,
				params: {},
			},
			s.key.privateKey,
		);
		s.cloud.send(frame);
		await until(() => s.events.some((event) => event.type === "frame_rejected"));
		await expect(s.result(300)).rejects.toThrow("Timed out");
	});

	test("a command of an unadvertised capability is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend("directory.listCustomers", { limit: 10 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
		await s.cloud.signAndSend("access.describe", { tenantId: TENANT, resource: PROJECT });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
	});

	test("an authentication refusal halts reconnecting", async () => {
		const s = await start({ overrides: { serviceKey: "wrong_key" } });
		await until(() => s.events.some((event) => event.type === "halted"));
		expect(s.events.find((event) => event.type === "halted")).toEqual({
			type: "halted",
			code: 4401,
		});
	});
});

describe("inspection", () => {
	test("explain is advertised only when enabled and runs as the console with an audit record", async () => {
		const s = await start({ inspection: true, overrides: { inspection: true } });
		await s.cloud.signAndSend("access.explain", {
			tenantId: TENANT,
			subject: PRIYA,
			resource: PROJECT,
			action: "update",
		});
		const answer = await s.result();
		expect(answer).toMatchObject({
			ok: true,
			result: { allowed: true, permission: "project:update", reasons: [] },
		});
		const rows = await s.harness.executor.query("SELECT body FROM inspection_audit");
		expect(rows.rows).toHaveLength(1);
		const audit = JSON.parse(String(rows.rows[0]?.body));
		expect(audit).toMatchObject({ actor: CONSOLE, target: PRIYA, outcome: "explained" });
	});

	test("explain is not advertised without the flag", async () => {
		const s = await start({ inspection: true });
		await s.cloud.signAndSend("access.explain", {
			tenantId: TENANT,
			subject: PRIYA,
			resource: PROJECT,
			action: "update",
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
		expect(s.harness.inspections).toHaveLength(0);
	});

	test("explain is not advertised when sharing has inspection disabled", async () => {
		const s = await start({ overrides: { inspection: true } });
		await s.cloud.signAndSend("access.explain", {
			tenantId: TENANT,
			subject: PRIYA,
			resource: PROJECT,
			action: "update",
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
	});
});

describe("audit copies", () => {
	test("mapped events are delivered with their outbox IDs and acknowledged; others quarantined", async () => {
		const s = await start();
		await s.harness.seedOutbox(2);
		await s.harness.seedOutbox(1, "app.internal");
		const pending = await s.harness.outbox.inspectPending({ limit: 10 });
		const batch = await s.cloud.nextFrame("audit.batch", 5000);
		expect(batch.events.map((event) => event.id).sort()).toEqual(
			pending
				.filter((event) => event.kind === "console.member.granted")
				.map((event) => event.eventId)
				.sort(),
		);
		s.cloud.send({ type: "audit.ack", v: 1, batchId: batch.batchId });
		await until(async () => (await s.harness.outbox.inspectPending({ limit: 10 })).length === 0);
		const dead = await s.harness.outbox.inspectDeadLetters({ limit: 10 });
		expect(dead.map((entry) => entry.reason)).toEqual(["Not a console audit event"]);
	});

	test("no batch is sent while the connection is not primary", async () => {
		const s = await start();
		s.cloud.send({ type: "primary", v: 1, primary: false });
		await new Promise((resolve) => setTimeout(resolve, 50));
		await s.harness.seedOutbox(1);
		await expect(s.cloud.nextFrame("audit.batch", 1200)).rejects.toThrow("Timed out");
		s.cloud.send({ type: "primary", v: 1, primary: true });
		expect((await s.cloud.nextFrame("audit.batch", 3000)).events).toHaveLength(1);
	});
});

describe("liveness", () => {
	test("a silent console is closed after the idle timeout and the connector reconnects", async () => {
		const s = await start({ overrides: { idleTimeoutMs: 1_000 } });
		expect(await s.cloud.nextFrame("hello", 4000)).toMatchObject({ environmentId: "env_test" });
		expect(s.events).toContainEqual(expect.objectContaining({ type: "disconnected", code: 4408 }));
	});

	test("a state store failure before hello closes the connection and retries", async () => {
		let failures = 1;
		const s = await start();
		const real = s.harness;
		const { createSqlConnectorStateStore } = await import("../src/index.js");
		const store = createSqlConnectorStateStore({
			executor: real.executor,
			dialect: "sqlite",
			environmentId: "env_test",
		});
		await s.restart({
			state: {
				...store,
				async highestCommittedSeq() {
					if (failures-- > 0) throw new Error("database unavailable");
					return store.highestCommittedSeq();
				},
			},
		});
		// restart() returned on the hello of the second attempt.
		expect(failures).toBe(-1);
		expect(s.events).toContainEqual(expect.objectContaining({ type: "disconnected", code: 4503 }));
	});

	test("an unacknowledged audit batch times out and the same events are sent again", async () => {
		const s = await start();
		await s.restart({
			audit: {
				outbox: s.harness.outbox,
				toEvent: (event) => s.harness.toEvent(event),
				leaseMs: 1_000,
				pollMs: 200,
			},
		});
		await s.harness.seedOutbox(2);
		const first = await s.cloud.nextFrame("audit.batch", 3000);
		const again = await s.cloud.nextFrame("audit.batch", 5000);
		expect(again.batchId).not.toBe(first.batchId);
		expect(again.events).toEqual(first.events);
		// A late acknowledgement of the abandoned batch settles nothing.
		s.cloud.send({ type: "audit.ack", v: 1, batchId: first.batchId });
		s.cloud.send({ type: "audit.ack", v: 1, batchId: again.batchId });
		await until(async () => (await s.harness.outbox.inspectPending({ limit: 10 })).length === 0);
	});
});

describe("redaction", () => {
	test("events carry no tenant, subject, key or signature", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		const serialized = JSON.stringify(s.events);
		for (const secret of [TENANT, DANA.id, PROJECT.id, SERVICE_KEY, frame.sig, s.key.publicKey])
			expect(serialized).not.toContain(secret);
	});
});
