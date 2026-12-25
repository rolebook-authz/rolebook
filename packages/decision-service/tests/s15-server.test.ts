import { afterEach, describe, expect, test } from "bun:test";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { AuthorityLoadResult, DecisionService } from "../src/index.js";
import { createDecisionServer, type DecisionServer } from "../src/server/index.js";
import type { DecisionServerEvent } from "../src/server/index.js";
import { normalizeAddress } from "../src/server/options.js";
import { acceptableTarget, readRawHeaders, spoofable } from "../src/server/request.js";
import { parseBatchResponse, parseSingleResponse } from "./fixtures/sdk-response-parser.js";
import {
	ALICE_TOKEN,
	batchEnvelope,
	batchPath,
	checkPath,
	cleanup,
	deferred,
	envelope,
	item,
	MEDIA,
	post,
	setup,
	sleep,
	until,
} from "./helpers.js";
import { asWire, exchange, http1, RawClient, type RawResponse } from "./s15-server-wire.js";

const servers: DecisionServer[] = [];

afterEach(async () => {
	// `cleanup` settles every outstanding deferred first, so service.close() inside server.close()
	// is not left waiting on a provider call the test deliberately held.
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

function postCheck(
	extra: readonly (readonly [string, string])[] = [],
	body = BODY,
	target = checkPath(),
): string {
	return http1(
		"POST",
		target,
		[
			["Host", "decision.test"],
			["Content-Type", MEDIA],
			["Content-Length", String(Buffer.byteLength(body))],
			...extra,
		],
		body,
	);
}

const AUTH = ["Authorization", ALICE_TOKEN] as const;

function single(response: RawResponse) {
	return parseSingleResponse(asWire(response));
}

describe("S15 server: decisions over HTTP", () => {
	test("a check and a batch succeed and parse with the reference SDK parser", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const client = await RawClient.connect(port);
		client.write(postCheck([AUTH]));
		const first = await client.next();
		expect(first.status).toBe(200);
		expect(single(first)).toMatchObject({ kind: "decision", allowed: true, code: "ALLOWED" });
		const batch = JSON.stringify(batchEnvelope([{ id: "a", check: item() }]));
		// Keep-alive: the second request reuses the connection.
		client.write(postCheck([AUTH], batch, batchPath()));
		const second = await client.next();
		expect(parseBatchResponse(asWire(second))).toMatchObject({ kind: "batch" });
		client.destroy();
	});

	test("the service sees a fixed origin and no hop-by-hop or forwarding fields", async () => {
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
			postCheck([
				AUTH,
				["X-Forwarded-For", "10.0.0.9"],
				["Forwarded", "for=10.0.0.9"],
				["X-Real-IP", "10.0.0.9"],
				["X-SSL-Client-Verify", "SUCCESS"],
				["X-Custom", "kept"],
			]),
		);
		expect(response.status).toBe(200);
		const request = seen[0] as Request;
		expect(new URL(request.url).origin).toBe("http://decision-service.invalid");
		const names = [...request.headers.keys()];
		expect(names).toContain("x-custom");
		for (const name of ["host", "connection", "x-forwarded-for", "forwarded", "x-real-ip"])
			expect(names).not.toContain(name);
		expect(names.some((name) => name.startsWith("x-ssl-client"))).toBe(false);
	});

	test("GET on a decision route reaches the service without a body and is 405", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const response = await exchange(
			port,
			http1(
				"GET",
				checkPath(),
				[
					["Host", "decision.test"],
					["Content-Length", "3"],
				],
				"abc",
			),
		);
		expect(response.status).toBe(405);
		expect(single(response)).toMatchObject({ error: "method_not_allowed" });
	});
});

