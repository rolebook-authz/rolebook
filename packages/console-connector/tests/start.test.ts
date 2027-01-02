import { afterEach, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import type { ConsoleConnectorOptions } from "../src/index.js";
import {
	createMemoryConnectorStateStore,
	type StartConsoleConnectorOptions,
	startConsoleConnector,
} from "../src/index.js";

const built: string[] = [];

const schema = {
	app: { name: "Server" },
	policySource: "code" as const,
	tenantLabel: { singular: "Workspace", plural: "Workspaces" },
	policyResources: {},
	resourceTypes: [],
	subjectTypes: [],
	facts: [],
};

function base(env: Record<string, string | undefined>): StartConsoleConnectorOptions {
	return {
		env,
		sharing: {
			forTenant() {
				throw new Error("not used");
			},
		},
		consolePrincipal: { type: "service", id: "rolebook-console" },
		isTenantEnabled: () => false,
		schema,
		state: (environmentId) => {
			built.push(environmentId);
			return createMemoryConnectorStateStore({ environmentId });
		},
		random: () => 0.01,
	};
}

let cloud: FakeCloud | undefined;
afterEach(async () => {
	await cloud?.stop();
	cloud = undefined;
	built.length = 0;
});

test("does nothing when no connector setting is present, and builds no state store", () => {
	expect(startConsoleConnector(base({}))).toBeUndefined();
	expect(startConsoleConnector(base({ ROLEBOOK_CONSOLE_URL: "" }))).toBeUndefined();
	// A store built from an empty environment ID would throw; it is never built when disabled.
	expect(built).toEqual([]);
});

test("reads only env until the settings enable the connector", () => {
	const options = (env: Record<string, string>) => ({
		...base(env),
		get state(): StartConsoleConnectorOptions["state"] {
			throw new Error("state read before configuration");
		},
	});
	expect(startConsoleConnector(options({}))).toBeUndefined();
	expect(() => startConsoleConnector(options({ ROLEBOOK_SERVICE_KEY: "key" }))).toThrow(
		"Incomplete Rolebook Console configuration",
	);
});

test("a malformed first reading cannot be replaced before validation", async () => {
	const key = await generateSigningKeyPair();
	let reads = 0;
	const options = base({
		ROLEBOOK_CONSOLE_URL: "wss://console.example",
		get ROLEBOOK_ENVIRONMENT_ID() {
			return ++reads === 1 ? "invalid id" : "env_other";
		},
		ROLEBOOK_SERVICE_KEY: "key",
		ROLEBOOK_SIGNING_KEYS: key.publicKey,
	});
	expect(() =>
		startConsoleConnector({
			...options,
			state() {
				throw new Error("state factory called");
			},
		}),
	).toThrow("Invalid ROLEBOOK_ENVIRONMENT_ID");
	expect(reads).toBe(1);
});

test("refuses a state option that is not a factory", async () => {
	const key = await generateSigningKeyPair();
	const options = {
		...base({
			ROLEBOOK_CONSOLE_URL: "wss://console.example",
			ROLEBOOK_ENVIRONMENT_ID: "env_server",
			ROLEBOOK_SERVICE_KEY: "rbsk_server_key",
			ROLEBOOK_SIGNING_KEYS: key.publicKey,
		}),
		state: createMemoryConnectorStateStore({ environmentId: "env_server" }) as never,
	};
	expect(() => startConsoleConnector(options)).toThrow("Invalid state");
});

test("refuses to start on a partial configuration, naming only the missing variables", () => {
	const serviceKey = "rbsk_partial_secret_value";
	let message = "";
	try {
		startConsoleConnector(
			base({ ROLEBOOK_CONSOLE_URL: "wss://console.example", ROLEBOOK_SERVICE_KEY: serviceKey }),
		);
	} catch (error) {
		message = (error as Error).message;
	}
	expect(message).toBe(
		"Incomplete Rolebook Console configuration: missing ROLEBOOK_ENVIRONMENT_ID, ROLEBOOK_SIGNING_KEYS",
	);
	expect(message).not.toContain(serviceKey);
});

test("refuses to start on a malformed setting", async () => {
	const key = await generateSigningKeyPair();
	const complete = {
		ROLEBOOK_CONSOLE_URL: "wss://console.example/v1/connector",
		ROLEBOOK_ENVIRONMENT_ID: "env_prod",
		ROLEBOOK_SERVICE_KEY: "rbsk_value",
		ROLEBOOK_SIGNING_KEYS: key.publicKey,
	};
	for (const [name, value] of [
		["ROLEBOOK_CONSOLE_URL", "http://console.example"],
		["ROLEBOOK_CONSOLE_URL", "ws://console.example"],
		["ROLEBOOK_ENVIRONMENT_ID", "env with space"],
		["ROLEBOOK_SERVICE_KEY", "has space"],
		["ROLEBOOK_SIGNING_KEYS", "not-a-key"],
		["ROLEBOOK_SIGNING_KEYS", `sk_0000000000000000:${key.publicKey}`],
	] as const)
		expect(() => startConsoleConnector(base({ ...complete, [name]: value }))).toThrow(name);
});

test("starts the connector when all four settings are present", async () => {
	const key = await generateSigningKeyPair();
	cloud = new FakeCloud().start({
		port: 0,
		environmentId: "env_server",
		serviceKey: "rbsk_server_key",
		signingKey: key,
	});
	const connector = startConsoleConnector(
		base({
			ROLEBOOK_CONSOLE_URL: cloud.url,
			ROLEBOOK_ENVIRONMENT_ID: "env_server",
			ROLEBOOK_SERVICE_KEY: "rbsk_server_key",
			ROLEBOOK_SIGNING_KEYS: `${key.kid}:${key.publicKey}`,
		}),
	);
	expect(connector).toBeDefined();
	expect(built).toEqual(["env_server"]);
	try {
		const hello = await cloud.nextFrame("hello", 3000);
		expect(hello).toMatchObject({ environmentId: "env_server", signingKids: [key.kid] });
		expect(hello.capabilities).not.toContain("policy.console");
	} finally {
		await connector?.stop();
	}
});

test.each(["own", "not enumerable", "inherited"])(
	"reads each option once, as createConsoleConnector does, when it is %s",
	async (place) => {
		const key = await generateSigningKeyPair();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: "env_server",
			serviceKey: "rbsk_server_key",
			signingKey: key,
		});
		const env = {
			ROLEBOOK_CONSOLE_URL: cloud.url,
			ROLEBOOK_ENVIRONMENT_ID: "env_server",
			ROLEBOOK_SERVICE_KEY: "rbsk_server_key",
			ROLEBOOK_SIGNING_KEYS: `${key.kid}:${key.publicKey}`,
		};
		// Every option by name; the type refuses a list that misses one.
		const passed: Record<
			Exclude<
				keyof ConsoleConnectorOptions,
				"url" | "environmentId" | "serviceKey" | "signingKeys" | "state"
			>,
			unknown
		> = {
			...base(env),
			directory: undefined,
			inspection: false,
			audit: undefined,
			auditRead: undefined,
			enableDecisionEvents: false,
			guardrails: undefined,
			authorizeAdministration: () => true,
			exportInvitationTokens: false,
			accessRead: false,
			readDetails: false,
			policyPreview: false,
			previewSample: () => [],
			delegatedGrants: undefined,
			connector: { name: "app", version: "2" },
			instanceId: "instance_by_name",
			clock: () => new Date(),
			random: () => 0.01,
			WebSocket,
			idleTimeoutMs: 5_000,
			commandTimeoutMs: 200,
			maxPendingBytes: 2_048,
		};
		const reads: Record<string, number> = {};
		const holder: object = Object.defineProperties(
			{},
			Object.fromEntries(
				Object.entries(passed).map(([name, value]) => [
					name,
					{
						enumerable: place === "own",
						get: () => {
							reads[name] = (reads[name] ?? 0) + 1;
							return value;
						},
					},
				]),
			),
		);
		const options = (
			place === "inherited" ? Object.create(holder) : holder
		) as StartConsoleConnectorOptions;
		const connector = startConsoleConnector(options);
		try {
			expect(reads).toEqual(Object.fromEntries(Object.keys(passed).map((name) => [name, 1])));
			expect(built).toEqual(["env_server"]);
			const hello = await cloud.nextFrame("hello", 3000);
			expect(hello).toMatchObject({
				connector: { name: "app", version: "2" },
				instanceId: "instance_by_name",
			});
		} finally {
			await connector?.stop();
		}
	},
);

test("an unreachable console does not fail startup", async () => {
	const key = await generateSigningKeyPair();
	const connector = startConsoleConnector({
		...base({
			ROLEBOOK_CONSOLE_URL: "ws://127.0.0.1:9/v1/connector",
			ROLEBOOK_ENVIRONMENT_ID: "env_server",
			ROLEBOOK_SERVICE_KEY: "rbsk_server_key",
			ROLEBOOK_SIGNING_KEYS: key.publicKey,
		}),
	});
	expect(connector).toBeDefined();
	await connector?.stop();
});

test("reads process.env by default", () => {
	const saved = process.env.ROLEBOOK_CONSOLE_URL;
	process.env.ROLEBOOK_CONSOLE_URL = "wss://console.example";
	try {
		const { env: _env, ...options } = base({});
		expect(() => startConsoleConnector(options)).toThrow(
			"Incomplete Rolebook Console configuration",
		);
	} finally {
		if (saved === undefined) delete process.env.ROLEBOOK_CONSOLE_URL;
		else process.env.ROLEBOOK_CONSOLE_URL = saved;
	}
});
