import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { Server as NetServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { DecisionService } from "../src/index.js";
import { createDecisionServer, type DecisionServer } from "../src/server/index.js";
import { startupFailureLine } from "../src/server/main.js";
import { MAX_HEADER_FIELDS, readRawHeaders, spoofable } from "../src/server/request.js";
import { maxPipelined } from "../src/server/server.js";
import { parseSingleResponse } from "./fixtures/sdk-response-parser.js";
import {
	ALICE_TOKEN,
	checkPath,
	cleanup,
	deferred,
	envelope,
	MEDIA,
	setup,
	sleep,
	until,
} from "./helpers.js";
import { asWire, exchange, http1, RawClient, type RawResponse } from "./s15-server-wire.js";

const servers: DecisionServer[] = [];

afterEach(async () => {
	await Promise.all([...servers.splice(0).map((server) => server.close()), cleanup()]);
});

type Options = Omit<Parameters<typeof createDecisionServer>[0], "service">;

async function start(
	service: DecisionService,
	options: Options = {},
): Promise<{ server: DecisionServer; port: number }> {
	const server = createDecisionServer({ service, ...options });
	servers.push(server);
	const address = await server.listen({ port: 0, host: "127.0.0.1" });
	return { server, port: address.port };
}

const BODY = JSON.stringify(envelope());
const PROXY = "x-forwarded-client-cert";
type Field = readonly [string, string];

/** A check request with exactly `total` header field lines; `tail` fields come last. */
function checkWithFields(total: number, tail: readonly Field[] = []): string {
	const head: Field[] = [
		["Host", "decision.test"],
		["Content-Type", MEDIA],
		["Content-Length", String(Buffer.byteLength(BODY))],
		["Authorization", ALICE_TOKEN],
	];
	const fillers = total - head.length - tail.length;
	const filler: Field[] = Array.from({ length: fillers }, (_, index) => [`X-F${index}`, "v"]);
	const request = http1("POST", checkPath(), [...head, ...filler, ...tail], BODY);
	// Every case stays well inside the 16 KiB header block cap.
	expect(Buffer.byteLength(request)).toBeLessThan(8 * 1024);
	return request;
}

function single(response: RawResponse) {
	return parseSingleResponse(asWire(response));
}

describe("S15 server: header field count", () => {
	test("no truncation: a repeat past field 128 is refused 431, never silently dropped", async () => {
		const built = setup();
		const { port } = await start(built.service, {
			proxyClientCertificate: {
				header: PROXY,
				trustedProxyAddresses: ["10.0.0.1"],
				decode: () => undefined,
			},
		});
		// 150 fields; the repeated Authorization (or proxy field) sits at position 130 and later.
		const repeats: Field[][] = [
			[["Authorization", "Bearer mallory-token"]],
			[
				[PROXY, "a"],
				[PROXY, "b"],
			],
			[["ssl-client-cert", "forged"]],
		];
		for (const tail of repeats) {
			const fields = 150;
			const request = checkWithFields(fields, [
				...tail,
				...fillerAfter(fields - 130 - tail.length),
			]);
			const response = await exchange(port, request);
			expect(response.status).toBe(431);
			expect(response.headers.get("connection")).toBe("close");
			expect(response.headers.get("cache-control")).toBe("no-store");
		}
		const over = await exchange(port, checkWithFields(MAX_HEADER_FIELDS + 1));
		expect(over.status).toBe(431);
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("at exactly 128 fields every field is read: a repeat in the last field is refused", async () => {
		const built = setup();
		const { port } = await start(built.service, {
			proxyClientCertificate: {
				header: PROXY,
				trustedProxyAddresses: ["10.0.0.1"],
				decode: () => undefined,
			},
		});
		const ok = await exchange(port, checkWithFields(MAX_HEADER_FIELDS));
		expect(ok.status).toBe(200);
		const auth = await exchange(
			port,
			checkWithFields(MAX_HEADER_FIELDS, [["Authorization", "Bearer mallory-token"]]),
		);
		expect(auth.status).toBe(401);
		expect(single(auth)).toMatchObject({ error: "unauthenticated" });
		const proxy = await exchange(
			port,
			checkWithFields(MAX_HEADER_FIELDS, [
				[PROXY, "a"],
				[PROXY, "b"],
			]),
		);
		expect(proxy.status).toBe(400);
		expect(single(proxy)).toMatchObject({ error: "malformed_input" });
		expect(built.verifier.calls).toHaveLength(1);
	});

	test("unit: the count is checked before any other header rule", () => {
		const fields = (count: number) =>
			Array.from({ length: count }, (_, index) => [`x-f${index}`, "v"]).flat();
		expect(readRawHeaders(fields(MAX_HEADER_FIELDS), undefined).kind).toBe("ok");
		expect(
			readRawHeaders(
				[...fields(MAX_HEADER_FIELDS), "authorization", "a", "authorization", "b"],
				undefined,
			),
		).toEqual({ kind: "too_many_fields" });
	});
});

function fillerAfter(count: number): Field[] {
	return Array.from({ length: count }, (_, index) => [`X-T${index}`, "v"]);
}

// `s15-server-node.test.ts` runs both limits against Node's HTTP server, which pipelines.
describe("S15 server: unread answers and pipelined requests", () => {
	test("wire bytes still count against the cap after the reader cancels", async () => {
		const { service } = setup();
		const cancelled = deferred<undefined>();
		const release = deferred<Response>();
		const { port } = await start(
			{
				...service,
				decisionTelemetryMetrics: service.decisionTelemetryMetrics,
				close: () => service.close(),
				async fetch(request) {
					await request.body?.cancel();
					cancelled.resolve(undefined);
					return release.promise;
				},
			},
			{ maxBodyBytes: 4 },
		);
		const client = await RawClient.connect(port);
		try {
			client.write(
				http1(
					"POST",
					checkPath(),
					[
						["Host", "decision.test"],
						["Transfer-Encoding", "chunked"],
					],
					"2\r\nab\r\n",
				),
			);
			await cancelled.promise;
			client.write("3\r\ncde\r\n0\r\n\r\n");
			expect((await client.next()).status).toBe(413);
		} finally {
			release.resolve(new Response());
			client.destroy();
		}
	});

	test("an answer nobody reads closes its connection at the request deadline", async () => {
		const built = setup();
		const large = new Uint8Array(32 * 1024 * 1024);
		const service: DecisionService = {
			...built.service,
			decisionTelemetryMetrics: built.service.decisionTelemetryMetrics,
			fetch: async () => new Response(large),
			close: () => built.service.close(),
		};
		const events: number[] = [];
		const { port } = await start(service, {
			requestDeadlineMs: 150,
			maxInFlight: 1,
			observe: (event) => void events.push(event.durationMs),
		});
		const client = await RawClient.connect(port);
		client.socket.pause();
		client.write(checkWithFields(4));
		await until(() => events.length === 1);
		expect(events[0]).toBeGreaterThanOrEqual(100);
		client.destroy();
	});

	test("unit: one connection never gets more than a quarter of the slots, or 8", () => {
		expect([1, 4, 8, 16, 31, 32, 64, 1000].map(maxPipelined)).toEqual([2, 2, 2, 4, 7, 8, 8, 8]);
	});
});

describe("S15 server: spoofable ssl-client- fields", () => {
	test("every ssl-client- field is stripped before the service sees the request", async () => {
		for (const name of [
			"ssl-client-cert",
			"ssl-client-verify",
			"ssl-client-s-dn",
			"ssl-client-i-dn",
		])
			expect(spoofable(name)).toBe(true);
		expect(spoofable("ssl-session")).toBe(false);
		const built = setup();
		const seen: Request[] = [];
		const service: DecisionService = {
			...built.service,
			decisionTelemetryMetrics: built.service.decisionTelemetryMetrics,
			fetch: (request, transport) => {
				seen.push(request);
				return built.service.fetch(request, transport);
			},
			close: () => built.service.close(),
		};
		const { port } = await start(service);
		const response = await exchange(
			port,
			checkWithFields(8, [
				["SSL-Client-S-DN", "CN=admin"],
				["ssl-client-fingerprint", "00"],
			]),
		);
		expect(response.status).toBe(200);
		const names = [...(seen[0] as Request).headers.keys()];
		expect(names.some((name) => name.startsWith("ssl-client-"))).toBe(false);
		expect(names).toContain("x-f0");
	});
});

test("close in the same turn as listen leaves the port free", async () => {
	const server = createDecisionServer({ service: setup().service });
	const started = server.listen({ port: 0, host: "127.0.0.1" });
	await server.close();
	const { port, address } = await started;
	const probe = new NetServer();
	try {
		await new Promise<void>((resolve, reject) => {
			probe.once("error", reject);
			probe.listen(port, address, resolve);
		});
	} finally {
		probe.close();
	}
});

test("a synchronous startup failure rejects listen and still allows shutdown", async () => {
	const server = createDecisionServer({ service: setup().service });
	const started = server.listen({
		get port(): number {
			throw new Error("invalid port");
		},
	});
	await server.close();
	await expect(started).rejects.toThrow("invalid port");
});

describe("S15 server: listener errors after listen", () => {
	test("an error emitted on the listener is counted and does not crash the process", async () => {
		const listeners: NetServer[] = [];
		const listen = NetServer.prototype.listen;
		NetServer.prototype.listen = function (this: NetServer, ...args: unknown[]) {
			listeners.push(this);
			return Reflect.apply(listen, this, args) as NetServer;
		} as typeof listen;
		let port: number;
		try {
			({ port } = await start(setup().service, { metrics: { prometheus: true } }));
		} finally {
			NetServer.prototype.listen = listen;
		}
		const listener = listeners[0] as NetServer;
		expect(listener.listenerCount("error")).toBe(1);
		listener.emit(
			"error",
			Object.assign(new Error("accept failed: secret-detail"), { code: "EMFILE" }),
		);
		listener.emit("error", new Error("again"));
		const metrics = await exchange(port, http1("GET", "/metrics", [["Host", "a"]]));
		expect(metrics.body).toContain("rolebook_decision_server_listener_errors_total 2");
		expect(metrics.body).not.toContain("secret-detail");
		expect((await exchange(port, http1("GET", "/healthz", [["Host", "a"]]))).status).toBe(200);
	});
});

describe("S15 server: /readyz coalescing and timeout", () => {
	const readyz = (port: number) => exchange(port, http1("GET", "/readyz", [["Host", "a"]]));

	test("a hung readiness callback answers 503 after readinessTimeoutMs", async () => {
		let calls = 0;
		const { port } = await start(setup().service, {
			readinessTimeoutMs: 40,
			readiness: () => {
				calls++;
				return new Promise<boolean>(() => undefined);
			},
		});
		const started = Date.now();
		const response = await readyz(port);
		expect(response.status).toBe(503);
		expect(response.body).toBe("not ready\n");
		expect(Date.now() - started).toBeLessThan(2000);
		// The hung invocation is still in flight, so a new caller joins it rather than calling again.
		expect((await readyz(port)).status).toBe(503);
		expect(calls).toBe(1);
	});

	test("settlement answers only live waiters after timeouts and a disconnect", async () => {
		const gate = deferred<boolean>();
		const readinessTimeoutMs = 100;
		let calls = 0;
		const { port } = await start(setup().service, {
			readinessTimeoutMs,
			readiness: () => {
				calls++;
				return gate.promise;
			},
		});
		const set = spyOn(globalThis, "setTimeout");
		const clear = spyOn(globalThis, "clearTimeout");
		// Each answer clears its own timer, even if its promise was already resolved.
		const timers = () =>
			set.mock.calls.flatMap((args, index) =>
				args[1] === readinessTimeoutMs ? [set.mock.results[index]?.value] : [],
			);
		const clears = (timer: unknown) => clear.mock.calls.filter(([id]) => id === timer).length;
		try {
			for (let i = 0; i < 3; i++) expect((await readyz(port)).status).toBe(503);
			const client = await RawClient.connect(port);
			client.write(http1("GET", "/readyz", [["Host", "a"]]));
			await until(() => timers().length === 4);
			client.destroy();
			await until(() => clears(timers()[3]) === 1);
			const active = readyz(port);
			await until(() => timers().length === 5);
			gate.resolve(true);
			expect((await active).status).toBe(200);
			expect(calls).toBe(1);
			expect(timers().map(clears)).toEqual([1, 1, 1, 1, 1]);
		} finally {
			set.mockRestore();
			clear.mockRestore();
		}
	});

	test("concurrent /readyz requests share one callback invocation", async () => {
		const gate = deferred<boolean>();
		let calls = 0;
		const { port } = await start(setup().service, {
			readiness: () => {
				calls++;
				return gate.promise;
			},
		});
		const pending = Array.from({ length: 8 }, () => readyz(port));
		await until(() => calls > 0);
		await sleep(30);
		expect(calls).toBe(1);
		gate.resolve(true);
		const answers = await Promise.all(pending);
		expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(200));
		// A check after the previous one settled invokes the callback again.
		expect((await readyz(port)).status).toBe(200);
		expect(calls).toBe(2);
	});

	test("shutdown answers a waiting /readyz 503 and waits for the callback to settle", async () => {
		const gate = deferred<boolean>();
		let calls = 0;
		const built = setup();
		const { server, port } = await start(built.service, {
			readinessTimeoutMs: 10_000,
			readiness: () => {
				calls++;
				return gate.promise;
			},
		});
		const client = await RawClient.connect(port);
		client.write(http1("GET", "/readyz", [["Host", "a"]]));
		await until(() => calls === 1);
		let closed = false;
		const closing = server.close().then(() => {
			closed = true;
		});
		const response = await client.next();
		expect(response.status).toBe(503);
		expect(response.headers.get("connection")).toBe("close");
		await sleep(20);
		// close() keeps the in-flight callback tracked until it settles.
		expect(closed).toBe(false);
		gate.resolve(true);
		await closing;
		expect(closed).toBe(true);
		client.destroy();
	});

	test("close() bounds its wait on a callback that never settles", async () => {
		const { server, port } = await start(setup().service, {
			readinessTimeoutMs: 30,
			readiness: () => new Promise<boolean>(() => undefined),
		});
		expect((await readyz(port)).status).toBe(503);
		const started = Date.now();
		await server.close();
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("readinessTimeoutMs is validated", () => {
		const { service } = setup();
		for (const readinessTimeoutMs of [0, -1, 1.5, "100"])
			expect(() => createDecisionServer({ service, readinessTimeoutMs } as never)).toThrow(
				"readinessTimeoutMs must be a positive integer",
			);
	});
});

const BIN = fileURLToPath(new URL("../src/server/bin.ts", import.meta.url));
const THROWING = fileURLToPath(new URL("./s15-server-throwing-config.ts", import.meta.url));
const SENTINEL = "sentinel-secret-7f3a";

describe("S15 bin: startup failures never echo error text", () => {
	test("a configuration module that throws a secret prints only startup_failed", async () => {
		const child = spawn(process.execPath, [BIN], {
			env: { ...process.env, ROLEBOOK_DECISION_SERVICE_CONFIG: THROWING, PORT: "0" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
		expect(code).toBe(1);
		expect(stderr).toBe("decision-service: failed to start: startup_failed\n");
		expect(stderr + stdout).not.toContain(SENTINEL);
	});

	test("a configuration error prints its allowlisted code", async () => {
		const child = spawn(process.execPath, [BIN], {
			env: { ...process.env, ROLEBOOK_DECISION_SERVICE_CONFIG: "", PORT: "0" },
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		expect(await new Promise((resolve) => child.once("close", resolve))).toBe(1);
		expect(stderr).toBe("decision-service: failed to start: invalid_configuration\n");
	});

	test("unit: only allowlisted codes are named", () => {
		const line = (code: string) => `decision-service: failed to start: ${code}`;
		expect(startupFailureLine(Object.assign(new Error(SENTINEL), { code: "EADDRINUSE" }))).toBe(
			line("EADDRINUSE"),
		);
		expect(startupFailureLine(Object.assign(new Error("x"), { code: SENTINEL }))).toBe(
			line("startup_failed"),
		);
		expect(startupFailureLine(new Error(SENTINEL))).toBe(line("startup_failed"));
		expect(startupFailureLine(SENTINEL)).toBe(line("startup_failed"));
		expect(startupFailureLine(null)).toBe(line("startup_failed"));
		expect(startupFailureLine(undefined)).toBe(line("startup_failed"));
		expect(startupFailureLine({ code: 98 })).toBe(line("startup_failed"));
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error(SENTINEL);
				},
			},
		);
		expect(startupFailureLine(hostile)).toBe(line("startup_failed"));
	});
});