describe("S15 server: raw request hardening", () => {
	test("bad raw targets are 404 in the v1 shape without reaching the service", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const targets = [
			`${checkPath()}?x=1`,
			`${checkPath()}?`,
			"/v1/scopes/acme/../acme/decisions:check",
			"/v1/scopes/./acme/decisions:check",
			"/v1//scopes/acme/decisions:check",
			"/v1/scopes/%61cme/decisions:check",
			`http://decision.test${checkPath()}`,
			"*",
			`/${"a".repeat(2100)}`,
		];
		for (const target of targets) {
			const response = await exchange(port, postCheck([AUTH], BODY, target));
			expect(response.status).toBe(404);
			expect(single(response)).toMatchObject({ kind: "no_decision", error: "route_not_found" });
		}
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("duplicate singleton headers are refused with the matching v1 error", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const cases: [readonly (readonly [string, string])[], number, string][] = [
			[[AUTH, ["authorization", ALICE_TOKEN]], 401, "unauthenticated"],
			[[AUTH, ["content-type", MEDIA]], 415, "unsupported_media"],
			[
				[AUTH, ["Content-Encoding", "identity"], ["content-encoding", "identity"]],
				415,
				"unsupported_media",
			],
			[[AUTH, ["host", "other.test"]], 400, "malformed_input"],
		];
		for (const [extra, status, error] of cases) {
			const response = await exchange(port, postCheck(extra));
			expect(response.status).toBe(status);
			expect(single(response)).toMatchObject({ error });
			if (status === 401) expect(response.headers.get("www-authenticate")).toBe("Bearer");
		}
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("transfer codings other than one chunked are refused", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const response = await exchange(
			port,
			http1(
				"POST",
				checkPath(),
				[
					["Host", "decision.test"],
					["Content-Type", MEDIA],
					AUTH,
					["Transfer-Encoding", "gzip, chunked"],
				],
				"0\r\n\r\n",
			),
		);
		expect(response.status).toBe(400);
		expect(single(response)).toMatchObject({ error: "malformed_input" });
	});

	test("a chunked body is accepted", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const size = Buffer.byteLength(BODY).toString(16);
		const response = await exchange(
			port,
			http1(
				"POST",
				checkPath(),
				[
					["Host", "decision.test"],
					["Content-Type", MEDIA],
					AUTH,
					["Transfer-Encoding", "chunked"],
				],
				`${size}\r\n${BODY}\r\n0\r\n\r\n`,
			),
		);
		expect(response.status).toBe(200);
	});

	test("TRACE is refused: 405 on a decision route, 404 elsewhere", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const host = [["Host", "decision.test"]] as const;
		expect((await exchange(port, http1("TRACE", checkPath(), host))).status).toBe(405);
		expect((await exchange(port, http1("TRACE", "/elsewhere", host))).status).toBe(404);
	});

	test("unit: targets, headers and addresses", () => {
		expect(acceptableTarget("/")).toBe(true);
		expect(acceptableTarget("/a/b:c")).toBe(true);
		for (const bad of ["", "a", "/a\\b", "/a b", "/a/..", "/a/./b", "/a//b", "/%2e"])
			expect(acceptableTarget(bad)).toBe(false);
		for (const name of ["x-forwarded-client-cert", "x-client-cert", "ssl-client-cert", "forwarded"])
			expect(spoofable(name)).toBe(true);
		expect(spoofable("x-request-id")).toBe(false);
		expect(readRawHeaders(["P", "1", "p", "2"], "p")).toEqual({
			kind: "refuse",
			error: "malformed_input",
		});
		expect(
			readRawHeaders(["Transfer-Encoding", "chunked", "Content-Length", "1"], undefined),
		).toEqual({ kind: "refuse", error: "malformed_input" });
		for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
			const repeated = readRawHeaders([name, "1", name, "2"], undefined);
			expect(repeated.kind === "ok" && [...repeated.headers]).toEqual([
				[name.toLowerCase(), "1, 2"],
			]);
		}
		expect(normalizeAddress("::FFFF:127.0.0.1")).toBe("127.0.0.1");
		expect(normalizeAddress("::1")).toBe("::1");
		expect(normalizeAddress(undefined)).toBe("");
	});
});

