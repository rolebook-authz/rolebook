import {
	MAX_WEBHOOK_SECRET_LENGTH,
	MIN_WEBHOOK_SECRET_LENGTH,
	serializeAccessChangeWebhook,
	signAccessChangeWebhook,
	WEBHOOK_ID_HEADER,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "@rolebook/http/webhooks";
/**
 * Access-change webhook delivery: drain committed access changes from a storage adapter's
 * `AccessChangeDeliveryStore`, then POST each one, signed, to the endpoint configured for its
 * tenant, through the shared run-once `createOutboxDeliveryWorker` (leases, generation fencing,
 * retry and dead-letter settlement). Delivery is at least once: a receiver must drop duplicates by
 * the `rolebook-webhook-id` header.
 */
import {
	captureAccessChangeEvent,
	createOutboxDeliveryWorker,
	validOpaqueId,
	validSubscriptionId,
	type AccessChangeDeliveryErrorCode,
	type AccessChangeDeliveryStore,
	type OutboxDeliveryDecision,
	type OutboxDeliveryEvent,
	type OutboxDeliveryOutcome,
} from "@rolebook/sharing";

/** One receiver. It gets the access changes of exactly one tenant of the store's environment. */
export interface WebhookEndpoint {
	/** Subscription ID: 1–64 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. */
	readonly id: string;
	readonly tenantId: string;
	/**
	 * `https:` URL; `http:` only for a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`). The URL
	 * is an operator decision: nothing blocks private addresses or a name that resolves to one, so
	 * never take it from a tenant without an egress control of your own.
	 */
	readonly url: string;
	/** HMAC key, 32–512 characters. Never logged or returned. */
	readonly secret: string;
}

export interface WebhookDeliveryOptions {
	readonly store: AccessChangeDeliveryStore;
	readonly endpoints: readonly WebhookEndpoint[];
	/** Attempts before an entry is dead-lettered, 1–1000. Default 300, about a day with the default backoff. */
	readonly maxAttempts?: number;
	/** First retry delay, 1–300000 ms. Default 1000. */
	readonly backoffBaseMs?: number;
	/** Largest retry delay, `backoffBaseMs`–300000 ms. Default 300000. */
	readonly backoffCapMs?: number;
	/** Whole-request deadline, 1–60000 ms. Default 10000. */
	readonly requestTimeoutMs?: number;
	/** Largest response body read, 0–1048576 bytes; a larger one is a failed attempt. Default 65536. */
	readonly maxResponseBytes?: number;
	/** Entries claimed per endpoint per pass, 1–32. Default 16. */
	readonly batchSize?: number;
	/** Claim lease, more than `requestTimeoutMs` + 1000 and at most 300000 ms. Default 60000. */
	readonly leaseMs?: number;
	/** Audit rows drained per resource type per endpoint per pass, 1–1000. Default 100. */
	readonly drainLimit?: number;
	/**
	 * How long a delivered entry is kept before a pass deletes it, 0–31536000000 ms. Default one
	 * day. Each pass deletes at most `pruneLimit` per endpoint.
	 */
	readonly deliveredRetentionMs?: number;
	/** Delivered entries deleted per endpoint per pass, 1–1000. Default 100. */
	readonly pruneLimit?: number;
	/** Injected for tests; defaults to the global `fetch`. */
	readonly fetch?: typeof fetch;
	/** Milliseconds since the epoch, for the signed timestamp. Defaults to `Date.now`. */
	readonly now?: () => number;
}

export class WebhookConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WebhookConfigurationError";
	}
}

export const WEBHOOK_DEFAULTS = Object.freeze({
	maxAttempts: 300,
	backoffBaseMs: 1000,
	backoffCapMs: 300_000,
	requestTimeoutMs: 10_000,
	maxResponseBytes: 65_536,
	batchSize: 16,
	leaseMs: 60_000,
	drainLimit: 100,
	deliveredRetentionMs: 86_400_000,
	pruneLimit: 100,
	intervalMs: 1000,
	reportTimeoutMs: 5_000,
});

