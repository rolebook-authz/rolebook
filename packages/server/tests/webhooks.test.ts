import { describe, expect, spyOn, test } from "bun:test";
import { verifyAccessChangeWebhook } from "@rolebook/http/webhooks";
import type {
	AccessChangeClaim,
	AccessChangeDeliveryStore,
	AccessChangeEvent,
	OutboxDeliveryToken,
} from "@rolebook/sharing";
import {
	createWebhookDelivery,
	validateWebhookUrl,
	WEBHOOK_DEFAULTS,
	WEBHOOK_ENV,
	WebhookConfigurationError,
	webhookConfigurationFromEnv,
	type WebhookDeliveryReport,
	webhookDeliveryFromEnv,
	webhookRetryDelayMs,
} from "../src/webhooks.js";

const SECRET = "test-secret-0123456789abcdefghijklmnop";

/** A store that fails every call: configuration must be refused before any storage access. */
const untouchable: AccessChangeDeliveryStore = Object.freeze({
	environmentId: "env-test",
	resourceTypes: ["project"],
	drain: () => Promise.reject(new Error("storage must not be reached")),
	// Binding a port does no I/O; every call on it would.
	outbox: () => ({
		claim: () => Promise.reject(new Error("storage must not be reached")),
		acknowledge: () => Promise.reject(new Error("storage must not be reached")),
		retry: () => Promise.reject(new Error("storage must not be reached")),
		quarantine: () => Promise.reject(new Error("storage must not be reached")),
	}),
	pruneDelivered: () => Promise.reject(new Error("storage must not be reached")),
	inspectDeadLetters: () => Promise.reject(new Error("storage must not be reached")),
	requeue: () => Promise.reject(new Error("storage must not be reached")),
	discardDeadLetter: () => Promise.reject(new Error("storage must not be reached")),
});

const endpoint = {
	id: "primary",
	tenantId: "tenant-a",
	url: "https://hooks.example.test/rolebook",
	secret: SECRET,
};

