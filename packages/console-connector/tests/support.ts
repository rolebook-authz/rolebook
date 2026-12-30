import { generateSigningKeyPair, type SigningKeyPair } from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import type {
	ConsoleConnector,
	ConsoleConnectorEvent,
	ConsoleConnectorOptions,
} from "../src/index.js";
import { connectorFor, ENVIRONMENT, openHarness, SERVICE_KEY, TENANT } from "./fixture.js";

export async function scenario(
	options: {
		readonly inspection?: boolean;
		readonly refreshIntervalMs?: number;
		readonly overrides?: Partial<ConsoleConnectorOptions>;
		readonly key?: SigningKeyPair;
	} = {},
) {
	const key = options.key ?? (await generateSigningKeyPair());
	const harness = await openHarness({
		...(options.inspection ? { inspection: true } : {}),
		...(options.refreshIntervalMs === undefined
			? {}
			: { refreshIntervalMs: options.refreshIntervalMs }),
	});
	const startCloud = (port = 0) =>
		new FakeCloud().start({
			port,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
	const events: ConsoleConnectorEvent[] = [];
	const watch = (connector: ConsoleConnector) => {
		for (const type of [
			"connected",
			"disconnected",
			"halted",
			"command",
			"audit",
			"frame_rejected",
		] as const)
			connector.events.on(type, (event) => events.push(event));
		return connector;
	};
	const state = {
		harness,
		key,
		events,
		cloud: startCloud(),
		connector: undefined as unknown as ConsoleConnector,
		async restart(overrides: Partial<ConsoleConnectorOptions> = {}) {
			await state.connector.stop();
			state.connector = watch(
				connectorFor(harness, state.cloud.url, [key], { ...options.overrides, ...overrides }),
			);
			await state.connector.start();
			return state.cloud.nextFrame("hello", 3000);
		},
		async restartCloud() {
			const port = Number(new URL(state.cloud.url).port);
			await state.cloud.stop();
			state.cloud = startCloud(port);
		},
		result(timeoutMs = 3000) {
			return state.cloud.nextFrame("command.result", timeoutMs);
		},
		async dispose() {
			await state.connector.stop();
			await state.cloud.stop();
			await harness.dispose();
		},
	};
	state.connector = watch(connectorFor(harness, state.cloud.url, [key], options.overrides));
	await state.connector.start();
	await state.cloud.nextFrame("hello", 3000);
	return state;
}

export const grant = (subject: { type: string; id: string }, role = "viewer") => ({
	tenantId: TENANT,
	change: {
		kind: "grantRole" as const,
		resource: { type: "project", id: "prj_1" },
		subject,
		role,
	},
});

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