/** The delay before retry `attempt + 1` after failed attempt `attempt` (1-based): capped doubling. */
export function webhookRetryDelayMs(attempt: number, baseMs: number, capMs: number): number {
	if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError("attempt must be 1 or more");
	const exponent = Math.min(attempt - 1, 30);
	return Math.min(capMs, baseMs * 2 ** exponent);
}

const LOOPBACK_V4 = /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/;

function loopback(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "[::1]" ||
		hostname === "::1" ||
		LOOPBACK_V4.test(hostname)
	);
}

/**
 * Validate an endpoint URL: absolute, `https:` (or `http:` for a loopback host), no credentials,
 * no fragment. Returns the normalized URL. The message never echoes the value.
 */
export function validateWebhookUrl(value: unknown, label = "webhook URL"): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 2048)
		throw new WebhookConfigurationError(`The ${label} must be a URL of at most 2048 characters`);
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new WebhookConfigurationError(`The ${label} is not an absolute URL`);
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname)))
		throw new WebhookConfigurationError(
			`The ${label} must use https (http is accepted only for a loopback host)`,
		);
	if (url.username !== "" || url.password !== "")
		throw new WebhookConfigurationError(`The ${label} must not carry credentials`);
	if (url.hash !== "") throw new WebhookConfigurationError(`The ${label} must not have a fragment`);
	return url.toString();
}

function integer(
	value: number | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
	name: string,
): number {
	const chosen = value ?? fallback;
	if (!Number.isInteger(chosen) || chosen < minimum || chosen > maximum)
		throw new WebhookConfigurationError(`${name} must be an integer from ${minimum} to ${maximum}`);
	return chosen;
}

/** Why one attempt failed, as a fixed code; response bodies and exceptions are never kept. */
type FailureCode =
	| "redirect"
	| "response-too-large"
	| "timeout"
	| "network"
	| "invalid-event"
	| "tenant-mismatch"
	| `http-${number}`;

/** Stop reading a response body; a stream that refuses to cancel changes nothing here. */
function discard(body: { cancel(): Promise<void> } | null | undefined): void {
	try {
		void body?.cancel().catch(() => {});
	} catch {
		/* The attempt has already failed; the body is abandoned either way. */
	}
}