describe("S15 server: body, concurrency and deadlines", () => {
	test("a declared length over the cap is 413 before the service runs", async () => {
		const built = setup();
		const { port } = await start(built.service, { maxBodyBytes: 1024 });
		const client = await RawClient.connect(port);
		client.write(
			http1("POST", checkPath(), [
				["Host", "decision.test"],
				["Content-Type", MEDIA],
				AUTH,
				["Content-Length", "5000"],
			]),
		);
		const response = await client.next();
		expect(response.status).toBe(413);
		expect(response.headers.get("connection")).toBe("close");
		expect(single(response)).toMatchObject({ error: "request_too_large" });
		expect(built.verifier.calls).toHaveLength(0);
		client.destroy();
	});

	test("a streamed body crossing the cap is 413", async () => {
		const built = setup();
		const pending = deferred<AuthorityLoadResult>();
		built.answer = () => pending.promise;
		const { port } = await start(built.service, { maxBodyBytes: 1024 });
		const client = await RawClient.connect(port);
		client.write(
			http1("POST", checkPath(), [
				["Host", "decision.test"],
				["Content-Type", MEDIA],
				AUTH,
				["Transfer-Encoding", "chunked"],
			]),
		);
		await until(() => built.verifier.calls.length === 1);
		const chunk = "x".repeat(4096);
		client.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
		const response = await client.next();
		expect(response.status).toBe(413);
		expect(single(response)).toMatchObject({ error: "request_too_large" });
		client.destroy();
	});

	test("the service's own body cap still applies below the host cap", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const body = "x".repeat(70 * 1024);
		const response = await exchange(port, postCheck([AUTH], body));
		expect(response.status).toBe(413);
	});

	test("an unread body that keeps coming after the answer closes the connection", async () => {
		const built = setup();
		const { port } = await start(built.service, { maxBodyBytes: 1024 });
		const client = await RawClient.connect(port);
		client.write(
			http1("POST", checkPath(), [
				["Host", "decision.test"],
				["Content-Type", MEDIA],
				["Authorization", "Bearer unknown"],
				["Transfer-Encoding", "chunked"],
			]),
		);
		const response = await client.next();
		expect(response.status).toBe(401);
		const chunk = "y".repeat(4096);
		for (let index = 0; index < 4 && !client.socket.destroyed; index++) {
			client.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
			await sleep(10);
		}
		await client.closed;
	});

	test("a client aborting mid-body releases the request", async () => {
		const built = setup();
		const { port } = await start(built.service);
		const client = await RawClient.connect(port);
		client.write(
			http1("POST", checkPath(), [
				["Host", "decision.test"],
				["Content-Type", MEDIA],
				AUTH,
				["Transfer-Encoding", "chunked"],
			]),
		);
		client.write('5\r\n{"con\r\n');
		await until(() => built.verifier.calls.length === 1);
		await sleep(20);
		client.destroy();
		await until(() => built.diagnostics.length === 1);
		expect(built.diagnostics[0]?.error).toBe("deadline_exceeded");
	});

	test("excess concurrency is 503 service_busy and the first request still completes", async () => {
		const built = setup();
		const pending = deferred<AuthorityLoadResult>();
		built.answer = () => pending.promise;
		const { port } = await start(built.service, { maxInFlight: 1 });
		const first = await RawClient.connect(port);
		first.write(postCheck([AUTH]));
		await until(() => built.calls.length === 1);
		const busy = await exchange(port, postCheck([AUTH]));
		expect(busy.status).toBe(503);
		expect(single(busy)).toMatchObject({ error: "service_busy" });
		built.answer = () => ({});
		pending.resolve({ kind: "not_found" });
		expect((await first.next()).status).toBe(403);
		first.destroy();
	});

	test("the per-request deadline aborts the service: 504", async () => {
		const built = setup();
		built.answer = () => deferred<AuthorityLoadResult>().promise;
		const { port } = await start(built.service, { requestDeadlineMs: 80 });
		const response = await exchange(port, postCheck([AUTH]));
		expect(response.status).toBe(504);
		expect(single(response)).toMatchObject({ error: "deadline_exceeded" });
		expect(built.calls[0]?.signal.aborted).toBe(true);
	});

	test("a client disconnect aborts the in-flight request", async () => {
		const built = setup();
		built.answer = () => deferred<AuthorityLoadResult>().promise;
		const { port } = await start(built.service);
		const client = await RawClient.connect(port);
		client.write(postCheck([AUTH]));
		await until(() => built.calls.length === 1);
		client.destroy();
		await until(() => built.calls[0]?.signal.aborted === true);
	});

	test("a connection that never completes its headers is closed", async () => {
		const built = setup();
		const { port } = await start(built.service, { headersTimeoutMs: 60 });
		const client = await RawClient.connect(port);
		client.write("POST /v1/scopes/acme/decisions:check HTTP/1.1\r\nHost: a\r\n");
		await client.closed;
	});

	test("an idle keep-alive connection is closed", async () => {
		const built = setup();
		const { port } = await start(built.service, { headersTimeoutMs: 40, keepAliveTimeoutMs: 40 });
		const client = await RawClient.connect(port);
		client.write(http1("GET", "/healthz", [["Host", "a"]]));
		expect((await client.next()).status).toBe(200);
		await client.closed;
	});
});

