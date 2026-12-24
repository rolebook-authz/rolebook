import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { runDecisionServer, type RunningDecisionServer } from "../src/server/index.js";
import { parseSingleResponse } from "./fixtures/sdk-response-parser.js";
import { ALICE_TOKEN, checkPath, cleanup, envelope, MEDIA, sleep } from "./helpers.js";
import fixture from "./s15-server-config.js";
import { asWire, exchange, http1, pem } from "./s15-server-wire.js";

const CONFIG = fileURLToPath(new URL("./s15-server-config.ts", import.meta.url));
const TLS = (name: string) => fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url));
const running: RunningDecisionServer[] = [];
/** The image's health probe, plain JavaScript without type declarations. */
const { effectiveListener } = (await import(
	new URL("../container/healthcheck.mjs", import.meta.url).href
)) as {
	effectiveListener(
		env: Record<string, string | undefined>,
		importConfig: () => Promise<unknown>,
	): Promise<{ tls: boolean; clientCertificates: boolean }>;
};

afterEach(async () => {
	await Promise.all(running.splice(0).map((server) => server.stop()));
	await cleanup();
});

const BODY = JSON.stringify(envelope());
const CHECK = http1(
	"POST",
	checkPath(),
	[
		["Host", "localhost"],
		["Content-Type", MEDIA],
		["Content-Length", String(Buffer.byteLength(BODY))],
		["Authorization", ALICE_TOKEN],
	],
	BODY,
);

class FakeSignals extends EventEmitter {}

function base(extra: Record<string, string | undefined> = {}) {
	return { ROLEBOOK_DECISION_SERVICE_CONFIG: CONFIG, PORT: "0", HOST: "127.0.0.1", ...extra };
}

async function run(
	env: Record<string, string | undefined>,
	options: { signals?: FakeSignals } = {},
) {
	const lines: string[] = [];
	const signals = options.signals ?? new FakeSignals();
	const server = await runDecisionServer({
		env,
		log: (line) => void lines.push(line),
		signals: signals as never,
	});
	running.push(server);
	return { server, lines, signals };
}