async function readCapped(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
): Promise<boolean> {
	if (signal.aborted) {
		discard(response.body);
		signal.throwIfAborted();
	}
	const declared = response.headers.get("content-length");
	if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
		discard(response.body);
		return false;
	}
	const reader = response.body?.getReader();
	if (!reader) return true;
	const consume = async () => {
		let total = 0;
		for (;;) {
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) return true;
			total += chunk.value.byteLength;
			if (total > maxBytes) {
				discard(reader);
				return false;
			}
		}
	};
	// Race the whole read so even a reader that ignores cancellation cannot hold the worker.
	const stopped = Promise.withResolvers<never>();
	const onAbort = () => {
		stopped.reject(signal.reason);
		discard(reader);
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([stopped.promise, consume()]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** A stage of one endpoint's pass. */
export type WebhookStage = "drain" | "delivery" | "prune";

export interface WebhookEndpointReport {
	readonly endpointId: string;
	/** Entries newly queued by this pass's drain. */
	readonly enqueued: number;
	readonly outcomes: readonly OutboxDeliveryOutcome[];
	/** Delivered entries deleted by this pass. */
	readonly pruned: number;
	/**
	 * The stages that threw, in order; the errors themselves are not copied. A failed drain does
	 * not stop delivery of entries already queued.
	 */
	readonly failed?: readonly WebhookStage[];
	/** One entry per failed stage, in the same order as `failed`. */
	readonly errors?: readonly WebhookStageError[];
	/** Delivery IDs the store dead-lettered while claiming, because their stored entry did not decode. */
	readonly deadLettered?: readonly string[];
}

/**
 * Why a stage failed. `code` is the store's `AccessChangeDeliveryError` code (for example
 * `foreign-cluster` or `tenant-bound`), with its message, which carries no row data. Any other
 * error is `unexpected`, without its message, which could hold driver or network details.
 */
export interface WebhookStageError {
	readonly stage: WebhookStage;
	readonly code: AccessChangeDeliveryErrorCode | "unexpected";
	readonly message?: string;
}

/** What `run()` prints for each code when it has no `onReport`. */
const WARNINGS: Readonly<Record<WebhookStageError["code"], string>> = Object.freeze({
	"invalid-row": "storage returned a row that does not decode",
	"tenant-bound": "the subscription is bound to another tenant",
	"tenant-spelling": "the tenant ID is not spelled as it is stored",
	"foreign-cluster":
		"the stored positions belong to another PostgreSQL cluster: after pg_upgrade or a physical copy call adoptCluster; after a logical restore call rebaseline before the application writes (restored changes then reach only the subscriptions that exist; a change committed on the new cluster before it is not delivered, or is delivered out of order)",
	"missing-origin":
		"no cluster is recorded for the audit positions: grant EXECUTE on pg_control_system() and INSERT on rolebook_access_delivery_origin to the migration role (and EXECUTE to the drain role), then apply the createResourceSharingMigrations steps again; only if the database was restored from another cluster, call rebaseline({ force: true }) instead, before the application writes",
	"source-conflict":
		"another audit table already delivers this resource type under the same delivery prefix; give each table's store its own tablePrefix",
	"missing-privilege": "the delivery role lacks a privilege the store needs",
	unexpected: "an unexpected error; pass onReport to see each pass",
});
const WARNING_INTERVAL_MS = 600_000;

const STORE_ERROR_CODES: ReadonlySet<string> = new Set([
	"invalid-row",
	"tenant-bound",
	"tenant-spelling",
	"foreign-cluster",
	"missing-origin",
	"missing-privilege",
	"source-conflict",
]);

/** Never throws: what a store throws is its own, and reading it can throw too. */
function stageError(stage: WebhookStage, error: unknown): WebhookStageError {
	try {
		if (error instanceof Error) {
			const candidate = error as {
				readonly name?: unknown;
				readonly code?: unknown;
				readonly message?: unknown;
			};
			// Each property is read once, so the value checked is the value reported.
			const name = candidate.name;
			const code = candidate.code;
			const message = candidate.message;
			if (
				name === "AccessChangeDeliveryError" &&
				typeof code === "string" &&
				STORE_ERROR_CODES.has(code) &&
				typeof message === "string"
			)
				return Object.freeze({ stage, code: code as AccessChangeDeliveryErrorCode, message });
		}
	} catch {
		// An error that cannot be read is unexpected.
	}
	return Object.freeze({ stage, code: "unexpected" as const });
}

export interface WebhookDeliveryReport {
	readonly endpoints: readonly WebhookEndpointReport[];
}

export interface WebhookDelivery {
	/** One pass: for every endpoint, one drain and one bounded delivery batch. */
	runOnce(input?: { readonly signal?: AbortSignal }): Promise<WebhookDeliveryReport>;
	/**
	 * Passes until `signal` aborts, `intervalMs` (10–600000, default 1000) apart. Wait up to
	 * `reportTimeoutMs` (10–60000, default 5000) for `onReport`, stopping the wait on abort.
	 * Skip reports while the previous call is pending. Throws and rejections do not stop delivery.
	 * Without `onReport`, each failed stage is written to `console.warn` with its code and a
	 * fixed description, at most once every ten minutes for the same endpoint, stage and code.
	 */
	run(input: {
		readonly signal: AbortSignal;
		readonly intervalMs?: number;
		readonly reportTimeoutMs?: number;
		readonly onReport?: (report: WebhookDeliveryReport) => void | Promise<void>;
	}): Promise<void>;
	/** Endpoint IDs, tenants and hosts only: never secrets or full URLs. */
	describe(): readonly { readonly id: string; readonly tenantId: string; readonly host: string }[];
}

function monotonicNow(): number {
	try {
		return performance.now();
	} catch {
		return Number.NaN;
	}
}

/** Wait for the interval or a report, whichever applies. Abort interrupts either wait. */
async function waitForRun(
	signal: AbortSignal,
	timeoutMs: number,
	pending?: Promise<void>,
): Promise<void> {
	if (signal.aborted || !(timeoutMs > 0)) return;
	const { promise, resolve } = Promise.withResolvers<undefined>();
	const done = () => resolve(undefined);
	const timer = setTimeout(done, timeoutMs);
	try {
		signal.addEventListener("abort", done, { once: true });
		await (pending ? Promise.race([pending, promise]) : promise);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
	}
}

/**
 * Validate the configuration and build the delivery loop. Throws `WebhookConfigurationError` on
 * any invalid value, before any storage or network call, so a server refuses to start with a bad
 * configuration rather than delivering to the wrong place.
 */
export function createWebhookDelivery(options: WebhookDeliveryOptions): WebhookDelivery {
	const store = options.store;
	if (
		!store ||
		typeof store.drain !== "function" ||
		typeof store.outbox !== "function" ||
		typeof store.pruneDelivered !== "function" ||
		!validOpaqueId(store.environmentId)
	)
		throw new WebhookConfigurationError("A webhook delivery needs an access-change store");
	const maxAttempts = integer(
		options.maxAttempts,
		WEBHOOK_DEFAULTS.maxAttempts,
		1,
		1000,
		"maxAttempts",
	);
	const backoffBaseMs = integer(
		options.backoffBaseMs,
		WEBHOOK_DEFAULTS.backoffBaseMs,
		1,
		300_000,
		"backoffBaseMs",
	);
	const backoffCapMs = integer(
		options.backoffCapMs,
		Math.max(WEBHOOK_DEFAULTS.backoffCapMs, backoffBaseMs),
		backoffBaseMs,
		300_000,
		"backoffCapMs",
	);
	const requestTimeoutMs = integer(
		options.requestTimeoutMs,
		WEBHOOK_DEFAULTS.requestTimeoutMs,
		1,
		60_000,
		"requestTimeoutMs",
	);
	const maxResponseBytes = integer(
		options.maxResponseBytes,
		WEBHOOK_DEFAULTS.maxResponseBytes,
		0,
		1_048_576,
		"maxResponseBytes",
	);
	const batchSize = integer(options.batchSize, WEBHOOK_DEFAULTS.batchSize, 1, 32, "batchSize");
	const leaseMs = integer(
		options.leaseMs,
		Math.max(WEBHOOK_DEFAULTS.leaseMs, requestTimeoutMs + 5000),
		requestTimeoutMs + 1001,
		300_000,
		"leaseMs",
	);
	const drainLimit = integer(
		options.drainLimit,
		WEBHOOK_DEFAULTS.drainLimit,
		1,
		1000,
		"drainLimit",
	);
	const deliveredRetentionMs = integer(
		options.deliveredRetentionMs,
		WEBHOOK_DEFAULTS.deliveredRetentionMs,
		0,
		31_536_000_000,
		"deliveredRetentionMs",
	);
	const pruneLimit = integer(
		options.pruneLimit,
		WEBHOOK_DEFAULTS.pruneLimit,
		1,
		1000,
		"pruneLimit",
	);
	const fetcher = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	if (typeof fetcher !== "function" || typeof now !== "function")
		throw new WebhookConfigurationError("fetch and now must be functions");
	if (!Array.isArray(options.endpoints) || options.endpoints.length === 0)
		throw new WebhookConfigurationError("At least one webhook endpoint is required");
	if (options.endpoints.length > 64)
		throw new WebhookConfigurationError("At most 64 webhook endpoints are supported");
	const environmentId = store.environmentId;
	// The environment ID is sent in every body: printable ASCII without spaces, as the verifier expects.
	if (!/^[\x21-\x7e]{1,128}$/.test(environmentId))
		throw new WebhookConfigurationError(
			"The store's environment ID must be printable ASCII without spaces",
		);

	const endpoints = options.endpoints.map((endpoint, index) => {
		const label = `webhook endpoint ${index + 1}`;
		if (!validSubscriptionId(endpoint?.id))
			throw new WebhookConfigurationError(`The ${label} ID is invalid`);
		if (!validOpaqueId(endpoint.tenantId))
			throw new WebhookConfigurationError(`The ${label} tenant ID is invalid`);
		if (
			typeof endpoint.secret !== "string" ||
			endpoint.secret.length < MIN_WEBHOOK_SECRET_LENGTH ||
			endpoint.secret.length > MAX_WEBHOOK_SECRET_LENGTH
		)
			throw new WebhookConfigurationError(
				`The ${label} secret must be ${MIN_WEBHOOK_SECRET_LENGTH}–${MAX_WEBHOOK_SECRET_LENGTH} characters`,
			);
		const url = validateWebhookUrl(endpoint.url, `${label} URL`);
		return Object.freeze({
			id: endpoint.id,
			tenantId: endpoint.tenantId,
			url,
			host: new URL(url).host,
			secret: endpoint.secret,
		});
	});
	if (new Set(endpoints.map((endpoint) => endpoint.id)).size !== endpoints.length)
		throw new WebhookConfigurationError("Webhook endpoint IDs must be distinct");

	const deliveryTimeoutMs = Math.min(leaseMs, requestTimeoutMs + 1000);

	async function send(
		endpoint: (typeof endpoints)[number],
		event: OutboxDeliveryEvent,
		signal: AbortSignal,
	): Promise<FailureCode | undefined> {
		// One captured copy is checked and serialized, so a port cannot hand a different value to
		// each step.
		const payload = captureAccessChangeEvent(event.payload);
		if (!payload) return "invalid-event";
		// The port only claims its tenant's entries; this second check keeps a storage fault from
		// signing one tenant's change with another tenant's secret.
		if (payload.tenantId !== endpoint.tenantId) return "tenant-mismatch";
		let body: string;
		try {
			body = serializeAccessChangeWebhook({
				id: event.eventId,
				environmentId,
				event: payload,
			});
		} catch {
			return "invalid-event";
		}
		const timestamp = Math.floor(now() / 1000);
		const signature = await signAccessChangeWebhook({
			secret: endpoint.secret,
			id: event.eventId,
			timestamp,
			body,
		});
		const deadline = AbortSignal.timeout(requestTimeoutMs);
		const combined = AbortSignal.any([signal, deadline]);
		try {
			const response = await fetcher(endpoint.url, {
				method: "POST",
				redirect: "manual",
				signal: combined,
				headers: {
					"content-type": "application/json",
					"user-agent": "rolebook-webhooks/1",
					[WEBHOOK_ID_HEADER]: event.eventId,
					[WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
					[WEBHOOK_SIGNATURE_HEADER]: signature,
				},
				body,
			});
			if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
				discard(response.body);
				return "redirect";
			}
			if (!(await readCapped(response, maxResponseBytes, combined))) return "response-too-large";
			if (response.status >= 200 && response.status < 300) return undefined;
			return `http-${response.status}`;
		} catch {
			return deadline.aborted ? "timeout" : "network";
		}
	}

	const workers = endpoints.map((endpoint) => {
		const port = store.outbox({ subscriptionId: endpoint.id, tenantId: endpoint.tenantId });
		const attempts = new Map<string, number>();
		// The shared worker replaces a claim error with its own; keep the store's for the report.
		const claimFailure: { error?: unknown } = {};
		const worker = createOutboxDeliveryWorker({
			batchSize,
			leaseMs,
			deliveryTimeoutMs,
			outbox: {
				async claim(input) {
					let claims: Awaited<ReturnType<typeof port.claim>>;
					try {
						claims = await port.claim(input);
					} catch (error) {
						claimFailure.error = error;
						throw error;
					}
					attempts.clear();
					for (const claim of claims) attempts.set(claim.eventId, claim.attempt);
					return claims;
				},
				acknowledge: (token) => port.acknowledge(token),
				retry: (token, input) => port.retry(token, input),
				quarantine: (token, input) => port.quarantine(token, input),
			},
			async deliver(event, { signal }): Promise<OutboxDeliveryDecision> {
				const attempt = attempts.get(event.eventId) ?? maxAttempts;
				const failure = await send(endpoint, event, signal);
				if (failure === undefined) return { status: "delivered" };
				if (signal.aborted) return { status: "unresolved" };
				if (attempt >= maxAttempts || failure === "invalid-event" || failure === "tenant-mismatch")
					return {
						status: "quarantine",
						reason: `dead-lettered after ${attempt} attempt${attempt === 1 ? "" : "s"}: ${failure}`,
					};
				return {
					status: "retry",
					delayMs: webhookRetryDelayMs(attempt, backoffBaseMs, backoffCapMs),
				};
			},
		});
		return { endpoint, worker, port, claimFailure };
	});

	let running = false;
	async function runOnce(
		input: { readonly signal?: AbortSignal } = {},
	): Promise<WebhookDeliveryReport> {
		if (running) throw new Error("Webhook delivery is already running a pass");
		running = true;
		try {
			const reports: WebhookEndpointReport[] = [];
			for (const { endpoint, worker, port, claimFailure } of workers) {
				if (input.signal?.aborted) break;
				const errors: WebhookStageError[] = [];
				let enqueued = 0;
				try {
					enqueued = (
						await store.drain({
							subscriptionId: endpoint.id,
							tenantId: endpoint.tenantId,
							limit: drainLimit,
						})
					).enqueued;
				} catch (error) {
					// Resource types drained before the failure keep their committed cursors; the next
					// pass resumes each from its own. Entries already queued are still delivered.
					errors.push(stageError("drain", error));
				}
				let outcomes: readonly OutboxDeliveryOutcome[] = Object.freeze([]);
				try {
					outcomes = (await worker.runOnce(input.signal ? { signal: input.signal } : {})).outcomes;
				} catch (error) {
					errors.push(stageError("delivery", claimFailure.error ?? error));
				} finally {
					// Classified, or not needed: the raw error is not kept between passes.
					claimFailure.error = undefined;
				}
				// Read even after a failed worker: a claim can dead-letter entries and then throw. This
				// is a diagnostic, so a store that fails here loses the IDs and nothing else.
				let deadLettered: readonly string[] = [];
				try {
					deadLettered = Object.freeze([...(port.takeDeadLettered?.() ?? [])]);
				} catch (error) {
					// The worker's own failure is the one to report: one error per stage.
					if (!errors.some((entry) => entry.stage === "delivery"))
						errors.push(stageError("delivery", error));
				}
				let pruned = 0;
				try {
					pruned = await store.pruneDelivered({
						subscriptionId: endpoint.id,
						tenantId: endpoint.tenantId,
						retainMs: deliveredRetentionMs,
						limit: pruneLimit,
					});
				} catch (error) {
					errors.push(stageError("prune", error));
				}
				reports.push(
					Object.freeze({
						endpointId: endpoint.id,
						enqueued,
						outcomes,
						pruned,
						...(deadLettered.length > 0 ? { deadLettered } : {}),
						...(errors.length > 0
							? {
									failed: Object.freeze(errors.map((entry) => entry.stage)),
									errors: Object.freeze(errors),
								}
							: {}),
					}),
				);
			}
			return Object.freeze({ endpoints: Object.freeze(reports) });
		} finally {
			running = false;
		}
	}

	return Object.freeze({
		runOnce,
		async run(input: Parameters<WebhookDelivery["run"]>[0]) {
			const signal = input?.signal;
			if (!(signal instanceof AbortSignal)) throw new TypeError("run needs an AbortSignal");
			const onReport = input.onReport;
			if (onReport !== undefined && typeof onReport !== "function")
				throw new TypeError("onReport must be a function");
			const intervalMs = integer(
				input.intervalMs,
				WEBHOOK_DEFAULTS.intervalMs,
				10,
				600_000,
				"intervalMs",
			);
			const reportTimeoutMs = integer(
				input.reportTimeoutMs,
				WEBHOOK_DEFAULTS.reportTimeoutMs,
				10,
				60_000,
				"reportTimeoutMs",
			);
			const warned = new Map<string, number>();
			let reporting = false;
			async function reportPass(report: WebhookDeliveryReport) {
				reporting = true;
				try {
					await onReport?.(report);
				} catch {
					// A late rejection is still observed after timeout or shutdown.
				} finally {
					// Only settlement releases the slot, even if the wait has ended.
					reporting = false;
				}
			}
			while (!signal.aborted) {
				const report = await runOnce({ signal });
				if (onReport) {
					if (!reporting) {
						const started = monotonicNow();
						const pending = reportPass(report);
						const elapsed = monotonicNow() - started;
						const remaining =
							Number.isFinite(elapsed) && elapsed >= 0
								? Math.min(reportTimeoutMs, reportTimeoutMs - elapsed)
								: 0;
						await waitForRun(signal, remaining, pending);
					}
				} else {
					// A fixed text per code, never the store's message, which a custom store controls;
					// the same failure is repeated at most every WARNING_INTERVAL_MS.
					const at = now();
					for (const endpoint of report.endpoints)
						for (const failure of endpoint.errors ?? []) {
							const key = `${endpoint.endpointId}\u0000${failure.stage}\u0000${failure.code}`;
							const last = warned.get(key);
							if (last !== undefined && at - last < WARNING_INTERVAL_MS) continue;
							warned.set(key, at);
							console.warn(
								`rolebook webhooks: endpoint ${endpoint.endpointId}: ${failure.stage} failed (${failure.code}): ${WARNINGS[failure.code]}`,
							);
						}
				}
				await waitForRun(signal, intervalMs);
			}
		},
		describe: () =>
			Object.freeze(
				endpoints.map((endpoint) =>
					Object.freeze({ id: endpoint.id, tenantId: endpoint.tenantId, host: endpoint.host }),
				),
			),
	});
}

/** Environment variables read by `webhookDeliveryFromEnv`. */
export const WEBHOOK_ENV = Object.freeze({
	url: "ROLEBOOK_WEBHOOK_URL",
	secret: "ROLEBOOK_WEBHOOK_SECRET",
	tenantId: "ROLEBOOK_WEBHOOK_TENANT_ID",
	endpointId: "ROLEBOOK_WEBHOOK_ENDPOINT_ID",
	maxAttempts: "ROLEBOOK_WEBHOOK_MAX_ATTEMPTS",
	backoffBaseMs: "ROLEBOOK_WEBHOOK_BACKOFF_BASE_MS",
	backoffCapMs: "ROLEBOOK_WEBHOOK_BACKOFF_CAP_MS",
	requestTimeoutMs: "ROLEBOOK_WEBHOOK_TIMEOUT_MS",
	maxResponseBytes: "ROLEBOOK_WEBHOOK_MAX_RESPONSE_BYTES",
	deliveredRetentionMs: "ROLEBOOK_WEBHOOK_DELIVERED_RETENTION_MS",
	intervalMs: "ROLEBOOK_WEBHOOK_INTERVAL_MS",
});

export interface WebhookEnvConfiguration {
	readonly endpoint: WebhookEndpoint;
	readonly options: Omit<WebhookDeliveryOptions, "store" | "endpoints" | "fetch" | "now">;
	readonly intervalMs: number;
}

const DECIMAL = /^(0|[1-9]\d{0,8})$/;

/**
 * Read the webhook configuration from environment variables. Returns `undefined` when none of
 * `ROLEBOOK_WEBHOOK_*` is set, so an unconfigured server does nothing. When any is set, the URL,
 * secret and tenant ID are all required, and presence, format and the interval range are checked
 * here; anything partial or malformed throws `WebhookConfigurationError`, naming the variable but
 * never its value. The other numeric ranges are checked when the delivery is built. The
 * environment ID is not read here: it is the store's, chosen by the code that builds the store.
 */
export function webhookConfigurationFromEnv(
	env: Readonly<Record<string, string | undefined>>,
): WebhookEnvConfiguration | undefined {
	const names = Object.values(WEBHOOK_ENV);
	if (!names.some((name) => env[name] !== undefined)) return undefined;
	const required = (name: string): string => {
		const value = env[name];
		if (value === undefined || value.trim() === "")
			throw new WebhookConfigurationError(
				`${name} is required when any ROLEBOOK_WEBHOOK_* variable is set`,
			);
		return value;
	};
	const optionalInteger = (name: string): number | undefined => {
		const value = env[name];
		if (value === undefined) return undefined;
		if (!DECIMAL.test(value.trim()))
			throw new WebhookConfigurationError(`${name} must be a non-negative decimal integer`);
		return Number(value.trim());
	};
	const url = required(WEBHOOK_ENV.url).trim();
	const secret = required(WEBHOOK_ENV.secret);
	// Tenant IDs may contain spaces, so the value is used exactly; one with surrounding whitespace is
	// refused rather than silently bound to a different tenant.
	const tenantId = required(WEBHOOK_ENV.tenantId);
	if (tenantId !== tenantId.trim())
		throw new WebhookConfigurationError(
			`${WEBHOOK_ENV.tenantId} must not have leading or trailing whitespace`,
		);
	const endpointId = (env[WEBHOOK_ENV.endpointId] ?? "default").trim();
	validateWebhookUrl(url, WEBHOOK_ENV.url);
	if (secret.length < MIN_WEBHOOK_SECRET_LENGTH || secret.length > MAX_WEBHOOK_SECRET_LENGTH)
		throw new WebhookConfigurationError(
			`${WEBHOOK_ENV.secret} must be ${MIN_WEBHOOK_SECRET_LENGTH}–${MAX_WEBHOOK_SECRET_LENGTH} characters`,
		);
	if (!validOpaqueId(tenantId))
		throw new WebhookConfigurationError(`${WEBHOOK_ENV.tenantId} is not a valid tenant ID`);
	if (!validSubscriptionId(endpointId))
		throw new WebhookConfigurationError(`${WEBHOOK_ENV.endpointId} is not a valid endpoint ID`);
	const options = {
		maxAttempts: optionalInteger(WEBHOOK_ENV.maxAttempts),
		backoffBaseMs: optionalInteger(WEBHOOK_ENV.backoffBaseMs),
		backoffCapMs: optionalInteger(WEBHOOK_ENV.backoffCapMs),
		requestTimeoutMs: optionalInteger(WEBHOOK_ENV.requestTimeoutMs),
		maxResponseBytes: optionalInteger(WEBHOOK_ENV.maxResponseBytes),
		deliveredRetentionMs: optionalInteger(WEBHOOK_ENV.deliveredRetentionMs),
	};
	const intervalMs = optionalInteger(WEBHOOK_ENV.intervalMs) ?? WEBHOOK_DEFAULTS.intervalMs;
	if (intervalMs < 10 || intervalMs > 600_000)
		throw new WebhookConfigurationError(`${WEBHOOK_ENV.intervalMs} must be from 10 to 600000`);
	const defined = Object.fromEntries(
		Object.entries(options).filter(([, value]) => value !== undefined),
	) as WebhookEnvConfiguration["options"];
	return Object.freeze({
		endpoint: Object.freeze({ id: endpointId, tenantId, url, secret }),
		options: Object.freeze(defined),
		intervalMs,
	});
}

/**
 * Startup helper for a server entry point: read the environment, validate everything by building
 * the delivery (which throws on any bad value), and return it with its interval, or `undefined`
 * when webhooks are not configured. The caller starts it with `delivery.run({ signal, intervalMs })`.
 */
export function webhookDeliveryFromEnv(input: {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly store: AccessChangeDeliveryStore;
	readonly fetch?: typeof fetch;
}): { readonly delivery: WebhookDelivery; readonly intervalMs: number } | undefined {
	const configuration = webhookConfigurationFromEnv(input.env);
	if (!configuration) return undefined;
	let delivery: WebhookDelivery;
	try {
		delivery = createWebhookDelivery({
			...configuration.options,
			store: input.store,
			endpoints: [configuration.endpoint],
			...(input.fetch ? { fetch: input.fetch } : {}),
		});
	} catch (error) {
		// The builder names its option; a server configured from the environment needs the variable.
		if (error instanceof WebhookConfigurationError) {
			const option = Object.keys(configuration.options).find((name) =>
				error.message.startsWith(`${name} `),
			) as keyof typeof WEBHOOK_ENV | undefined;
			if (option)
				throw new WebhookConfigurationError(
					`${WEBHOOK_ENV[option]}${error.message.slice(option.length)}`,
				);
		}
		throw error;
	}
	return Object.freeze({ delivery, intervalMs: configuration.intervalMs });
}
