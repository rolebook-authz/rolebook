import { afterEach, describe, expect, test } from "bun:test";
import {
	generateSigningKeyPair,
	MAX_FRAME_BYTES,
	type SigningKeyPair,
} from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import {
	type ConsoleConnector,
	type ConsoleConnectorEvent,
	type ConsoleConnectorOptions,
	type ConsoleSharing,
	createConsoleConnector,
	createMemoryConnectorStateStore,
} from "../src/index.js";
import { CONSOLE, ENVIRONMENT, PRIYA, PROJECT, SERVICE_KEY, schema, TENANT } from "./fixture.js";
import { until } from "./support.js";

/** Connector paths that need a Sharing or directory answer the real fixture cannot produce. */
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
		random: () => 0.01,
		...overrides,
	});
	for (const type of ["frame_rejected", "audit", "command"] as const)
		connector.events.on(type, (event) => events.push(event));
	await connector.start();
	const hello = await cloud.nextFrame("hello", 3000);
	const peer = cloud;
	return {
		cloud: peer,
		connector,
		events,
		hello,
		result: () => peer.nextFrame("command.result", 3000),
	};
}

const explainParams = { tenantId: TENANT, subject: PRIYA, resource: PROJECT, action: "read" };
const decision = {
	allowed: true,
	code: "ALLOWED",
	permission: "project:read",
	matched: {
		effect: "allow",
		role: "project_viewer",
		permission: "project:read",
		via: { type: "team", id: "t1" },
	},
	trace: [
		{
			outcome: "matched",
			effect: "allow",
			role: "project_viewer",
			permission: "project:read",
			via: { type: "team", id: "t1" },
			details: { ruleId: "project_viewer:3", reasonCode: "MATCHED", condition: {} },
		},
	],
	traceTruncated: false,
	conditionTraceTruncated: false,
};
const explaining = (result: unknown): ConsoleSharing => ({
	inspectionEnabled: true,
	forTenant: () => ({ explain: async () => result }) as never,
});

describe("explain mapping", () => {
	test("maps the redacted envelope, rule positions and group principal", async () => {
		const s = await start({
			inspection: true,
			sharing: explaining({
				ok: true,
				code: "EXPLAINED",
				explanation: { decision, policyVersion: "console-1" },
			}),
		});
		expect(s.hello.capabilities).toContain("access.explain");
		await s.cloud.signAndSend("access.explain", { ...explainParams, field: "title" });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				allowed: true,
				reason: "ALLOWED",
				policyVersion: "console-1",
				matched: { ruleIndex: 3, via: { type: "team", id: "t1" } },
				trace: [{ ruleIndex: 3, reason: "MATCHED", via: { type: "team", id: "t1" } }],
				reasons: [],
			},
		});
	});

	test("a decision without a matched rule omits it", async () => {
		const s = await start({
			inspection: true,
			sharing: explaining({
				ok: true,
				code: "EXPLAINED",
				explanation: {
					decision: {
						...decision,
						allowed: false,
						code: "NO_MATCHING_ALLOW",
						matched: undefined,
						trace: [],
					},
				},
			}),
		});
		await s.cloud.signAndSend("access.explain", explainParams);
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: true, result: { allowed: false } });
		expect(JSON.stringify(answer)).not.toContain('matched":{');
	});

	test("an unreadable rule ID fails closed", async () => {
		const s = await start({
			inspection: true,
			sharing: explaining({
				ok: true,
				code: "EXPLAINED",
				explanation: {
					decision: {
						...decision,
						trace: [{ ...decision.trace[0], details: { ruleId: "opaque", reasonCode: "MATCHED" } }],
					},
				},
			}),
		});
		await s.cloud.signAndSend("access.explain", explainParams);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
	});

	for (const [code, expected, retryable] of [
		["NOT_FOUND_OR_DENIED", "NOT_FOUND", false],
		["TARGET_UNAVAILABLE", "NOT_FOUND", false],
		["INVALID_REQUEST", "NOT_FOUND", false],
		["RATE_LIMITED", "BUSY", true],
		["INSPECTION_DISABLED", "UNSUPPORTED_COMMAND", false],
		["INSPECTION_UNAVAILABLE", "INTERNAL", true],
	] as const)
		test(`${code} answers ${expected}`, async () => {
			const s = await start({ inspection: true, sharing: explaining({ ok: false, code }) });
			await s.cloud.signAndSend("access.explain", explainParams);
			expect(await s.result()).toMatchObject({ ok: false, error: { code: expected, retryable } });
		});
});