function refused(run: () => unknown, pattern?: RegExp) {
	let caught: unknown;
	try {
		run();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(WebhookConfigurationError);
	const message = (caught as Error).message;
	expect(message).not.toContain(SECRET);
	if (pattern) expect(message).toMatch(pattern);
	return message;
}

describe("webhook URL validation", () => {
	test("accepts https and loopback http only", () => {
		expect(validateWebhookUrl("https://hooks.example.test/a?b=1")).toBe(
			"https://hooks.example.test/a?b=1",
		);
		for (const url of ["http://127.0.0.1:8080/x", "http://localhost/x", "http://[::1]:9/x"])
			expect(validateWebhookUrl(url)).toBe(url);
		for (const url of [
			"http://hooks.example.test/x",
			"http://10.0.0.1/x",
			"ftp://hooks.example.test/x",
			"file:///etc/passwd",
			"https://user:pass@hooks.example.test/x",
			"https://hooks.example.test/x#frag",
			"/relative",
			"",
			`https://hooks.example.test/${"a".repeat(2100)}`,
		])
			refused(() => validateWebhookUrl(url));
		refused(() => validateWebhookUrl(42));
	});

	test("never echoes the configured URL in the error", () => {
		const message = refused(() =>
			validateWebhookUrl("https://user:hunter2-password@hooks.example.test/x"),
		);
		expect(message).not.toContain("hunter2-password");
	});
});

describe("retry backoff", () => {
	test("doubles from the base and stops at the cap", () => {
		expect([1, 2, 3, 4, 5, 6].map((attempt) => webhookRetryDelayMs(attempt, 1000, 10_000))).toEqual(
			[1000, 2000, 4000, 8000, 10_000, 10_000],
		);
		expect(webhookRetryDelayMs(80, 1000, 300_000)).toBe(300_000);
		expect(() => webhookRetryDelayMs(0, 1000, 10_000)).toThrow(RangeError);
	});
});

describe("delivery configuration", () => {
	test("refuses every malformed option before touching storage", () => {
		refused(() => createWebhookDelivery({ store: undefined as never, endpoints: [endpoint] }));
		refused(() => createWebhookDelivery({ store: untouchable, endpoints: [] }));
		refused(() =>
			createWebhookDelivery({
				store: untouchable,
				endpoints: Array.from({ length: 65 }, (_, index) => ({ ...endpoint, id: `e${index}` })),
			}),
		);
		refused(() =>
			createWebhookDelivery({ store: untouchable, endpoints: [{ ...endpoint, id: "bad id" }] }),
		);
		refused(() =>
			createWebhookDelivery({ store: untouchable, endpoints: [{ ...endpoint, tenantId: "" }] }),
		);
		refused(() =>
			createWebhookDelivery({ store: untouchable, endpoints: [{ ...endpoint, secret: "short" }] }),
		);
		refused(() =>
			createWebhookDelivery({
				store: untouchable,
				endpoints: [{ ...endpoint, url: "http://hooks.example.test/" }],
			}),
		);
		refused(() => createWebhookDelivery({ store: untouchable, endpoints: [endpoint, endpoint] }));
		refused(() =>
			createWebhookDelivery({
				store: { ...untouchable, environmentId: "env test" },
				endpoints: [endpoint],
			}),
		);
		for (const option of [
			{ maxAttempts: 0 },
			{ maxAttempts: 1001 },
			{ backoffBaseMs: 0 },
			{ backoffBaseMs: 2000, backoffCapMs: 1000 },
			{ requestTimeoutMs: 60_001 },
			{ maxResponseBytes: -1 },
			{ batchSize: 33 },
			{ leaseMs: 1000, requestTimeoutMs: 1000 },
			{ drainLimit: 1001 },
			{ deliveredRetentionMs: -1 },
			{ pruneLimit: 0 },
			{ fetch: "nope" as never },
		])
			refused(() =>
				createWebhookDelivery({ store: untouchable, endpoints: [endpoint], ...option }),
			);
	});

	test("describes endpoints without secrets or paths", () => {
		const delivery = createWebhookDelivery({ store: untouchable, endpoints: [endpoint] });
		expect(delivery.describe()).toEqual([
			{ id: "primary", tenantId: "tenant-a", host: "hooks.example.test" },
		]);
		expect(JSON.stringify(delivery.describe())).not.toContain(SECRET);
	});

	test("validates the reporting timeout before starting a pass", async () => {
		const delivery = createWebhookDelivery({ store: untouchable, endpoints: [endpoint] });
		const { signal } = new AbortController();
		expect(WEBHOOK_DEFAULTS.reportTimeoutMs).toBe(5_000);
		for (const reportTimeoutMs of [9, 60_001, 10.5, Number.NaN, Infinity])
			await expect(delivery.run({ signal, reportTimeoutMs })).rejects.toThrow(
				WebhookConfigurationError,
			);
	});

	test("rejects an invalid run signal and interval", async () => {
		const delivery = createWebhookDelivery({ store: untouchable, endpoints: [endpoint] });
		await expect(delivery.run({ signal: undefined as never })).rejects.toThrow(TypeError);
		const controller = new AbortController();
		await expect(delivery.run({ signal: controller.signal, intervalMs: 1 })).rejects.toThrow(
			WebhookConfigurationError,
		);
	});
});

describe("environment configuration", () => {
	const full = {
		[WEBHOOK_ENV.url]: "https://hooks.example.test/rolebook",
		[WEBHOOK_ENV.secret]: SECRET,
		[WEBHOOK_ENV.tenantId]: "tenant-a",
	};

	test("does nothing when no webhook variable is set", () => {
		expect(webhookConfigurationFromEnv({ PATH: "/bin", ROLEBOOK_URL: "x" })).toBeUndefined();
		expect(webhookDeliveryFromEnv({ env: {}, store: untouchable })).toBeUndefined();
	});

	test("reads a complete configuration with defaults", () => {
		const configuration = webhookConfigurationFromEnv({
			...full,
			[WEBHOOK_ENV.maxAttempts]: "5",
			[WEBHOOK_ENV.intervalMs]: "250",
		});
		expect(configuration?.endpoint).toEqual({
			id: "default",
			tenantId: "tenant-a",
			url: "https://hooks.example.test/rolebook",
			secret: SECRET,
		});
		expect(configuration?.options).toEqual({ maxAttempts: 5 });
		expect(
			webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.deliveredRetentionMs]: "0" })?.options,
		).toEqual({ deliveredRetentionMs: 0 });
		expect(configuration?.intervalMs).toBe(250);
		const started = webhookDeliveryFromEnv({ env: full, store: untouchable });
		expect(started?.intervalMs).toBe(1000);
		expect(started?.delivery.describe()).toEqual([
			{ id: "default", tenantId: "tenant-a", host: "hooks.example.test" },
		]);
	});

	test("refuses a partial configuration, naming the missing variable", () => {
		for (const name of [WEBHOOK_ENV.url, WEBHOOK_ENV.secret, WEBHOOK_ENV.tenantId]) {
			const env: Record<string, string | undefined> = { ...full };
			delete env[name];
			refused(() => webhookConfigurationFromEnv(env), new RegExp(name));
		}
		refused(
			() => webhookConfigurationFromEnv({ [WEBHOOK_ENV.maxAttempts]: "3" }),
			/ROLEBOOK_WEBHOOK_URL/,
		);
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.tenantId]: "  " }));
		// A tenant ID is used exactly: one with surrounding whitespace is refused, not trimmed into
		// another tenant's ID.
		refused(
			() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.tenantId]: "tenant-a " }),
			/leading or trailing whitespace/,
		);
		expect(
			webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.tenantId]: "tenant a" })?.endpoint
				.tenantId,
		).toBe("tenant a");
	});

	test("refuses malformed values without echoing them", () => {
		refused(() =>
			webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.url]: "http://hooks.example.test" }),
		);
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.secret]: "too-short" }));
		refused(() =>
			webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.tenantId]: "t".repeat(200) }),
		);
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.endpointId]: "has space" }));
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.maxAttempts]: "three" }));
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.requestTimeoutMs]: "-5" }));
		refused(() => webhookConfigurationFromEnv({ ...full, [WEBHOOK_ENV.intervalMs]: "5" }));
		// Values that parse but are out of range are refused when the delivery is built.
		refused(
			() =>
				webhookDeliveryFromEnv({
					env: { ...full, [WEBHOOK_ENV.maxAttempts]: "0" },
					store: untouchable,
				}),
			/^ROLEBOOK_WEBHOOK_MAX_ATTEMPTS must be an integer from 1 to 1000$/,
		);
	});
});

interface Entry {
	readonly eventId: string;
	readonly payload: AccessChangeEvent;
	generation: number;
	attempts: number;
	state: "ready" | "leased" | "delivered" | "dead";
	reason?: string;
	delays: number[];
}