describe("S15 server: health, readiness, metrics and observation", () => {
	test("healthz and readyz, with and without a readiness hook", async () => {
		const built = setup();
		let ready: unknown = true;
		const { port } = await start(built.service, {
			readiness: () => {
				if (ready === "throw") throw new Error("database down");
				return ready as boolean;
			},
		});
		const get = (target: string) => exchange(port, http1("GET", target, [["Host", "a"]]));
		const health = await get("/healthz");
		expect(health.status).toBe(200);
		expect(health.body).toBe("ok\n");
		expect(health.headers.get("cache-control")).toBe("no-store");
		expect((await get("/readyz")).status).toBe(200);
		ready = false;
		expect((await get("/readyz")).status).toBe(503);
		ready = "throw";
		expect((await get("/readyz")).status).toBe(503);
		// A non-GET health route is an ordinary unknown route.
		const posted = await exchange(
			port,
			http1("POST", "/healthz", [
				["Host", "a"],
				["Content-Length", "0"],
			]),
		);
		expect(single(posted)).toMatchObject({ error: "route_not_found" });
	});

	test("metrics are served only when enabled", async () => {
		const built = setup();
		const off = await start(built.service);
		const disabled = await exchange(off.port, http1("GET", "/metrics", [["Host", "a"]]));
		expect(disabled.status).toBe(404);

		const other = setup();
		const { port } = await start(other.service, { metrics: { prometheus: true } });
		await exchange(port, postCheck([AUTH]));
		await exchange(port, postCheck([["Authorization", "Bearer nope"]]));
		await exchange(port, http1("GET", "/healthz", [["Host", "a"]]));
		const metrics = await exchange(port, http1("GET", "/metrics", [["Host", "a"]]));
		expect(metrics.status).toBe(200);
		expect(metrics.headers.get("content-type")).toContain("version=0.0.4");
		const text = metrics.body;
		expect(text).toContain('rolebook_decision_server_requests_total{route="check",status="200"} 1');
		expect(text).toContain('rolebook_decision_server_requests_total{route="check",status="401"} 1');
		expect(text).toContain("rolebook_decision_server_in_flight_requests 0");
		expect(text).toContain(
			'rolebook_decision_server_request_duration_seconds_count{route="check"} 2',
		);
		expect(text).toContain("rolebook_decision_service_pre_admission_refusals_total 1");
		expect(text).toContain("rolebook_decision_service_telemetry_sink_errors_total 0");
		expect(text).not.toContain("alice");
	});

	test("observe receives route, status and duration only; hook failures are contained", async () => {
		const built = setup();
		const events: DecisionServerEvent[] = [];
		let mode = "record";
		const { port } = await start(built.service, {
			observe: (event) => {
				events.push(event);
				if (mode === "throw") throw new Error("exporter down");
				if (mode === "reject") return Promise.reject(new Error("exporter down")) as never;
			},
		});
		await exchange(port, postCheck([AUTH]));
		await exchange(port, http1("GET", "/healthz", [["Host", "a"]]));
		await exchange(port, http1("GET", "/nowhere", [["Host", "a"]]));
		mode = "throw";
		expect((await exchange(port, postCheck([AUTH]))).status).toBe(200);
		mode = "reject";
		expect((await exchange(port, postCheck([AUTH], BODY, batchPath()))).status).toBe(400);
		await until(() => events.length === 5);
		for (const event of events) {
			expect(Object.keys(event).sort()).toEqual(["durationMs", "route", "status"]);
			expect(event.durationMs).toBeGreaterThanOrEqual(0);
		}
		expect(events.map((event) => [event.route, event.status])).toEqual([
			["check", 200],
			["healthz", 200],
			["other", 404],
			["check", 200],
			["checkBatch", 400],
		]);
		const serialized = JSON.stringify(events);
		for (const secret of ["alice", "Bearer", "acme", "project"])
			expect(serialized).not.toContain(secret);
	});

	test("a client that leaves before any response is observed with status 0", async () => {
		const built = setup();
		built.answer = () => deferred<AuthorityLoadResult>().promise;
		const events: DecisionServerEvent[] = [];
		const { port } = await start(built.service, { observe: (event) => void events.push(event) });
		const client = await RawClient.connect(port);
		client.write(postCheck([AUTH]));
		await until(() => built.calls.length === 1);
		client.destroy();
		await until(() => events.length === 1);
		expect(events[0]).toMatchObject({ route: "check", status: 0 });
	});
});

