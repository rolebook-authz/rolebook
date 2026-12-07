import { afterEach, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@rolebook/connector-protocol";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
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