describe("execution outcomes the wire cannot carry", () => {
	test("a Sharing refusal the wire cannot carry is a final internal error, not a mutation result", async () => {
		const s = await start({
			sharing: {
				forTenant: () =>
					({ execute: async () => ({ ok: false, code: "POLICY_GENERATION_CHANGED" }) }) as never,
			},
		});
		await s.cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: { kind: "revokeMember", resource: PROJECT, subject: PRIYA },
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			// The one call was refused; it is never made again, so the console issues a new command.
			error: { code: "INTERNAL", retryable: false, message: "POLICY_GENERATION_CHANGED" },
		});
	});

	test("every change kind reaches Sharing with its dates revived", async () => {
		const seen: unknown[] = [];
		const s = await start({
			sharing: {
				forTenant: () =>
					({
						execute: async (command: unknown) => {
							seen.push(command);
							return { ok: true, code: "APPLIED", sharingRevision: String(seen.length) };
						},
					}) as never,
			},
		});
		const at = new Date(Date.now() + 86_400_000).toISOString();
		const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
		const changes = [
			{ kind: "grantRole", resource: PROJECT, subject: PRIYA, role: "viewer", expiresAt: at },
			{ kind: "changeRole", resource: PROJECT, subject: PRIYA, role: "editor", expiresAt: null },
			{ kind: "changeRole", resource: PROJECT, subject: PRIYA, role: "editor", expiresAt: at },
			{ kind: "transferOwnership", resource: PROJECT, to: PRIYA, formerOwnerRole: "editor" },
			{
				kind: "issueInvitation",
				resource: PROJECT,
				recipient: { type: "subject", subject: PRIYA },
				role: "viewer",
				expiresAt: at,
				membershipExpiresAt: later,
			},
			{ kind: "revokeInvitation", resource: PROJECT, invitationId: "inv_1" },
		] as const;
		let seq = 0;
		for (const change of changes) {
			await s.cloud.signAndSend("sharing.execute", { tenantId: TENANT, change }, { seq: ++seq });
			expect(await s.result()).toMatchObject({ ok: true });
		}
		expect(seen).toHaveLength(changes.length);
		expect((seen[0] as { expiresAt: Date }).expiresAt).toBeInstanceOf(Date);
		expect((seen[1] as { expiresAt: null }).expiresAt).toBeNull();
		expect((seen[4] as { membershipExpiresAt: Date }).membershipExpiresAt).toBeInstanceOf(Date);
	});
});

