/**
 * Per-connection limits and in-memory caches: the pending byte bound, overload with a result still
 * running, the dedup cap and its split between reads and changes, cached reads after a tenant is
 * disabled, and the tenants `hello` reports.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	DEDUP_WINDOW_MS,
	generateSigningKeyPair,
	type SigningKeyPair,
} from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import {
	type ConsoleConnector,
	type ConsoleConnectorEvent,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
	MAX_DEDUP_ENTRIES,
	MAX_PENDING_COMMANDS,
	MAX_QUEUED_COMMANDS,
} from "../src/index.js";
import { CONSOLE, ENVIRONMENT, PRIYA, PROJECT, SERVICE_KEY, schema, TENANT } from "./fixture.js";
import { until } from "./support.js";

let cloud: FakeCloud | undefined;
let connector: ConsoleConnector | undefined;
afterEach(async () => {
	await connector?.stop();
	await cloud?.stop();
	connector = undefined;
	cloud = undefined;
});

async function start(overrides: Partial<ConsoleConnectorOptions>) {
	const key: SigningKeyPair = await generateSigningKeyPair();
	cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: key,
	});
	const events: ConsoleConnectorEvent[] = [];
	connector = createConsoleConnector({
		url: cloud.url,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		exportInvitationTokens: true,
		random: () => 0.001,
		...overrides,
	});
	for (const type of ["frame_rejected", "disconnected", "connected"] as const)
		connector.events.on(type, (event) => events.push(event));
	await connector.start();
	const hello = await cloud.nextFrame("hello", 3000);
	const peer = cloud;
	return { cloud: peer, events, hello, result: () => peer.nextFrame("command.result", 5000) };
}

const change = {
	tenantId: TENANT,
	change: { kind: "grantRole" as const, resource: PROJECT, subject: PRIYA, role: "viewer" },
};
const invite = {
	tenantId: TENANT,
	change: {
		kind: "issueInvitation" as const,
		resource: PROJECT,
		recipient: { type: "email" as const, email: "guest@northwind.example" },
		role: "viewer",
		expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
	},
};
const lookup = (commandId: string) => ({
	tenantId: TENANT,
	commandId,
	resource: PROJECT,
	executeExpiresAt: new Date(Date.now() + 60_000).toISOString(),
});

/** A Sharing whose `execute` waits for `release`, counting calls. */
function blocking(answer: () => unknown) {
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const calls: unknown[] = [];
	return {
		calls,
		release: () => release(),
		sharing: {
			forTenant: () =>
				({
					execute: async (command: unknown) => {
						calls.push(command);
						await gate;
						return answer();
					},
				}) as never,
		},
	};
}

describe("pending bound", () => {
	test("bytes: a connection over its byte bound is closed before the command count bound", async () => {
		const blocked = blocking(() => ({ ok: false, code: "FORBIDDEN" }));
		const s = await start({ sharing: blocked.sharing, maxPendingBytes: 4_096 });
		try {
			for (let seq = 1; seq <= 8; seq++)
				await s.cloud.signAndSend("sharing.execute", change, { seq });
			await until(() => s.events.some((event) => event.type === "disconnected"));
			expect(s.events).toContainEqual({ type: "frame_rejected", reason: "overloaded" });
			expect(s.events.find((event) => event.type === "disconnected")).toMatchObject({
				code: 4429,
			});
			expect(8).toBeLessThan(MAX_PENDING_COMMANDS);
		} finally {
			blocked.release();
		}
	});

	test("overload while a change runs: queued work is dropped, the result is recovered", async () => {
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing });
		const first = await s.cloud.signAndSend("sharing.execute", invite, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		for (let seq = 2; seq <= MAX_PENDING_COMMANDS + 1; seq++)
			await s.cloud.signAndSend("sharing.execute", change, { seq });
		await until(() => s.events.some((event) => event.type === "disconnected"));
		expect(s.events.find((event) => event.type === "disconnected")).toMatchObject({ code: 4429 });
		// The change finishes after its connection closed; nothing queued behind it starts.
		blocked.release();
		await s.cloud.nextFrame("hello", 5000);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(blocked.calls).toHaveLength(1);
		// The console redelivers on the new connection and gets the result, the token included.
		s.cloud.resend(first.id);
		const answer = await s.result();
		expect(answer).toMatchObject({
			ok: true,
			result: {
				mutation: { code: "APPLIED" },
				invitation: { id: "inv_1", token: "tok_secret" },
			},
		});
		// Once delivered, a duplicate no longer carries the token.
		s.cloud.resend(first.id);
		expect(JSON.stringify(await s.result())).not.toContain("tok_secret");
	});
});