function change(index: number, overrides: Partial<AccessChangeEvent> = {}): AccessChangeEvent {
	return {
		id: `audit-${index}`,
		tenantId: "tenant-a",
		resourceType: "project",
		resourceId: `p${index}`,
		actor: { type: "user", id: "owner" },
		action: "member.granted",
		subject: { type: "user", id: "editor" },
		occurredAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

/** An in-memory store: one queue, no ordering rules, enough to drive the sender. */
function memoryStore(events: readonly AccessChangeEvent[]) {
	const entries: Entry[] = [];
	const failures: { drain: false | Error; claim: boolean; prune: boolean } = {
		drain: false,
		claim: false,
		prune: false,
	};
	const ports: { subscriptionId: string; tenantId: string }[] = [];
	let pending = [...events];
	const tokenOf = (entry: Entry): OutboxDeliveryToken => ({
		environmentId: "env-test",
		eventId: entry.eventId,
		generation: String(entry.generation),
	});
	const leased = (token: OutboxDeliveryToken) =>
		entries.find(
			(entry) =>
				entry.eventId === token.eventId &&
				String(entry.generation) === token.generation &&
				entry.state === "leased",
		);
	const store: AccessChangeDeliveryStore = {
		environmentId: "env-test",
		resourceTypes: ["project"],
		async drain() {
			if (failures.drain) throw failures.drain;
			const added = pending.length;
			for (const [index, payload] of pending.entries())
				entries.push({
					eventId: `evt_${(entries.length + index).toString(16).padStart(32, "0")}`,
					payload,
					generation: 0,
					attempts: 0,
					state: "ready",
					delays: [],
				});
			pending = [];
			return { enqueued: added, caughtUp: true };
		},
		outbox(input) {
			ports.push(input);
			return {
				async claim({ limit }) {
					if (failures.claim) throw new Error("claim storage secret detail");
					const ready = entries.filter((entry) => entry.state === "ready").slice(0, limit);
					return ready.map((entry): AccessChangeClaim => {
						entry.generation += 1;
						entry.attempts += 1;
						entry.state = "leased";
						return {
							eventId: entry.eventId,
							kind: entry.payload.action,
							payload: entry.payload,
							attempt: entry.attempts,
							deliveryToken: tokenOf(entry),
						};
					});
				},
				async acknowledge(token) {
					const entry = leased(token);
					if (!entry) return false;
					entry.state = "delivered";
					return true;
				},
				async retry(token, { delayMs }) {
					const entry = leased(token);
					if (!entry) return false;
					entry.generation += 1;
					entry.state = "ready";
					entry.delays.push(delayMs);
					return true;
				},
				async quarantine(token, { reason }) {
					const entry = leased(token);
					if (!entry) return undefined;
					entry.generation += 1;
					entry.state = "dead";
					entry.reason = reason;
					return tokenOf(entry);
				},
			};
		},
		async pruneDelivered({ limit, retainMs }) {
			if (failures.prune) throw new Error("prune storage secret detail");
			if (retainMs > 0) return 0;
			let removed = 0;
			for (let index = entries.length - 1; index >= 0 && removed < limit; index -= 1)
				if (entries[index]?.state === "delivered") {
					entries.splice(index, 1);
					removed += 1;
				}
			return removed;
		},
		inspectDeadLetters: async () => [],
		requeue: async () => false,
		discardDeadLetter: async () => false,
	};
	return {
		store,
		entries,
		failures,
		ports,
		add(event: AccessChangeEvent) {
			pending.push(event);
		},
	};
}

type Fetch = typeof fetch;
const answer = (response: () => Response | Promise<Response>): Fetch =>
	(async () => response()) as unknown as Fetch;

describe("delivery passes", () => {
	test("binds each port to its endpoint's tenant and sends signed, verifiable requests", async () => {
		const memory = memoryStore([change(1)]);
		const requests: Request[] = [];
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			deliveredRetentionMs: 0,
			now: () => 1_767_225_600_000,
			fetch: (async (url: string, init: RequestInit) => {
				requests.push(new Request(url, init));
				return new Response(null, { status: 204 });
			}) as unknown as Fetch,
		});
		const report = await delivery.runOnce();
		expect(memory.ports).toEqual([{ subscriptionId: "primary", tenantId: "tenant-a" }]);
		expect(report.endpoints).toEqual([
			{
				endpointId: "primary",
				enqueued: 1,
				outcomes: [expect.objectContaining({ status: "acknowledged" })],
				pruned: 1,
			},
		]);
		const request = requests[0] as Request;
		expect(request.method).toBe("POST");
		expect(request.redirect).toBe("manual");
		const verified = await verifyAccessChangeWebhook({
			secret: SECRET,
			headers: request.headers,
			body: new Uint8Array(await request.arrayBuffer()),
			now: () => 1_767_225_600_000,
		});
		expect(verified.ok).toBe(true);
	});

	test("never signs another tenant's change with this endpoint's secret", async () => {
		const memory = memoryStore([change(1, { tenantId: "tenant-b" })]);
		let sent = 0;
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => {
				sent += 1;
				return new Response(null, { status: 200 });
			}),
		});
		await delivery.runOnce();
		expect(sent).toBe(0);
		expect(memory.entries.map((entry) => [entry.state, entry.reason])).toEqual([
			["dead", "dead-lettered after 1 attempt: tenant-mismatch"],
		]);
	});

	test("maps every failed attempt to a fixed code and dead-letters after maxAttempts", async () => {
		const cancelRefused = {
			type: "basic",
			status: 302,
			headers: new Headers(),
			body: { cancel: () => Promise.reject(new Error("cannot cancel")) },
		} as unknown as Response;
		const streamed = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						for (let chunk = 0; chunk < 4; chunk += 1) controller.enqueue(new Uint8Array(64));
						controller.close();
					},
				}),
				{ status: 200 },
			);
		const cases: [string, Fetch, object?][] = [
			["redirect", answer(() => cancelRefused)],
			[
				"redirect",
				answer(
					() =>
						({
							type: "opaqueredirect",
							status: 0,
							headers: new Headers(),
							body: null,
						}) as unknown as Response,
				),
			],
			[
				"response-too-large",
				answer(
					() =>
						new Response("x".repeat(200), { status: 200, headers: { "content-length": "200" } }),
				),
			],
			["response-too-large", answer(streamed)],
			["http-503", answer(() => new Response(null, { status: 503 }))],
			["network", (() => Promise.reject(new TypeError("refused"))) as unknown as Fetch],
			[
				"timeout",
				((_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) =>
						init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
					)) as unknown as Fetch,
				{ requestTimeoutMs: 5, leaseMs: 1006 },
			],
		];
		for (const [code, fetcher, extra] of cases) {
			const memory = memoryStore([change(1)]);
			const delivery = createWebhookDelivery({
				store: memory.store,
				endpoints: [endpoint],
				maxAttempts: 2,
				backoffBaseMs: 7,
				maxResponseBytes: 100,
				fetch: fetcher,
				...extra,
			});
			await delivery.runOnce();
			expect([code, memory.entries[0]?.state, memory.entries[0]?.delays]).toEqual([
				code,
				"ready",
				[7],
			]);
			await delivery.runOnce();
			expect([code, memory.entries[0]?.reason]).toEqual([
				code,
				`dead-lettered after 2 attempts: ${code}`,
			]);
		}
	});

	for (const scenario of ["redirect", "declared", "streamed", "stalled"] as const) {
		test(`a ${scenario} body with a pending cancel cannot keep the worker busy`, async () => {
			const memory = memoryStore([change(1)]);
			let cancellations = 0;
			const cancel = () => {
				cancellations++;
				return new Promise<void>(() => {});
			};
			const delivery = createWebhookDelivery({
				store: memory.store,
				endpoints: [endpoint],
				requestTimeoutMs: 20,
				maxAttempts: 2,
				maxResponseBytes: 1,
				fetch: answer(() => {
					if (scenario === "stalled") {
						// Even cancel does not unblock this reader.
						const reader = { read: () => new Promise(() => {}), cancel };
						return {
							status: 200,
							headers: new Headers(),
							body: { getReader: () => reader },
						} as unknown as Response;
					}
					const body = new ReadableStream({
						start(controller) {
							if (scenario === "streamed") controller.enqueue(new Uint8Array(2));
						},
						cancel,
					});
					return new Response(body, {
						status: scenario === "redirect" ? 302 : 200,
						headers: scenario === "declared" ? { "content-length": "2" } : {},
					});
				}),
			});
			expect((await delivery.runOnce()).endpoints[0]?.failed).toBeUndefined();
			expect(memory.entries[0]?.state).toBe("ready");
			expect(memory.entries[0]?.delays).toHaveLength(1);
			expect((await delivery.runOnce()).endpoints[0]?.failed).toBeUndefined();
			const code =
				scenario === "stalled"
					? "timeout"
					: scenario === "redirect"
						? "redirect"
						: "response-too-large";
			expect(memory.entries[0]?.reason).toBe(`dead-lettered after 2 attempts: ${code}`);
			expect(cancellations).toBe(2);
		});
	}

	test("accepts a 2xx response without a body", async () => {
		const memory = memoryStore([change(1)]);
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			deliveredRetentionMs: 60_000,
			fetch: answer(
				() =>
					({
						type: "basic",
						status: 200,
						headers: new Headers(),
						body: null,
					}) as unknown as Response,
			),
		});
		const report = await delivery.runOnce();
		expect(report.endpoints[0]?.pruned).toBe(0);
		expect(memory.entries[0]?.state).toBe("delivered");
	});

	test("dead-letters an entry that no longer serializes", async () => {
		const memory = memoryStore([change(1, { occurredAt: "never" })]);
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		await delivery.runOnce();
		expect(memory.entries[0]?.reason).toBe("dead-lettered after 1 attempt: invalid-event");
	});

	test("a failed drain still delivers what is queued, and every failed stage is reported", async () => {
		const memory = memoryStore([change(1)]);
		await memory.store.drain({ subscriptionId: "primary", tenantId: "tenant-a", limit: 1 });
		memory.failures.drain = new Error("drain storage secret detail");
		memory.failures.prune = true;
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		const report = await delivery.runOnce();
		expect(report.endpoints[0]?.failed).toEqual(["drain", "prune"]);
		expect(report.endpoints[0]?.outcomes.map((outcome) => outcome.status)).toEqual([
			"acknowledged",
		]);
		memory.failures.claim = true;
		const failing = await delivery.runOnce();
		expect(failing.endpoints[0]?.failed).toEqual(["drain", "delivery", "prune"]);
		expect(failing.endpoints[0]?.errors).toEqual([
			{ stage: "drain", code: "unexpected" },
			{ stage: "delivery", code: "unexpected" },
			{ stage: "prune", code: "unexpected" },
		]);
		expect(JSON.stringify(failing)).not.toContain("secret detail");
		// A store's own refusal keeps its code and message, so an operator can tell them apart.
		const refusal = Object.assign(new Error("positions come from another cluster"), {
			name: "AccessChangeDeliveryError",
			code: "foreign-cluster",
		});
		memory.failures.drain = refusal;
		memory.failures.claim = false;
		memory.failures.prune = false;
		const refused = await delivery.runOnce();
		expect(refused.endpoints[0]?.errors).toEqual([
			{ stage: "drain", code: "foreign-cluster", message: "positions come from another cluster" },
		]);
		memory.failures.drain = Object.assign(new Error("x"), {
			name: "AccessChangeDeliveryError",
			code: "made-up",
		});
		expect((await delivery.runOnce()).endpoints[0]?.errors).toEqual([
			{ stage: "drain", code: "unexpected" },
		]);
	});

	test("an abort during a send leaves the entry unresolved and stops the pass", async () => {
		const memory = memoryStore([change(1)]);
		const controller = new AbortController();
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint, { ...endpoint, id: "second" }],
			fetch: ((_url: string, init: RequestInit) => {
				controller.abort();
				return Promise.reject(init.signal?.reason ?? new Error("aborted"));
			}) as unknown as Fetch,
		});
		const report = await delivery.runOnce({ signal: controller.signal });
		expect(report.endpoints.map((entry) => entry.endpointId)).toEqual(["primary"]);
		expect(memory.entries[0]?.reason).toBeUndefined();
	});

	test("run() reports a pass interrupted during fetch without waiting for the reporter", async () => {
		const { store } = memoryStore([change(1)]);
		const controller = new AbortController();
		const gate = Promise.withResolvers<undefined>();
		const reports: WebhookDeliveryReport[] = [];
		const delivery = createWebhookDelivery({
			store,
			endpoints: [endpoint, { ...endpoint, id: "second" }],
			fetch: answer(() => {
				controller.abort();
				throw new Error("aborted");
			}),
		});
		const started = Date.now();
		await delivery.run({
			signal: controller.signal,
			reportTimeoutMs: 60_000,
			intervalMs: 600_000,
			onReport(report) {
				reports.push(report);
				return gate.promise;
			},
		});
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(reports).toEqual([
			{
				endpoints: [
					{
						endpointId: "primary",
						enqueued: 1,
						outcomes: [expect.objectContaining({ status: "unresolved", reason: "aborted" })],
						pruned: 0,
					},
				],
			},
		]);
		gate.reject(new Error("partial report rejected after shutdown"));
		await Bun.sleep(0);
	});

	test("run() reports every pass, survives a throwing reporter, and stops promptly on abort", async () => {
		const memory = memoryStore([change(1)]);
		const controller = new AbortController();
		const reports: number[] = [];
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		await expect(
			delivery.run({ signal: controller.signal, onReport: "no" as never }),
		).rejects.toThrow(TypeError);
		const started = Date.now();
		await delivery.run({
			signal: controller.signal,
			// The longest interval: an abort during the pass must not wait for it.
			intervalMs: 600_000,
			onReport(report) {
				reports.push(report.endpoints.length);
				if (reports.length === 1) {
					controller.abort();
					throw new Error("reporter failed");
				}
			},
		});
		expect(reports).toEqual([1]);
		expect(Date.now() - started).toBeLessThan(5000);

		const again = new AbortController();
		let passes = 0;
		await delivery.run({
			signal: again.signal,
			intervalMs: 10,
			onReport() {
				passes += 1;
				if (passes === 3) again.abort();
			},
		});
		expect(passes).toBe(3);
		await expect(Promise.all([delivery.runOnce(), delivery.runOnce()])).rejects.toThrow(
			"already running",
		);
	});

	test("the default schedule keeps retrying through about a day of receiver downtime", () => {
		let total = 0;
		for (let attempt = 1; attempt < WEBHOOK_DEFAULTS.maxAttempts; attempt += 1)
			total += webhookRetryDelayMs(
				attempt,
				WEBHOOK_DEFAULTS.backoffBaseMs,
				WEBHOOK_DEFAULTS.backoffCapMs,
			);
		expect(total).toBeGreaterThan(24 * 60 * 60 * 1000);
		expect(total).toBeLessThan(25 * 60 * 60 * 1000);
	});
});