describe("S15 server: faults and lifecycle", () => {
	test("a throwing service is contained as 500 internal_fault with a request id", async () => {
		const built = setup();
		const service = {
			decisionTelemetryMetrics: built.service.decisionTelemetryMetrics,
			replaceRegistry: () => undefined,
			fetch: () => {
				throw new Error("boom");
			},
			close: () => built.service.close(),
		} as unknown as DecisionService;
		const { port } = await start(service);
		const response = await exchange(port, postCheck([AUTH]));
		expect(response.status).toBe(500);
		const parsed = single(response);
		expect(parsed).toMatchObject({ error: "internal_fault" });
		expect(parsed.requestId).toMatch(/^[0-9a-f]{32}$/);
	});

	test("host request ids come from randomBytes; a failing source is the documented 500", async () => {
		const built = setup();
		let fail = false;
		const { port } = await start(built.service, {
			randomBytes: (length) => {
				if (fail) throw new Error("entropy");
				return new Uint8Array(length).fill(0xab);
			},
		});
		const target = `${checkPath()}?q`;
		const ok = await exchange(port, postCheck([AUTH], BODY, target));
		expect(single(ok).requestId).toBe("ab".repeat(16));
		fail = true;
		const failed = await exchange(port, postCheck([AUTH], BODY, target));
		expect(failed.status).toBe(500);
		expect(single(failed)).toEqual({ kind: "no_decision", error: "internal_fault" });
		const short = setup();
		const other = await start(short.service, { randomBytes: () => new Uint8Array(3) });
		const truncated = await exchange(other.port, postCheck([AUTH], BODY, target));
		expect(truncated.status).toBe(500);
	});

	test("graceful close drains in-flight work, refuses new work and closes the service", async () => {
		const built = setup();
		const pending = deferred<AuthorityLoadResult>();
		built.answer = () => pending.promise;
		const { server, port } = await start(built.service);
		const idle = await RawClient.connect(port);
		const busy = await RawClient.connect(port);
		busy.write(postCheck([AUTH]));
		await until(() => built.calls.length === 1);
		const closing = server.close();
		expect(server.close()).toBe(closing);
		await idle.closed;
		built.answer = () => ({});
		pending.resolve({ kind: "not_found" });
		const answered = await busy.next();
		expect(answered.status).toBe(403);
		expect(answered.headers.get("connection")).toBe("close");
		await closing;
		const after = await built.service.fetch(post(checkPath(), envelope()));
		expect(after.status).toBe(503);
		await expect(server.listen({ port: 0 })).rejects.toThrow("already");
	});

	test("the drain timeout destroys connections that are still busy", async () => {
		const built = setup();
		built.answer = () => deferred<AuthorityLoadResult>().promise;
		const { server, port } = await start(built.service, { drainTimeoutMs: 50 });
		const busy = await RawClient.connect(port);
		busy.write(postCheck([AUTH]));
		await until(() => built.calls.length === 1);
		const started = Date.now();
		// The service itself still waits for the held provider call, which afterEach settles.
		void server.close();
		await busy.closed;
		expect(Date.now() - started).toBeGreaterThanOrEqual(40);
	});

	test("close before listen and listen errors", async () => {
		const built = setup();
		const unused = createDecisionServer({ service: built.service });
		await unused.close();
		const blocker = createNetServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		const port = (blocker.address() as AddressInfo).port;
		const other = setup();
		const server = createDecisionServer({ service: other.service });
		servers.push(server);
		await expect(server.listen({ port, host: "127.0.0.1" })).rejects.toThrow();
		await expect(server.listen({ port: 0 })).rejects.toThrow("already");
		blocker.close();
	});

	test("options are validated", () => {
		const service = setup().service;
		const bad: unknown[] = [
			null,
			{},
			{ service: {} },
			{ service, extra: 1 },
			{ service, maxBodyBytes: 0 },
			{ service, maxInFlight: 1.5 },
			{ service, drainTimeoutMs: "1" },
			{ service, observe: "no" },
			{ service, metrics: true },
			{ service, metrics: { prometheus: "yes" } },
			{ service, metrics: null },
			{ service, tls: "pem" },
			{ service, tls: { key: "k" } },
			{ service, tls: { key: "k", cert: "c", ca: [] } },
			{ service, tls: { key: "k", cert: "c", requestCert: "yes", ca: "a" } },
			{ service, tls: { key: "k", cert: "c", requestCert: true } },
			{ service, tls: { key: "k", cert: "c", minVersion: "TLSv1.1" } },
			{ service, proxyClientCertificate: 1 },
			{ service, proxyClientCertificate: { header: "Authorization" } },
			{ service, proxyClientCertificate: { header: "host" } },
			{ service, proxyClientCertificate: { header: "x-cert", trustedProxyAddresses: [] } },
			{ service, proxyClientCertificate: { header: "x-cert", trustedProxyAddresses: ["proxy"] } },
			{
				service,
				proxyClientCertificate: { header: "x-cert", trustedProxyAddresses: ["10.0.0.1"] },
			},
		];
		for (const options of bad)
			expect(() => createDecisionServer(options as never)).toThrow(TypeError);
		// PEM content is checked by the TLS stack when it builds the context, not here.
		const accepted = createDecisionServer({
			service,
			tls: {
				key: new Uint8Array([1]),
				cert: "c",
				ca: ["a", new Uint8Array([1])],
				requestCert: true,
			},
		});
		servers.push(accepted);
	});
});