describe("dedup cache", () => {
	test(`reads are capped at ${MAX_DEDUP_ENTRIES} and never evict a change inside its window`, async () => {
		const s = await start({
			sharing: {
				forTenant: () => ({ execute: async () => ({ ok: false, code: "FORBIDDEN" }) }) as never,
			},
		});
		await s.cloud.signAndSend("sharing.execute", change, { id: "rcmd_change", seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { ok: false } } });
		await s.cloud.signAndSend("command.lookup", lookup("c_first"), { id: "rcmd_read_0" });
		await s.result();
		for (let i = 1; i <= MAX_DEDUP_ENTRIES; i++) {
			await s.cloud.signAndSend("command.lookup", lookup(`c${i}`), { id: `rcmd_read_${i}` });
			await s.result();
		}
		// The oldest read was evicted: the same ID with another body is answered, not refused.
		await s.cloud.signAndSend("command.lookup", lookup("c_other"), { id: "rcmd_read_0" });
		expect(await s.result()).toMatchObject({ ok: true });
		// The refused change is still remembered: another body under its ID is a mismatch.
		await s.cloud.signAndSend(
			"sharing.execute",
			{ ...change, tenantId: "tnt_other" },
			{
				id: "rcmd_change",
				seq: 2,
			},
		);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "DUPLICATE_MISMATCH" } });
	}, 60_000);

	test("a read running again is neither evicted nor expired, and expires once it finished", async () => {
		const base = Date.now();
		let at = base;
		const signed = () => ({
			issuedAt: new Date(at).toISOString(),
			expiresAt: new Date(at + 15_000).toISOString(),
		});
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let blockedCalls = 0;
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const s = await start({
			clock: () => new Date(at),
			state: {
				...real,
				readReceipt: async (commandId) => {
					if (commandId === "c_0" && ++blockedCalls === 2) await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		const read = async (id: string, commandId: string) => {
			await s.cloud.signAndSend(
				"command.lookup",
				{ ...lookup(commandId), executeExpiresAt: new Date(base + 60_000).toISOString() },
				{ id, ...signed() },
			);
			return s.result();
		};
		const mismatch = { ok: false, error: { code: "DUPLICATE_MISMATCH" } };
		try {
			for (let i = 0; i < MAX_DEDUP_ENTRIES; i++)
				expect(await read(`rcmd_read_${i}`, `c_${i}`)).toMatchObject({ ok: true });
			s.cloud.resend("rcmd_read_0");
			await until(() => blockedCalls === 2);

			// The cache is full: a new ID takes the place of the oldest read that is not running.
			expect(await read("rcmd_fresh", "c_fresh")).toMatchObject({ ok: true });
			s.cloud.resend("rcmd_read_0");
			expect(await s.result()).toMatchObject({
				envelopeId: "rcmd_read_0",
				ok: false,
				error: { code: "BUSY", retryable: true },
			});
			expect(blockedCalls).toBe(2);
			expect(await read("rcmd_read_2", "c_other")).toMatchObject(mismatch);
			expect(await read("rcmd_read_1", "c_other")).toMatchObject({ ok: true });

			// Past the window of its first completion it is still remembered, because it still runs.
			at = base + DEDUP_WINDOW_MS + 1;
			expect(await read("rcmd_read_0", "c_other")).toMatchObject(mismatch);
			// Pruning the expired reads leaves it too.
			expect(await read("rcmd_later", "c_later")).toMatchObject({ ok: true });
			expect(await read("rcmd_read_0", "c_other")).toMatchObject(mismatch);

			release();
			expect(await s.result()).toMatchObject({ envelopeId: "rcmd_read_0", ok: true });
			// Its window counts from the end of the second run.
			at += DEDUP_WINDOW_MS;
			expect(await read("rcmd_read_0", "c_other")).toMatchObject(mismatch);
			at += 1;
			expect(await read("rcmd_read_0", "c_other")).toMatchObject({ ok: true });
			expect(blockedCalls).toBe(2);
		} finally {
			release();
		}
	}, 60_000);

	test("a cached read is not answered once its tenant is disabled", async () => {
		let enabled = true;
		const s = await start({ isTenantEnabled: () => enabled });
		const frame = await s.cloud.signAndSend("command.lookup", lookup("c1"));
		expect(await s.result()).toMatchObject({ ok: true });
		enabled = false;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});
});

describe("hello", () => {
	test("lists custom-role revisions only for tenants the console may see", async () => {
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		await state.write(
			`tenantRoles/${TENANT}`,
			JSON.stringify({ revision: 2, hash: "a".repeat(64) }),
		);
		await state.write(
			"tenantRoles/tnt_gone",
			JSON.stringify({ revision: 1, hash: "b".repeat(64) }),
		);
		await state.write("tenantRoles/tnt_err", JSON.stringify({ revision: 1, hash: "c".repeat(64) }));
		const s = await start({
			state,
			isTenantEnabled: (tenantId) => {
				if (tenantId === "tnt_err") throw new Error("gate unavailable");
				return tenantId === TENANT;
			},
		});
		expect(Object.keys(s.hello.tenantRoles)).toEqual([TENANT]);
	});
});

describe("kept results", () => {
	test("a kept invitation token is not released once its tenant is disabled", async () => {
		let enabled = true;
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing, isTenantEnabled: () => enabled });
		const first = await s.cloud.signAndSend("sharing.execute", invite, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		for (let seq = 2; seq <= MAX_PENDING_COMMANDS + 1; seq++)
			await s.cloud.signAndSend("sharing.execute", change, { seq });
		await until(() => s.events.some((event) => event.type === "disconnected"));
		blocked.release();
		await s.cloud.nextFrame("hello", 5000);
		await new Promise((resolve) => setTimeout(resolve, 100));
		enabled = false;
		s.cloud.resend(first.id);
		const refused = await s.result();
		expect(refused).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		// The token was dropped, not merely withheld.
		enabled = true;
		s.cloud.resend(first.id);
		expect(JSON.stringify(await s.result())).not.toContain("tok_secret");
	});
});

describe("change cache", () => {
	test(`a full change cache answers BUSY instead of forgetting a change inside its window`, async () => {
		const s = await start({
			sharing: {
				forTenant: () => ({ execute: async () => ({ ok: false, code: "FORBIDDEN" }) }) as never,
			},
		});
		for (let seq = 1; seq <= MAX_DEDUP_ENTRIES; seq++) {
			await s.cloud.signAndSend("sharing.execute", change, { seq });
			await s.result();
		}
		await s.cloud.signAndSend("sharing.execute", change, { seq: MAX_DEDUP_ENTRIES + 1 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
	}, 120_000);
});

describe("queued work across connections", () => {
	test("a new connection adding to a backlog left by a closed one is closed too", async () => {
		const blocked = blocking(() => ({ ok: false, code: "FORBIDDEN" }));
		const s = await start({ sharing: blocked.sharing });
		try {
			for (let seq = 1; seq <= MAX_PENDING_COMMANDS + 1; seq++)
				await s.cloud.signAndSend("sharing.execute", change, { seq });
			await until(() => s.events.filter((event) => event.type === "disconnected").length === 1);
			await s.cloud.nextFrame("hello", 5000);
			// The first connection's queue is still behind the blocked change.
			const extra = MAX_QUEUED_COMMANDS - MAX_PENDING_COMMANDS + 1;
			for (let i = 0; i < extra; i++)
				await s.cloud.signAndSend("sharing.execute", change, { seq: 1_000 + i });
			await until(() => s.events.filter((event) => event.type === "disconnected").length === 2);
			expect(extra).toBeLessThan(MAX_PENDING_COMMANDS);
		} finally {
			blocked.release();
		}
	});

	test("a duplicate delivered while its change runs gets the one result when it finishes", async () => {
		const blocked = blocking(() => ({ ok: true, code: "APPLIED", sharingRevision: "r1" }));
		const s = await start({ sharing: blocked.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", change, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		s.cloud.resend(frame.id);
		await expect(s.cloud.nextFrame("command.result", 300)).rejects.toThrow("Timed out");
		blocked.release();
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		expect(blocked.calls).toHaveLength(1);
	});
});

describe("duplicate reads", () => {
	test("a read delivered again while it runs is asked to come back, never handed that result", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const s = await start({
			state: {
				...real,
				readReceipt: async (commandId) => {
					await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		const frame = await s.cloud.signAndSend("command.lookup", lookup("c1"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		release();
		expect(await s.result()).toMatchObject({ ok: true, result: { found: false } });
	});
});

describe("kept tokens expire", () => {
	test("a kept invitation token is dropped at its signed deadline", async () => {
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing });
		const now = Date.now();
		const first = await s.cloud.signAndSend("sharing.execute", invite, {
			seq: 1,
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + 1_500).toISOString(),
		});
		await until(() => blocked.calls.length === 1);
		for (let seq = 2; seq <= MAX_PENDING_COMMANDS + 1; seq++)
			await s.cloud.signAndSend("sharing.execute", change, { seq });
		await until(() => s.events.some((event) => event.type === "disconnected"));
		blocked.release();
		await s.cloud.nextFrame("hello", 5000);
		await new Promise((resolve) => setTimeout(resolve, 1_700));
		s.cloud.resend(first.id);
		expect(JSON.stringify(await s.result())).not.toContain("tok_secret");
	});
});

describe("caches and kept tokens", () => {
	test("read BUSY bursts leave nothing behind; normal reads work afterwards", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		let blocking = true;
		const s = await start({
			state: {
				...real,
				readReceipt: async (commandId) => {
					if (blocking) await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		// Sixteen reads hold every read slot; every further read is refused BUSY.
		for (let i = 0; i < 16; i++) await s.cloud.signAndSend("command.lookup", lookup(`held${i}`));
		await new Promise((resolve) => setTimeout(resolve, 50));
		for (let i = 0; i < MAX_DEDUP_ENTRIES + 10; i++) {
			await s.cloud.signAndSend("command.lookup", lookup(`burst${i}`));
			expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		}
		blocking = false;
		release();
		for (let i = 0; i < 16; i++) await s.result();
		await s.cloud.signAndSend("command.lookup", lookup("after"));
		expect(await s.result()).toMatchObject({ ok: true, result: { found: false } });
	}, 60_000);

	test("a kept token whose deadline passes during a slow tenant check is not sent", async () => {
		let slow = false;
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({
			sharing: blocked.sharing,
			isTenantEnabled: async () => {
				if (slow) await new Promise((resolve) => setTimeout(resolve, 1_500));
				return true;
			},
		});
		const now = Date.now();
		const first = await s.cloud.signAndSend("sharing.execute", invite, {
			seq: 1,
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + 4_000).toISOString(),
		});
		await until(() => blocked.calls.length === 1);
		for (let seq = 2; seq <= MAX_PENDING_COMMANDS + 1; seq++)
			await s.cloud.signAndSend("sharing.execute", change, { seq });
		await until(() => s.events.some((event) => event.type === "disconnected"));
		blocked.release();
		await s.cloud.nextFrame("hello", 5000);
		// Redelivered before the deadline; the tenant check outlives it.
		const wait = now + 3_000 - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		slow = true;
		s.cloud.resend(first.id);
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: true, result: { mutation: { code: "APPLIED" } } });
		expect(JSON.stringify(answer)).not.toContain("tok_secret");
	}, 20_000);

	test("stop() drops a kept token", async () => {
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing });
		const first = await s.cloud.signAndSend("sharing.execute", invite, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		for (let seq = 2; seq <= MAX_PENDING_COMMANDS + 1; seq++)
			await s.cloud.signAndSend("sharing.execute", change, { seq });
		await until(() => s.events.some((event) => event.type === "disconnected"));
		blocked.release();
		await s.cloud.nextFrame("hello", 5000);
		await new Promise((resolve) => setTimeout(resolve, 100));
		await connector?.stop();
		await connector?.start();
		await s.cloud.nextFrame("hello", 5000);
		s.cloud.resend(first.id);
		expect(JSON.stringify(await s.result())).not.toContain("tok_secret");
	});

	test("an in-flight read is not handed to a delivery after access was withdrawn", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let enabled = true;
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const s = await start({
			isTenantEnabled: () => enabled,
			state: {
				...real,
				readReceipt: async (commandId) => {
					await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		const frame = await s.cloud.signAndSend("command.lookup", lookup("c1"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		enabled = false;
		s.cloud.close(1006);
		await s.cloud.nextFrame("hello", 5000);
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		release();
		// The original finishes after access was withdrawn: its result is not released either.
		await expect(s.cloud.nextFrame("command.result", 500)).rejects.toThrow("Timed out");
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});
});

describe("a token produced after its deadline", () => {
	test("is not sent even on the first delivery", async () => {
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing });
		const now = Date.now();
		await s.cloud.signAndSend("sharing.execute", invite, {
			seq: 1,
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + 1_000).toISOString(),
		});
		await until(() => blocked.calls.length === 1);
		await new Promise((resolve) => setTimeout(resolve, 1_300));
		blocked.release();
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: true, result: { mutation: { code: "APPLIED" } } });
		expect(JSON.stringify(answer)).not.toContain("tok_secret");
	});
});

describe("release points", () => {
	test("a read refused BUSY leaves nothing remembered under its envelope ID", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		let blocking = true;
		const s = await start({
			state: {
				...real,
				readReceipt: async (commandId) => {
					if (blocking) await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		for (let i = 0; i < 16; i++) await s.cloud.signAndSend("command.lookup", lookup(`held${i}`));
		await new Promise((resolve) => setTimeout(resolve, 50));
		await s.cloud.signAndSend("command.lookup", lookup("first"), { id: "rcmd_refused" });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		blocking = false;
		release();
		for (let i = 0; i < 16; i++) await s.result();
		// Another body under the refused envelope ID is a fresh command, not a mismatch.
		await s.cloud.signAndSend("command.lookup", lookup("second"), { id: "rcmd_refused" });
		expect(await s.result()).toMatchObject({ ok: true });
	});

	test("a read whose tenant is disabled while it runs is not released", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let enabled = true;
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const s = await start({
			isTenantEnabled: () => enabled,
			state: {
				...real,
				readReceipt: async (commandId) => {
					await gate;
					return real.readReceipt(commandId);
				},
			},
		});
		await s.cloud.signAndSend("command.lookup", lookup("c1"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		enabled = false;
		release();
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});
});

describe("the first release of a token", () => {
	test("passes the tenant check: a tenant disabled while Sharing ran gets no token", async () => {
		let enabled = true;
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing, isTenantEnabled: () => enabled });
		await s.cloud.signAndSend("sharing.execute", invite, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		enabled = false;
		blocked.release();
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		expect(JSON.stringify(answer)).not.toContain("tok_secret");
	});

	test("is bound to the earlier of the delivery's and the admission's expiry", async () => {
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const { sha256 } = await import("../src/commands.js");
		const payloadHash = sha256({ name: "sharing.execute", params: invite });
		await state.admitCommand({
			tenantId: TENANT,
			commandId: "cmd_inv",
			seq: 1,
			payloadHash,
			resourceType: PROJECT.type,
			resourceId: PROJECT.id,
			expiresAt: Date.now() + 1_000,
		});
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({ sharing: blocked.sharing, state });
		await s.cloud.signAndSend("sharing.execute", invite, { commandId: "cmd_inv", seq: 1 });
		await until(() => blocked.calls.length === 1);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		blocked.release();
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: true, result: { mutation: { code: "APPLIED" } } });
		expect(JSON.stringify(answer)).not.toContain("tok_secret");
	});
});

describe("release gates", () => {
	test("a change's first result is not released once its tenant was disabled meanwhile", async () => {
		let enabled = true;
		const blocked = blocking(() => ({ ok: true, code: "APPLIED", sharingRevision: "r1" }));
		const s = await start({ sharing: blocked.sharing, isTenantEnabled: () => enabled });
		await s.cloud.signAndSend("sharing.execute", change, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		enabled = false;
		blocked.release();
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});

	test("a fresh envelope for a committed change passes the gate at release", async () => {
		let enabled = true;
		const real = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		let hold: Promise<void> | undefined;
		const s = await start({
			isTenantEnabled: () => enabled,
			sharing: {
				forTenant: () =>
					({
						execute: async () => ({ ok: true, code: "APPLIED", sharingRevision: "r1" }),
					}) as never,
			},
			state: {
				...real,
				readReceipt: async (commandId) => {
					if (hold) await hold;
					return real.readReceipt(commandId);
				},
			},
		});
		await s.cloud.signAndSend("sharing.execute", change, { commandId: "cmd_c", seq: 1 });
		expect(await s.result()).toMatchObject({ ok: true });
		let release: () => void = () => undefined;
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		await s.cloud.signAndSend("sharing.execute", change, { commandId: "cmd_c", seq: 1 });
		await new Promise((resolve) => setTimeout(resolve, 50));
		enabled = false;
		release();
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
	});

	test("a failing (not refusing) check on a token's first release keeps the token", async () => {
		let failing = false;
		const blocked = blocking(() => ({
			ok: true,
			code: "APPLIED",
			sharingRevision: "r1",
			invitation: { id: "inv_1", token: "tok_secret" },
		}));
		const s = await start({
			sharing: blocked.sharing,
			isTenantEnabled: () => {
				if (failing) throw new Error("gate unavailable");
				return true;
			},
		});
		const first = await s.cloud.signAndSend("sharing.execute", invite, { seq: 1 });
		await until(() => blocked.calls.length === 1);
		failing = true;
		blocked.release();
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: false, error: { code: "INTERNAL", retryable: true } });
		expect(JSON.stringify(answer)).not.toContain("tok_secret");
		failing = false;
		s.cloud.resend(first.id);
		expect(JSON.stringify(await s.result())).toContain("tok_secret");
	});

	test("hello lists a tenant only if it is still allowed after the other reads finished", async () => {
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		await state.write(
			`tenantRoles/${TENANT}`,
			JSON.stringify({ revision: 1, hash: "a".repeat(64) }),
		);
		let enabled = true;
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const key = await generateSigningKeyPair();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
		connector = createConsoleConnector({
			url: cloud.url,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
			sharing: { forTenant: () => ({}) as never },
			consolePrincipal: CONSOLE,
			isTenantEnabled: () => enabled,
			schema,
			state: {
				...state,
				highestCommittedSeq: async () => {
					await held;
					return state.highestCommittedSeq();
				},
			},
			random: () => 0.001,
		});
		void connector.start();
		await new Promise((resolve) => setTimeout(resolve, 100));
		enabled = false;
		release();
		const hello = await cloud.nextFrame("hello", 3000);
		expect(Object.keys(hello.tenantRoles)).toEqual([]);
	});

	test("hello and listCustomers drop a tenant disabled between the first check and the re-check", async () => {
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		await state.write(
			"tenantRoles/constructor",
			JSON.stringify({ revision: 1, hash: "a".repeat(64) }),
		);
		const asked = new Map<string, number>();
		const s = await start({
			state,
			// Each tenant passes its first check and fails the second.
			isTenantEnabled: (tenantId) => {
				const n = (asked.get(tenantId) ?? 0) + 1;
				asked.set(tenantId, n);
				return n % 2 === 1;
			},
			directory: {
				listCustomers: async () => ({
					items: [{ tenantId: "constructor", name: "C", consoleEnabled: true }],
					nextCursor: null,
				}),
				getCustomer: async () => undefined,
				searchPeople: async () => ({ items: [] }),
				getPeople: async () => ({ items: [] }),
				listResources: async () => ({ items: [], nextCursor: null }),
			} as never,
		});
		expect(Object.keys(s.hello.tenantRoles)).toEqual([]);
		await s.cloud.signAndSend("directory.listCustomers", { limit: 10 });
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [] } });
	});
});