describe("directory", () => {
	const customer = { tenantId: TENANT, name: "Northwind", consoleEnabled: true };
	const person = { subject: PRIYA, kind: "person" as const, name: "Priya" };
	const directory = {
		listCustomers: async () => ({ items: [customer], nextCursor: null }),
		getCustomer: async ({ tenantId }: { tenantId: string }) =>
			tenantId === TENANT ? { customer } : undefined,
		searchPeople: async () => ({ items: [person] }),
		getPeople: async () => ({ items: [person] }),
		listResources: async () => ({ items: [], nextCursor: null }),
	};

	test("answers through the host directory and validates every answer", async () => {
		const s = await start({ directory, isTenantEnabled: (tenantId) => tenantId === TENANT });
		expect(s.hello.capabilities).toContain("directory");
		await s.cloud.signAndSend("directory.listCustomers", { limit: 10 });
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [customer] } });
		await s.cloud.signAndSend("directory.getCustomer", { tenantId: TENANT });
		expect(await s.result()).toMatchObject({ ok: true, result: { customer } });
		await s.cloud.signAndSend("directory.searchPeople", {
			tenantId: TENANT,
			query: "pri",
			limit: 5,
		});
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [person] } });
		await s.cloud.signAndSend("directory.getPeople", { tenantId: TENANT, subjects: [PRIYA] });
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [person] } });
		await s.cloud.signAndSend("directory.listResources", {
			tenantId: TENANT,
			type: "project",
			limit: 5,
		});
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [] } });
	});

	test("a missing customer is NOT_FOUND and a malformed answer is INTERNAL", async () => {
		const s = await start({
			directory: { ...directory, searchPeople: async () => ({ items: [{ name: 1 }] }) as never },
		});
		await s.cloud.signAndSend("directory.getCustomer", { tenantId: "ws_unknown" });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
		await s.cloud.signAndSend("directory.searchPeople", { tenantId: TENANT, query: "x", limit: 5 });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Command failed" },
		});
	});

	test("an answer of exactly the frame's byte limit is sent; one byte more is refused", async () => {
		let name = "";
		const s = await start({
			directory: { ...directory, getCustomer: async () => ({ customer: { ...customer, name } }) },
		});
		const ask = async () => {
			await s.cloud.signAndSend("directory.getCustomer", { tenantId: TENANT });
			return s.result();
		};
		const empty = await ask();
		expect(empty).toMatchObject({ ok: true });
		const room = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(empty));
		// Two UTF-8 bytes a character: the limit is on the bytes, not on the text's length.
		name = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
		const full = await ask();
		expect(full).toMatchObject({ ok: true });
		expect(Buffer.byteLength(JSON.stringify(full))).toBe(MAX_FRAME_BYTES);
		name += "x";
		expect(await ask()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", retryable: false, details: { code: "RESULT_TOO_LARGE" } },
		});
		name = "Northwind";
		expect(await ask()).toMatchObject({ ok: true });
	});

	test("more than sixteen concurrent reads answer BUSY", async () => {
		const gates: (() => void)[] = [];
		const s = await start({
			directory: {
				...directory,
				listCustomers: () =>
					new Promise((resolve) => gates.push(() => resolve({ items: [], nextCursor: null }))),
			},
		});
		for (let i = 0; i < 17; i++) await s.cloud.signAndSend("directory.listCustomers", { limit: 1 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		await until(() => gates.length === 16);
		for (const open of gates) open();
		for (let i = 0; i < 16; i++) expect(await s.result()).toMatchObject({ ok: true });
	});
});

describe("guardrails", () => {
	// The conformance suite checks the refusal only for a connector that does not offer guardrails,
	// so this pins that a connector without the `guardrails` option is one, and that its hello
	// claims no guardrails state.
	test("guardrails are not offered without the guardrails option", async () => {
		const s = await start({ authorizeAdministration: () => true });
		expect(s.hello.capabilities).not.toContain("guardrails");
		expect(s.hello).not.toHaveProperty("activeGuardrails");
		const document = { format: "rolebook.guardrails/1" as const, policies: [] };
		await s.cloud.signAndSend("guardrails.activate", {
			number: 1,
			hash: "4fa6f6c2ff1551acccbe477fe51fb69b8f6bc439abae166e525204e7a15d4868",
			document,
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", retryable: false },
		});
	});
});

describe("audit reads", () => {
	test("audit.read is not offered, and audit.list is refused without closing the connection", async () => {
		const s = await start({ authorizeAdministration: () => true, accessRead: true });
		expect(s.hello.capabilities).toContain("access.read");
		expect(s.hello.capabilities).not.toContain("audit.read");
		await s.cloud.signAndSend("audit.list", {
			tenantId: TENANT,
			resourceType: PROJECT.type,
			range: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
			order: "desc",
			limit: 100,
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", retryable: false },
		});
		expect(s.events.some((event) => event.type === "frame_rejected")).toBe(false);
	});
});