describe("diagnostics", () => {
	test("run() without onReport writes each failed stage to console.warn, with its code", async () => {
		const memory = memoryStore([]);
		memory.failures.drain = Object.assign(new Error("positions come from another cluster"), {
			name: "AccessChangeDeliveryError",
			code: "foreign-cluster",
		});
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		const warnings: string[] = [];
		let passes = 0;
		const drain = memory.store.drain;
		memory.store.drain = (input) => {
			passes += 1;
			return drain(input);
		};
		const original = console.warn;
		console.warn = (message: string) => warnings.push(message);
		try {
			const controller = new AbortController();
			const running = delivery.run({ signal: controller.signal, intervalMs: 10 });
			// Several passes fail the same way; only the first is written.
			for (let wait = 0; wait < 100 && passes < 4; wait += 1) await Bun.sleep(5);
			controller.abort();
			await running;
		} finally {
			console.warn = original;
		}
		// A fixed text per code, never the store's own message, and the same failure once.
		expect(warnings).toEqual([
			"rolebook webhooks: endpoint primary: drain failed (foreign-cluster): the stored positions belong to another PostgreSQL cluster: after pg_upgrade or a physical copy call adoptCluster; after a logical restore call rebaseline before the application writes (restored changes then reach only the subscriptions that exist; a change committed on the new cluster before it is not delivered, or is delivered out of order)",
		]);
	});

	test("run waits for a timely async report before starting the next interval", async () => {
		const { store } = memoryStore([]);
		const controller = new AbortController();
		let passes = 0;
		const drain = store.drain;
		store.drain = (input) => {
			passes += 1;
			return drain(input);
		};
		const delivery = createWebhookDelivery({ store, endpoints: [endpoint] });
		await delivery.run({
			signal: controller.signal,
			intervalMs: 10,
			async onReport() {
				await Bun.sleep(30);
				controller.abort();
			},
		});
		expect(passes).toBe(1);
	});

	for (const settlement of ["fulfillment", "rejection"] as const) {
		test(`delivery skips reports until a timed-out callback settles with a late ${settlement}`, async () => {
			const { store } = memoryStore([]);
			const controller = new AbortController();
			const gate = Promise.withResolvers<undefined>();
			const reports: number[] = [];
			let passes = 0;
			const drain = store.drain;
			store.drain = (input) => {
				passes += 1;
				if (passes === 3) {
					if (settlement === "fulfillment") gate.resolve(undefined);
					else gate.reject(new Error("late reporting failure"));
				}
				return drain(input);
			};
			const delivery = createWebhookDelivery({ store, endpoints: [endpoint] });
			await delivery.run({
				signal: controller.signal,
				intervalMs: 10,
				reportTimeoutMs: 10,
				onReport() {
					reports.push(passes);
					if (passes === 1) return gate.promise;
					controller.abort();
				},
			});
			expect(reports).toEqual([1, 3]);
		});
	}

	test("abort releases a pending reporter immediately and absorbs a later rejection", async () => {
		const { store } = memoryStore([]);
		const controller = new AbortController();
		const delivery = createWebhookDelivery({ store, endpoints: [endpoint] });
		const started = Promise.withResolvers<undefined>();
		const gate = Promise.withResolvers<undefined>();
		const running = delivery.run({
			signal: controller.signal,
			intervalMs: 600_000,
			reportTimeoutMs: 60_000,
			onReport() {
				started.resolve(undefined);
				return gate.promise;
			},
		});
		await started.promise;
		const clear = spyOn(globalThis, "clearTimeout");
		const remove = spyOn(controller.signal, "removeEventListener");
		let unhandled = 0;
		const onUnhandled = () => {
			unhandled++;
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const abortedAt = Date.now();
			controller.abort();
			await running;
			expect(Date.now() - abortedAt).toBeLessThan(1_000);
			expect(clear).toHaveBeenCalledTimes(1);
			expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
			gate.reject(new Error("report rejected after shutdown"));
			await Bun.sleep(0);
			expect(unhandled).toBe(0);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			remove.mockRestore();
			clear.mockRestore();
		}
	});

	for (const end of [60_001, -1, Number.NaN, "throw"] as const) {
		test(`run skips the wait for a pending report when the clock overruns or fails (${end})`, async () => {
			const { store } = memoryStore([]);
			const controller = new AbortController();
			const drain = store.drain;
			let passes = 0;
			store.drain = (input) => {
				if (++passes === 2) controller.abort();
				return drain(input);
			};
			const delivery = createWebhookDelivery({ store, endpoints: [endpoint] });
			let now: number | "throw" = 0;
			const clock = spyOn(performance, "now").mockImplementation(() => {
				if (now === "throw") throw new Error("clock failed");
				return now;
			});
			try {
				await delivery.run({
					signal: controller.signal,
					intervalMs: 10,
					reportTimeoutMs: 60_000,
					onReport() {
						now = end;
						return new Promise<void>(() => {});
					},
				});
				expect(passes).toBe(2);
			} finally {
				clock.mockRestore();
			}
		});
	}

	test("an async onReport that rejects does not stop the loop", async () => {
		const memory = memoryStore([change(1)]);
		const delivery = createWebhookDelivery({
			store: memory.store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		const controller = new AbortController();
		let calls = 0;
		await delivery.run({
			signal: controller.signal,
			intervalMs: 10,
			async onReport() {
				calls += 1;
				if (calls === 3) controller.abort();
				throw new Error("monitoring down");
			},
		});
		expect(calls).toBe(3);
		expect(memory.entries[0]?.state).toBe("delivered");
	});

	test("checks and signs one captured copy of the event, whatever the port hands over", async () => {
		const memory = memoryStore([]);
		let reads = 0;
		const shifty = {
			...change(1),
			get tenantId() {
				reads += 1;
				return reads === 1 ? "tenant-a" : "tenant-b";
			},
		};
		const bodies: string[] = [];
		const store: AccessChangeDeliveryStore = {
			...memory.store,
			outbox: () => ({
				claim: async () => [
					{
						eventId: "evt_00000000000000000000000000000001",
						kind: "member.granted",
						payload: shifty as AccessChangeEvent,
						attempt: 1,
						deliveryToken: {
							environmentId: "env-test",
							eventId: "evt_00000000000000000000000000000001",
							generation: "1",
						},
					},
				],
				acknowledge: async () => true,
				retry: async () => true,
				quarantine: async () => undefined,
			}),
		};
		const delivery = createWebhookDelivery({
			store,
			endpoints: [endpoint],
			fetch: (async (_url: string, init: RequestInit) => {
				bodies.push(String(init.body));
				return new Response(null, { status: 200 });
			}) as unknown as Fetch,
		});
		await delivery.runOnce();
		expect(reads).toBe(1);
		expect(bodies.length).toBe(1);
		expect(JSON.parse(bodies[0] as string).event.tenantId).toBe("tenant-a");
	});

	test("keeps the store's code when the worker wraps a claim failure, and reports claim-time dead letters", async () => {
		const memory = memoryStore([change(1)]);
		const refusal = Object.assign(new Error("bound elsewhere"), {
			name: "AccessChangeDeliveryError",
			code: "tenant-bound",
		});
		let fail = true;
		const store: AccessChangeDeliveryStore = {
			...memory.store,
			outbox(input) {
				const inner = memory.store.outbox(input);
				return {
					...inner,
					claim: (claimInput) => (fail ? Promise.reject(refusal) : inner.claim(claimInput)),
					takeDeadLettered: () => ["evt_00000000000000000000000000000009"],
				};
			},
		};
		const delivery = createWebhookDelivery({
			store,
			endpoints: [endpoint],
			fetch: answer(() => new Response(null, { status: 200 })),
		});
		const failed = await delivery.runOnce();
		expect(failed.endpoints[0]?.errors).toEqual([
			{ stage: "delivery", code: "tenant-bound", message: "bound elsewhere" },
		]);
		fail = false;
		const report = await delivery.runOnce();
		expect(report.endpoints[0]?.errors).toBeUndefined();
		expect(report.endpoints[0]?.deadLettered).toEqual(["evt_00000000000000000000000000000009"]);
	});

	const sentinel = "diagnostic-sentinel-93be";

	/** Two endpoints with a store each; the first one's claim-time diagnostic throws in pass one. */
	function brokenDiagnostic(
		claimError?: Error,
		diagnostic: () => readonly string[] = () => {
			throw new Error(sentinel);
		},
	) {
		const memories = {
			first: memoryStore([change(1)]),
			second: memoryStore([change(2, { tenantId: "tenant-b" })]),
		};
		const memoryOf = (id: string) => memories[id as keyof typeof memories];
		const pruned: string[] = [];
		const sent: string[] = [];
		/** The pass number of every `takeDeadLettered` call. */
		const diagnosticPasses: number[] = [];
		let pass = 1;
		const store: AccessChangeDeliveryStore = {
			...memories.first.store,
			drain: (input) => memoryOf(input.subscriptionId).store.drain(input),
			pruneDelivered(input) {
				pruned.push(`${input.subscriptionId}:${input.tenantId}`);
				return memoryOf(input.subscriptionId).store.pruneDelivered(input);
			},
			outbox(input) {
				const inner = memoryOf(input.subscriptionId).store.outbox(input);
				if (input.subscriptionId !== "first") return inner;
				return {
					...inner,
					claim: (claimInput) =>
						claimError && pass === 1 ? Promise.reject(claimError) : inner.claim(claimInput),
					takeDeadLettered() {
						diagnosticPasses.push(pass);
						if (pass === 1) return diagnostic();
						return ["evt_00000000000000000000000000000009"];
					},
				};
			},
		};
		const delivery = createWebhookDelivery({
			store,
			endpoints: [
				{ ...endpoint, id: "first" },
				{ ...endpoint, id: "second", tenantId: "tenant-b" },
			],
			deliveredRetentionMs: 0,
			fetch: (async (_url: string, init: RequestInit) => {
				sent.push(JSON.parse(String(init.body)).event.tenantId);
				return new Response(null, { status: 200 });
			}) as unknown as Fetch,
		});
		return {
			memories,
			pruned,
			sent,
			diagnosticPasses,
			runOnce() {
				return delivery.runOnce();
			},
			nextPass() {
				pass += 1;
				return delivery.runOnce();
			},
		};
	}

	const acknowledged = expect.objectContaining({ status: "acknowledged" });

	test("a diagnostic that throws after a delivery keeps its outcomes and the rest of the pass", async () => {
		const run = brokenDiagnostic();
		const report = await run.runOnce();
		expect(report.endpoints).toEqual([
			{
				endpointId: "first",
				enqueued: 1,
				outcomes: [acknowledged],
				pruned: 1,
				failed: ["delivery"],
				errors: [{ stage: "delivery", code: "unexpected" }],
			},
			{ endpointId: "second", enqueued: 1, outcomes: [acknowledged], pruned: 1 },
		]);
		expect(JSON.stringify(report)).not.toContain(sentinel);
		expect(run.pruned).toEqual(["first:tenant-a", "second:tenant-b"]);

		run.memories.second.add(change(3, { tenantId: "tenant-b" }));
		const next = await run.nextPass();
		expect(next.endpoints).toEqual([
			{
				endpointId: "first",
				enqueued: 0,
				outcomes: [],
				pruned: 0,
				deadLettered: ["evt_00000000000000000000000000000009"],
			},
			{ endpointId: "second", enqueued: 1, outcomes: [acknowledged], pruned: 1 },
		]);
		// Nothing was delivered twice.
		expect(run.sent).toEqual(["tenant-a", "tenant-b", "tenant-b"]);
	});

	test("a diagnostic that throws after a claim error leaves the claim error as the only one", async () => {
		const claimSentinel = "claim-sentinel-20fd";
		const refusal = Object.assign(new Error("bound elsewhere"), {
			name: "AccessChangeDeliveryError",
			code: "tenant-bound",
		});
		for (const [claimError, expected] of [
			[refusal, { stage: "delivery", code: "tenant-bound", message: "bound elsewhere" }],
			[new Error(claimSentinel), { stage: "delivery", code: "unexpected" }],
		] as const) {
			const run = brokenDiagnostic(claimError);
			run.memories.first.failures.drain = new Error("drain down");
			run.memories.first.failures.prune = true;
			const report = await run.runOnce();
			expect(run.diagnosticPasses).toEqual([1]);
			expect(report.endpoints).toEqual([
				{
					endpointId: "first",
					enqueued: 0,
					outcomes: [],
					pruned: 0,
					failed: ["drain", "delivery", "prune"],
					errors: [
						{ stage: "drain", code: "unexpected" },
						expected,
						{ stage: "prune", code: "unexpected" },
					],
				},
				{ endpointId: "second", enqueued: 1, outcomes: [acknowledged], pruned: 1 },
			]);
			expect(JSON.stringify(report)).not.toContain(sentinel);
			expect(JSON.stringify(report)).not.toContain(claimSentinel);
			expect(run.pruned).toEqual(["first:tenant-a", "second:tenant-b"]);

			run.memories.first.failures.drain = false;
			run.memories.first.failures.prune = false;
			const next = await run.nextPass();
			expect(run.diagnosticPasses).toEqual([1, 2]);
			expect(next.endpoints[0]).toEqual({
				endpointId: "first",
				enqueued: 1,
				outcomes: [acknowledged],
				pruned: 1,
				deadLettered: ["evt_00000000000000000000000000000009"],
			});
			expect(run.sent).toEqual(["tenant-b", "tenant-a"]);
		}
	});

	/** Errors that throw when they are classified: on a property read, or on `instanceof`. */
	const unreadableErrors: readonly (readonly [string, () => Error])[] = [
		[
			"name getter",
			() =>
				Object.defineProperty(new Error(sentinel), "name", {
					get() {
						throw new Error(sentinel);
					},
				}),
		],
		[
			"message getter",
			() =>
				Object.defineProperty(
					Object.assign(new Error(sentinel), {
						name: "AccessChangeDeliveryError",
						code: "tenant-bound",
					}),
					"message",
					{
						get() {
							throw new Error(sentinel);
						},
					},
				),
		],
		[
			"prototype trap",
			() =>
				new Proxy(new Error(sentinel), {
					getPrototypeOf() {
						throw new Error(sentinel);
					},
				}),
		],
	];

	/** The first endpoint delivered, its diagnostic failed, and nothing after it was skipped. */
	async function expectOnlyTheDiagnosticLost(run: ReturnType<typeof brokenDiagnostic>) {
		const report = await run.runOnce();
		expect(report.endpoints).toEqual([
			{
				endpointId: "first",
				enqueued: 1,
				outcomes: [acknowledged],
				pruned: 1,
				failed: ["delivery"],
				errors: [{ stage: "delivery", code: "unexpected" }],
			},
			{ endpointId: "second", enqueued: 1, outcomes: [acknowledged], pruned: 1 },
		]);
		expect(JSON.stringify(report)).not.toContain(sentinel);
		expect(run.pruned).toEqual(["first:tenant-a", "second:tenant-b"]);

		const next = await run.nextPass();
		expect(next.endpoints).toEqual([
			{
				endpointId: "first",
				enqueued: 0,
				outcomes: [],
				pruned: 0,
				deadLettered: ["evt_00000000000000000000000000000009"],
			},
			{ endpointId: "second", enqueued: 0, outcomes: [], pruned: 0 },
		]);
		expect(run.diagnosticPasses).toEqual([1, 2]);
		expect(run.sent).toEqual(["tenant-a", "tenant-b"]);
	}

	test.each(unreadableErrors)(
		"a diagnostic error that cannot be read (%s) is reported as unexpected",
		async (_kind, unreadable) => {
			await expectOnlyTheDiagnosticLost(
				brokenDiagnostic(undefined, () => {
					throw unreadable();
				}),
			);
		},
	);

	test.each(unreadableErrors)(
		"a claim error that cannot be read (%s) is reported as unexpected",
		async (_kind, unreadable) => {
			const run = brokenDiagnostic(unreadable());
			const report = await run.runOnce();
			expect(report.endpoints).toEqual([
				{
					endpointId: "first",
					enqueued: 1,
					outcomes: [],
					pruned: 0,
					failed: ["delivery"],
					errors: [{ stage: "delivery", code: "unexpected" }],
				},
				{ endpointId: "second", enqueued: 1, outcomes: [acknowledged], pruned: 1 },
			]);
			expect(JSON.stringify(report)).not.toContain(sentinel);
			expect(run.pruned).toEqual(["first:tenant-a", "second:tenant-b"]);

			const next = await run.nextPass();
			expect(next.endpoints[0]).toEqual({
				endpointId: "first",
				enqueued: 0,
				outcomes: [acknowledged],
				pruned: 1,
				deadLettered: ["evt_00000000000000000000000000000009"],
			});
			expect(run.diagnosticPasses).toEqual([1, 2]);
			expect(run.sent).toEqual(["tenant-b", "tenant-a"]);
		},
	);

	test("a diagnostic list that throws while it is copied is omitted whole", async () => {
		let copied = 0;
		const list = {
			*[Symbol.iterator]() {
				copied += 1;
				yield "evt_00000000000000000000000000000008";
				throw new Error(sentinel);
			},
		};
		await expectOnlyTheDiagnosticLost(
			brokenDiagnostic(undefined, () => list as unknown as readonly string[]),
		);
		expect(copied).toBe(1);
	});
});