describe("S15 runDecisionServer", () => {
	test("loads the configuration module, serves decisions and stops on SIGTERM", async () => {
		const { server, lines, signals } = await run(base());
		expect(lines).toEqual([
			`decision-service: listening on http://127.0.0.1:${server.address.port}`,
		]);
		const response = await exchange(server.address.port, CHECK);
		expect(parseSingleResponse(asWire(response))).toMatchObject({ kind: "decision" });
		expect(signals.listenerCount("SIGTERM")).toBe(1);
		signals.emit("SIGTERM");
		await server.stop();
		expect(lines.slice(1)).toEqual([
			"decision-service: shutting down",
			"decision-service: stopped",
		]);
		expect(signals.listenerCount("SIGTERM")).toBe(0);
		expect(signals.listenerCount("SIGINT")).toBe(0);
	});

	test("TLS PEM files from the environment, with client certificates required", async () => {
		const { server, lines } = await run(
			base({
				ROLEBOOK_TLS_KEY_FILE: TLS("server.key"),
				ROLEBOOK_TLS_CERT_FILE: TLS("server.pem"),
				ROLEBOOK_TLS_CA_FILE: TLS("ca.pem"),
				ROLEBOOK_TLS_CLIENT_CERT: "require",
			}),
		);
		expect(lines[0]).toContain("https://");
		expect(lines[0]).toContain("client certificates required");
		const client = { ca: pem("ca.pem"), key: pem("client.key"), cert: pem("client.pem") };
		expect((await exchange(server.address.port, CHECK, client)).status).toBe(200);
		await expect(exchange(server.address.port, CHECK, { ca: pem("ca.pem") })).rejects.toThrow();
	});

	test("TLS without a CA file, keeping the module's minimum version", async () => {
		const lines: string[] = [];
		const server = await runDecisionServer({
			env: base({
				ROLEBOOK_TLS_KEY_FILE: TLS("server.key"),
				ROLEBOOK_TLS_CERT_FILE: TLS("server.pem"),
			}),
			importConfig: async () => ({
				default: {
					...fixture,
					server: { tls: { key: "unused", cert: "unused", minVersion: "TLSv1.3" } },
				},
			}),
			log: (line) => void lines.push(line),
			signals: new FakeSignals() as never,
		});
		running.push(server);
		expect(lines[0]).toBe(
			`decision-service: listening on https://127.0.0.1:${server.address.port}`,
		);
		expect((await exchange(server.address.port, CHECK, { ca: pem("ca.pem") })).status).toBe(200);
	});

	// Environment TLS files, the module's client settings, and whether a certificate is required.
	const REQUIRED = { ca: pem("ca.pem"), requestCert: true };
	const clientSettings: readonly [string, Record<string, string>, object, boolean][] = [
		["the module requires certificates", {}, REQUIRED, true],
		[
			"the module requires certificates, the environment names the CA",
			{ ROLEBOOK_TLS_CA_FILE: TLS("ca.pem") },
			{ ca: pem("other-ca.pem"), requestCert: true },
			true,
		],
		[
			"the environment requires certificates, the module has the CA",
			{ ROLEBOOK_TLS_CLIENT_CERT: "require" },
			{ ca: pem("ca.pem"), requestCert: false },
			true,
		],
		["neither requires certificates", {}, { ca: pem("ca.pem"), requestCert: false }, false],
	];
	for (const [name, extra, tls, required] of clientSettings)
		test(`TLS files from the environment: ${name}`, async () => {
			const lines: string[] = [];
			const env = base({
				ROLEBOOK_TLS_KEY_FILE: TLS("server.key"),
				ROLEBOOK_TLS_CERT_FILE: TLS("server.pem"),
				...extra,
			});
			const importConfig = async () => ({
				default: { ...fixture, server: { tls: { key: "unused", cert: "unused", ...tls } } },
			});
			const server = await runDecisionServer({
				env,
				importConfig,
				log: (line) => void lines.push(line),
				signals: new FakeSignals() as never,
			});
			running.push(server);
			const { port } = server.address;
			expect(lines[0]?.endsWith(", client certificates required")).toBe(required);
			const anonymous = exchange(port, CHECK, { ca: pem("ca.pem") });
			if (required) await expect(anonymous).rejects.toThrow();
			else expect((await anonymous).status).toBe(200);
			const client = { ca: pem("ca.pem"), key: pem("client.key"), cert: pem("client.pem") };
			expect((await exchange(port, CHECK, client)).status).toBe(200);
			// The image's health probe expects the listener the server opened.
			expect(await effectiveListener(env, importConfig)).toEqual({
				tls: true,
				clientCertificates: required,
			});
		});

	test("a module that requires certificates without any CA is refused", async () => {
		await expect(
			runDecisionServer({
				env: base({
					ROLEBOOK_TLS_KEY_FILE: TLS("server.key"),
					ROLEBOOK_TLS_CERT_FILE: TLS("server.pem"),
				}),
				importConfig: async () => ({
					default: {
						...fixture,
						server: { tls: { key: "unused", cert: "unused", requestCert: true } },
					},
				}),
			}),
		).rejects.toThrow("required client certificates need");
	});

	test("defaults: process signals, stdout logging and every interface", async () => {
		const write = process.stdout.write;
		const written: string[] = [];
		const capture = ((chunk: string) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		const before = process.listenerCount("SIGTERM");
		process.stdout.write = capture;
		let server: RunningDecisionServer;
		try {
			server = await runDecisionServer({
				env: { ROLEBOOK_DECISION_SERVICE_CONFIG: CONFIG, PORT: "0" },
			});
			expect(process.listenerCount("SIGTERM")).toBe(before + 1);
			await server.stop();
		} finally {
			process.stdout.write = write;
		}
		expect(written[0]).toContain(`listening on http://0.0.0.0:${server.address.port}`);
		expect(written.at(-1)).toBe("decision-service: stopped\n");
		expect(process.listenerCount("SIGTERM")).toBe(before);
	});

	test("configuration errors are refused before anything listens", async () => {
		const invalid: Record<string, string | undefined>[] = [
			{ PORT: "0" },
			base({ PORT: "70000" }),
			base({ PORT: "http" }),
			base({ ROLEBOOK_TLS_CLIENT_CERT: "optional" }),
			base({ ROLEBOOK_TLS_CLIENT_CERT: "require" }),
			base({ ROLEBOOK_TLS_CA_FILE: TLS("ca.pem") }),
			base({ ROLEBOOK_TLS_KEY_FILE: TLS("server.key") }),
			base({
				ROLEBOOK_TLS_KEY_FILE: TLS("server.key"),
				ROLEBOOK_TLS_CERT_FILE: TLS("server.pem"),
				ROLEBOOK_TLS_CLIENT_CERT: "require",
			}),
		];
		for (const env of invalid)
			await expect(runDecisionServer({ env, signals: new FakeSignals() as never })).rejects.toThrow(
				TypeError,
			);
		for (const module of [null, {}, { default: null }, { default: { server: {} } }])
			await expect(
				runDecisionServer({ env: base(), importConfig: async () => module }),
			).rejects.toThrow("default export");
	});

	test("a server option or listen failure closes the service it built", async () => {
		await expect(
			runDecisionServer({
				env: base(),
				importConfig: async () => ({ default: { ...fixture, server: { unknown: true } } }),
			}),
		).rejects.toThrow("unknown option");
		const blocker = createNetServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		const port = String((blocker.address() as AddressInfo).port);
		await expect(runDecisionServer({ env: base({ PORT: port }) })).rejects.toThrow();
		blocker.close();
		await sleep(1);
	});
});