describe("policy source", () => {
	test("a code-defined policy refuses activation", async () => {
		const s = await start({ schema: { ...schema, policySource: "code" } });
		expect(s.hello.capabilities).not.toContain("policy.console");
		await s.cloud.signAndSend("policy.activate", {
			number: 1,
			hash: "0".repeat(64),
			document: { format: "rolebook.roles/1", roles: {} },
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_SOURCE_CODE" } });
	});
});

describe("frames", () => {
	test("an oversized frame is rejected", async () => {
		const s = await start({});
		(s.cloud as unknown as { socket: { send(data: string): void } }).socket.send(
			"x".repeat(1_048_577),
		);
		await until(() => s.events.some((event) => event.type === "frame_rejected"));
		expect(s.events).toContainEqual({ type: "frame_rejected", reason: "oversized" });
	});

	test("a frame only a connector sends closes the connection", async () => {
		const s = await start({});
		s.cloud.send({ type: "pong", v: 1, nonce: "x" });
		expect(await s.cloud.nextFrame("hello", 3000)).toMatchObject({ environmentId: ENVIRONMENT });
		s.cloud.send({ type: "bye", v: 1, reason: "maintenance" });
		s.cloud.send({ type: "ping", v: 1, nonce: "still-here" });
		expect(await s.cloud.nextFrame("pong", 1000)).toMatchObject({ nonce: "still-here" });
	});

	test("a second start is refused", async () => {
		const s = await start({});
		await expect(s.connector.start()).rejects.toThrow("already started");
	});
});

describe("nothing is disclosed after access is withdrawn", () => {
	test("a redelivered access.explain runs through Sharing again", async () => {
		let allowed = true;
		const calls: unknown[] = [];
		const s = await start({
			inspection: true,
			sharing: {
				inspectionEnabled: true,
				forTenant: () =>
					({
						explain: async (input: unknown) => {
							calls.push(input);
							return allowed
								? {
										ok: true,
										code: "EXPLAINED",
										explanation: { decision, policyVersion: "console-1" },
									}
								: { ok: false, code: "NOT_FOUND_OR_DENIED" };
						},
					}) as never,
			},
		});
		const frame = await s.cloud.signAndSend("access.explain", explainParams);
		expect(await s.result()).toMatchObject({ ok: true });
		// The console principal loses its inspect permission.
		allowed = false;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
		expect(calls).toHaveLength(2);
	});

	test("directory.listCustomers lists only tenants the console may see", async () => {
		const enabled = { tenantId: TENANT, name: "Northwind", consoleEnabled: true };
		const disabled = { tenantId: "tnt_gone", name: "Gone", consoleEnabled: true };
		const s = await start({
			isTenantEnabled: (tenantId) => tenantId === TENANT,
			directory: {
				listCustomers: async () => ({ items: [enabled, disabled], nextCursor: null }),
				getCustomer: async () => undefined,
				searchPeople: async () => ({ items: [], nextCursor: null }),
				getPeople: async () => ({ items: [] }),
				listResources: async () => ({ items: [], nextCursor: null }),
			},
		});
		const frame = await s.cloud.signAndSend("directory.listCustomers", { limit: 10 });
		expect(await s.result()).toMatchObject({ ok: true, result: { items: [enabled] } });
		s.cloud.resend(frame.id);
		const again = await s.result();
		expect(JSON.stringify(again)).not.toContain("tnt_gone");
	});
});

describe("ownership transfer", () => {
	test("a supplied former-owner role is passed to Sharing as given", async () => {
		const seen: unknown[] = [];
		const s = await start({
			sharing: {
				forTenant: () =>
					({
						execute: async (command: unknown) => {
							seen.push(command);
							return { ok: true, code: "APPLIED", sharingRevision: "r1" };
						},
					}) as never,
			},
		});
		await s.cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: {
				kind: "transferOwnership",
				resource: PROJECT,
				to: PRIYA,
				formerOwnerRole: "editor",
			},
		});
		await s.result();
		expect(seen[0]).toMatchObject({ kind: "transferOwnership", formerOwnerRole: "editor" });
	});

	test("an empty former-owner role is refused by the wire schema, never read as absent", async () => {
		const { commandSchemas } = await import("@rolebook/console-protocol");
		const params = {
			tenantId: TENANT,
			change: { kind: "transferOwnership", resource: PROJECT, to: PRIYA, formerOwnerRole: "" },
		};
		expect(commandSchemas["sharing.execute"].params.safeParse(params).success).toBe(false);
	});
});

describe("directory release", () => {
	const directory = (cursors: unknown[], customers: unknown[]) => ({
		listCustomers: async (params: { cursor?: string }) => {
			cursors.push(params.cursor);
			return { items: customers, nextCursor: "tnt_gone" };
		},
		getCustomer: async () => ({
			customer: { tenantId: "tnt_other", name: "Other", consoleEnabled: true },
		}),
		searchPeople: async () => ({ items: [], nextCursor: null }),
		getPeople: async () => ({ items: [] }),
		listResources: async () => ({ items: [], nextCursor: null }),
	});

	test("listCustomers never returns a cursor that names a tenant; a sealed one round-trips", async () => {
		const cursors: unknown[] = [];
		const s = await start({
			isTenantEnabled: (tenantId) => tenantId === TENANT,
			directory: directory(cursors, []) as never,
		});
		await s.cloud.signAndSend("directory.listCustomers", { limit: 10 });
		const page = (await s.result()) as unknown as { result: { nextCursor: string } };
		expect(JSON.stringify(page)).not.toContain("tnt_gone");
		await s.cloud.signAndSend("directory.listCustomers", {
			limit: 10,
			cursor: page.result.nextCursor,
		});
		await s.result();
		expect(cursors).toEqual([undefined, "tnt_gone"]);
		await s.cloud.signAndSend("directory.listCustomers", { limit: 10, cursor: "tnt_gone" });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INVALID_PARAMS" } });
	});

	test("getCustomer returns only the customer the signed request named", async () => {
		const s = await start({ directory: directory([], []) as never });
		await s.cloud.signAndSend("directory.getCustomer", { tenantId: TENANT });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
	});
});

describe("directory cursors", () => {
	test("an altered or truncated cursor is refused; listResources cursors are sealed too", async () => {
		const seen: unknown[] = [];
		const s = await start({
			directory: {
				listCustomers: async () => ({ items: [], nextCursor: "host:customers" }),
				getCustomer: async () => undefined,
				searchPeople: async () => ({ items: [] }),
				getPeople: async () => ({ items: [] }),
				listResources: async (params: { cursor?: string }) => {
					seen.push(params.cursor);
					return { items: [], nextCursor: "host:resources:tnt_gone" };
				},
			} as never,
		});
		await s.cloud.signAndSend("directory.listResources", {
			tenantId: TENANT,
			type: "project",
			limit: 5,
		});
		const page = (await s.result()) as unknown as { result: { nextCursor: string } };
		expect(JSON.stringify(page)).not.toContain("host:resources");
		const sealed = page.result.nextCursor;
		for (const cursor of [sealed.slice(0, 20), `${sealed.slice(0, -2)}AA`, `${sealed}=`]) {
			await s.cloud.signAndSend("directory.listResources", {
				tenantId: TENANT,
				type: "project",
				limit: 5,
				cursor,
			});
			expect(await s.result()).toMatchObject({ ok: false, error: { code: "INVALID_PARAMS" } });
		}
		await s.cloud.signAndSend("directory.listResources", {
			tenantId: TENANT,
			type: "project",
			limit: 5,
			cursor: sealed,
		});
		expect(await s.result()).toMatchObject({ ok: true });
		expect(seen).toEqual([undefined, "host:resources:tnt_gone"]);
	});
});

describe("cursor scope and call preparation", () => {
	test("a cursor is refused under another tenant or resource type", async () => {
		const s = await start({
			directory: {
				listCustomers: async () => ({ items: [], nextCursor: null }),
				getCustomer: async () => undefined,
				searchPeople: async () => ({ items: [] }),
				getPeople: async () => ({ items: [] }),
				listResources: async () => ({ items: [], nextCursor: "host:next" }),
			} as never,
		});
		await s.cloud.signAndSend("directory.listResources", {
			tenantId: TENANT,
			type: "project",
			limit: 5,
		});
		const page = (await s.result()) as unknown as { result: { nextCursor: string } };
		const cursor = page.result.nextCursor;
		for (const params of [
			{ tenantId: "tnt_other", type: "project" },
			{ tenantId: TENANT, type: "folder" },
		]) {
			await s.cloud.signAndSend("directory.listResources", { ...params, limit: 5, cursor });
			expect(await s.result()).toMatchObject({ ok: false, error: { code: "INVALID_PARAMS" } });
		}
	});

	test("a throw while preparing the Sharing call records the outcome unknown at once", async () => {
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const s = await start({
			state,
			sharing: {
				forTenant: () => {
					throw new Error("no tenant runtime");
				},
			} as never,
		});
		const frame = await s.cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: { kind: "grantRole", resource: PROJECT, subject: PRIYA, role: "viewer" },
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("unknown");
	});
});
