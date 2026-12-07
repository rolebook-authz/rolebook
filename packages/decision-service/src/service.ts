import type { DecisionEventCode } from "@rolebook/core";
import { createAuthorizer, type TrustedResource } from "@rolebook/core";
import { parseP1, type P1ErrorCode } from "@rolebook/scalars-p1";
import { admitDocument, fresh, readProviderResult } from "./authority.js";
import { readBoundedBody } from "./body.js";
import {
	AUTH_DEADLINE_MS,
	BATCH_BODY_BYTES,
	BATCH_BODY_LIMITS,
	BATCH_DEADLINE_MS,
	BATCH_PROVIDER_CONCURRENCY,
	BODY_DEADLINE_MS,
	PROCESS_AUTHENTICATION_CAP,
	PROCESS_REQUEST_CAP,
	PROVIDER_DEADLINE_MS,
	REQUEST_ID_BYTES,
	SCOPE_PROVIDER_CAP,
	SCOPE_REQUEST_CAP,
	SINGLE_BODY_BYTES,
	SINGLE_BODY_LIMITS,
	SINGLE_DEADLINE_MS,
} from "./constants.js";
import { evaluateCore, type AuthorizerFactory } from "./core.js";
import { DecisionBuffer } from "./decision-buffer.js";
import { preflight, type ParsedItem } from "./envelope.js";
import { copyBytes, lowerHex, ownDataRecord, printableAscii } from "./grammar.js";
import {
	acceptableAuthorization,
	acceptableContentEncoding,
	acceptableMediaType,
	declaredLength,
	jsonResponse,
	matchRoute,
	noDecisionResponse,
	noRequestIdFault,
} from "./http.js";
import {
	closedRecord,
	compileRegistry,
	ConfigurationError,
	grantKey,
	RegistryHistory,
	type DeploymentRecord,
	type GrantRecord,
	type RegistryState,
} from "./registry.js";
import {
	Gate,
	MonotonicFloor,
	raceDeadline,
	RequestClock,
	RequestTask,
	swallow,
	type ScopeGates,
} from "./runtime.js";
import { readTransport, TRANSPORT_AUTH_MODES } from "./transport.js";
import type {
	AuthorityLoadInput,
	CredentialIdentity,
	CredentialVerifierInput,
	Decision,
	DecisionService,
	DecisionServiceConfig,
	DiagnosticEvent,
	ErrorCode,
	NoDecision,
	Registry,
	TransportAuth,
	TransportContext,
} from "./types.js";

/** A whole-envelope refusal. Thrown inside the handler and turned into one response. */
class Refusal {
	constructor(
		readonly error: ErrorCode,
		readonly category: string,
	) {}
}

type ItemError =
	| "subject_or_resource_unavailable"
	| "authority_unavailable"
	| "authority_invalid"
	| "scope_busy"
	| "deadline_exceeded"
	| "internal_fault";

type ItemResult =
	| { readonly kind: "decision"; readonly decision: Decision }
	| { readonly kind: "no_decision"; readonly error: ItemError };

/** Shared between a batch's scheduler and its item runs; once stopped, no provider call starts. */
interface Scheduler {
	stopped: boolean;
}

interface Dependencies {
	readonly buffer: DecisionBuffer | undefined;
	readonly wall: () => unknown;
	readonly monotonic: () => unknown;
	readonly randomBytes: (length: number) => unknown;
	readonly verify: (input: CredentialVerifierInput) => unknown;
	readonly transportAuth: TransportAuth;
	readonly onDiagnostic: ((event: DiagnosticEvent) => unknown) | undefined;
}

interface RequestContext {
	itemsAdmitted: boolean;
	readonly requestId: string;
	readonly clock: RequestClock;
	readonly task: RequestTask;
	readonly overall: number;
	profileId: string | undefined;
}

const SIZE_CODES: ReadonlySet<P1ErrorCode> = new Set([
	"byte_limit",
	"depth_limit",
	"value_limit",
	"member_limit",
	"array_limit",
	"string_limit",
]);

const coreFactory = createAuthorizer as unknown as AuthorizerFactory;

function method(owner: unknown, name: string, path: string): () => unknown {
	let fn: unknown;
	try {
		fn = Reflect.get(owner as object, name);
	} catch {
		throw new ConfigurationError(`${path}.${name} could not be read`);
	}
	if (typeof fn !== "function") throw new ConfigurationError(`${path}.${name} must be a function`);
	return (...args: unknown[]) => Reflect.apply(fn as (...a: unknown[]) => unknown, owner, args);
}

function readConfig(value: unknown): { deps: Dependencies; registry: unknown } {
	const config = closedRecord(
		value,
		"config",
		["clock", "randomBytes", "credentialVerifier", "initialRegistry"],
		["onDiagnostic", "decisionTelemetry", "transportAuth"],
	);
	const transportAuth = Object.hasOwn(config, "transportAuth") ? config["transportAuth"] : "bearer";
	if (!TRANSPORT_AUTH_MODES.includes(transportAuth as TransportAuth))
		throw new ConfigurationError(
			'config.transportAuth must be "bearer", "mtls" or "bearer_or_mtls"',
		);
	for (const key of ["clock", "credentialVerifier"])
		if (config[key] === null || typeof config[key] !== "object")
			throw new ConfigurationError(`config.${key} must be an object`);
	const randomBytes = config["randomBytes"];
	if (typeof randomBytes !== "function")
		throw new ConfigurationError("config.randomBytes must be a function");
	const onDiagnostic = config["onDiagnostic"];
	if (onDiagnostic !== undefined && typeof onDiagnostic !== "function")
		throw new ConfigurationError("config.onDiagnostic must be a function");
	const deps: Dependencies = Object.freeze({
		buffer:
			config.decisionTelemetry === undefined
				? undefined
				: new DecisionBuffer(config.decisionTelemetry),
		wall: method(config["clock"], "wallNowMs", "config.clock"),
		monotonic: method(config["clock"], "monotonicNowMs", "config.clock"),
		randomBytes: (length: number) =>
			Reflect.apply(randomBytes as (n: number) => unknown, undefined, [length]),
		verify: method(config["credentialVerifier"], "verify", "config.credentialVerifier"),
		transportAuth: transportAuth as TransportAuth,
		onDiagnostic: onDiagnostic as ((event: DiagnosticEvent) => unknown) | undefined,
	});
	return { deps, registry: config["initialRegistry"] };
}

function readIdentity(value: unknown): CredentialIdentity | null | undefined {
	if (value === null) return null;
	const record = ownDataRecord(value);
	if (record === undefined || Object.keys(record).length !== 2) return undefined;
	const credentialId = record["credentialId"];
	const actorId = record["actorId"];
	if (!printableAscii(credentialId) || !printableAscii(actorId)) return undefined;
	return Object.freeze({ credentialId, actorId });
}

class Service {
	readonly #deps: Dependencies;
	readonly #history = new RegistryHistory();
	readonly #floor = new MonotonicFloor();
	readonly #global = new Gate(PROCESS_REQUEST_CAP);
	readonly #authentication = new Gate(PROCESS_AUTHENTICATION_CAP);
	readonly #scopes = new Map<string, ScopeGates>();
	readonly #active = new Set<RequestTask>();
	#registry: RegistryState;
	#preAdmissionRefusals = 0;
	#closed: Promise<void> | undefined;
	#drained: (() => void) | undefined;

	constructor(config: unknown) {
		const { deps, registry } = readConfig(config);
		this.#deps = deps;
		const probe = new RequestClock(deps.wall, deps.monotonic, this.#floor);
		try {
			probe.monotonic();
			probe.wall();
		} catch {
			throw new ConfigurationError("config.clock must return valid readings");
		}
		this.#registry = compileRegistry(registry, this.#history);
	}

	get metrics() {
		return Object.freeze({
			preAdmissionRefusals: this.#preAdmissionRefusals,
			bufferDropped: this.#deps.buffer?.bufferDropped ?? 0,
			sinkErrors: this.#deps.buffer?.sinkErrors ?? 0,
		});
	}
	replaceRegistry(next: unknown): void {
		if (this.#closed !== undefined) throw new Error("The decision service is closed.");
		// Validation and compilation complete before this single assignment publishes the result.
		this.#registry = compileRegistry(next, this.#history);
	}

	close(): Promise<void> {
		if (this.#closed === undefined) {
			// Publish the closed promise and its resolver before any abort listener (application
			// code) runs: a reentrant `close()` gets this same promise, and a reentrant `fetch` is
			// refused at admission. The promise resolves only once every started callback settled;
			// a callback that awaits it before settling waits on itself.
			this.#closed = new Promise<void>((resolve) => {
				this.#drained = resolve;
			});
			this.#deps.buffer?.close();
			// No task can be added while closed, and removal during Set iteration is well defined.
			for (const task of this.#active) task.abort("service_busy");
			if (this.#active.size === 0) this.#drained?.();
		}
		return this.#closed;
	}

	async fetch(request: Request, transportArgument?: unknown): Promise<Response> {
		let requestId: string;
		try {
			const bytes = copyBytes(this.#deps.randomBytes(REQUEST_ID_BYTES), REQUEST_ID_BYTES);
			if (!(bytes instanceof Uint8Array) || bytes.length !== REQUEST_ID_BYTES) throw new Error();
			requestId = lowerHex(bytes);
		} catch {
			this.#emit("", "internal_fault", "request_id", undefined);
			return noRequestIdFault();
		}
		try {
			// Server-only connection facts from the trusted host. Never read from request headers. A
			// host runtime's callback context (Bun's `Server` under `Bun.serve({ fetch })`) reads as
			// no transport; a malformed plain record or certificate is a host fault.
			const transport = readTransport(transportArgument);
			if (transport === "invalid") throw new Refusal("internal_fault", "transport");
			return await this.#handle(request, requestId, transport);
		} catch (error) {
			if (error instanceof Refusal) return this.#refuse(requestId, error, undefined);
			this.#emit(requestId, "internal_fault", "handler", undefined);
			return noDecisionResponse("internal_fault", requestId);
		}
	}

	#emit(
		requestId: string,
		error: ErrorCode,
		category: string,
		profileId: string | undefined,
	): void {
		const sink = this.#deps.onDiagnostic;
		if (sink === undefined) return;
		const event: DiagnosticEvent = Object.freeze(
			profileId === undefined
				? { requestId, error, category }
				: { requestId, error, category, profileId },
		);
		try {
			const returned = sink(event);
			if (returned !== null && typeof returned === "object")
				Promise.resolve(returned).catch(swallow);
		} catch {
			// A diagnostic sink cannot change a response.
		}
	}

	#refuse(
		requestId: string,
		refusal: Refusal,
		profileId: string | undefined,
		itemsAdmitted = false,
	): Response {
		if (!itemsAdmitted) this.#preAdmissionRefusals++;
		this.#emit(requestId, refusal.error, refusal.category, profileId);
		return noDecisionResponse(refusal.error, requestId);
	}

	#gates(scopeId: string): ScopeGates {
		let gates = this.#scopes.get(scopeId);
		if (gates === undefined) {
			gates = { requests: new Gate(SCOPE_REQUEST_CAP), providers: new Gate(SCOPE_PROVIDER_CAP) };
			this.#scopes.set(scopeId, gates);
		}
		return gates;
	}

	#release(task: RequestTask): void {
		task.processGate?.release();
		task.scopeGate?.release();
		this.#active.delete(task);
		if (this.#active.size === 0 && this.#drained !== undefined) this.#drained();
	}

	async #handle(
		request: Request,
		requestId: string,
		transport: TransportContext | undefined,
	): Promise<Response> {
		const route = matchRoute(request.url, request.method);
		if (route.kind === "not_found") throw new Refusal("route_not_found", "route");
		if (route.kind === "method_not_allowed") throw new Refusal("method_not_allowed", "route");
		const batch = route.operation === "check_batch";
		const cap = batch ? BATCH_BODY_BYTES : SINGLE_BODY_BYTES;
		const headers = request.headers;
		if (!acceptableMediaType(headers.get("content-type")))
			throw new Refusal("unsupported_media", "media");
		if (!acceptableContentEncoding(headers.get("content-encoding")))
			throw new Refusal("unsupported_media", "media");
		const declared = declaredLength(headers.get("content-length"), cap);
		if (declared.kind === "invalid") throw new Refusal("malformed_input", "content_length");
		if (declared.kind === "too_large") throw new Refusal("request_too_large", "content_length");

		const clock = new RequestClock(this.#deps.wall, this.#deps.monotonic, this.#floor);
		let entry: number;
		try {
			entry = clock.monotonic();
			// The request's wall anchor: every later wall reading of this request, at each stage
			// checkpoint, freshness validation, evaluation and the final guard, must not be below it.
			clock.wall();
		} catch {
			throw new Refusal("clock_unavailable", "clock");
		}
		// A closed service admits nothing. The instance's request permit is taken only after
		// authentication (#admitted), so a caller still in `verify()` never holds one.
		if (this.#closed !== undefined) throw new Refusal("service_busy", "admission");
		const task = new RequestTask((done) => this.#release(done));
		this.#active.add(task);
		const onClientAbort = (): void => task.abort("deadline_exceeded");
		const context: RequestContext = {
			itemsAdmitted: false,
			requestId,
			clock,
			task,
			overall: entry + (batch ? BATCH_DEADLINE_MS : SINGLE_DEADLINE_MS),
			profileId: undefined,
		};
		// Everything after admission runs under the cleanup below, so even a malformed
		// Request-like input (a throwing or absent `signal`) releases its task and permits.
		let signal: AbortSignal | undefined;
		try {
			signal = request.signal;
			if (signal.aborted) onClientAbort();
			else signal.addEventListener("abort", onClientAbort, { once: true });
			return await this.#admitted(request, context, route.scopeId, route.operation, transport, {
				batch,
				entry,
				declared: declared.kind === "length" ? declared.value : undefined,
				cap,
			});
		} catch (error) {
			if (error instanceof Refusal)
				return this.#refuse(requestId, error, context.profileId, context.itemsAdmitted);
			throw error;
		} finally {
			try {
				signal?.removeEventListener("abort", onClientAbort);
			} catch {
				// A malformed signal cannot keep the task from responding and releasing.
			}
			task.respond();
		}
	}

	/** Re-checks abort, the monotonic clock and `deadline` after an awaited operation. */
	#checkpoint(context: RequestContext, deadline: number): number {
		const { task, clock } = context;
		if (task.controller.signal.aborted) throw new Refusal(task.abortCode as ErrorCode, "aborted");
		let now: number;
		try {
			now = clock.monotonic();
		} catch {
			throw new Refusal("clock_unavailable", "clock");
		}
		if (now >= deadline) throw new Refusal("deadline_exceeded", "deadline");
		return now;
	}

	/**
	 * A stage boundary after authentication or the body: the monotonic checkpoint, then a wall
	 * reading, so a wall clock that moved backwards during the awaited stage is `clock_unavailable`.
	 */
	#stageCheckpoint(context: RequestContext, deadline: number): void {
		this.#checkpoint(context, deadline);
		this.#wall(context);
	}

	/**
	 * The decision point, a bounded sequence: one wall sample (for response-time freshness), then
	 * one monotonic sample against the overall deadline, then plain synchronous checks that read no
	 * clock: request abort (which includes service close), and the captured deployment and grant
	 * records still current. Clock functions are configured code that may close the service, abort the request,
	 * replace the registry or move the other clock, so the plain checks follow every clock sample.
	 */
	#finalGuard(
		context: RequestContext,
		scopeId: string,
		deployment: DeploymentRecord,
		key: string,
		grant: GrantRecord,
	): number {
		const now = this.#wall(context);
		this.#checkpoint(context, context.overall);
		// `close()` aborts every active task with `service_busy` and a client disconnect aborts with
		// `deadline_exceeded`, so this one check covers both.
		const { task } = context;
		if (task.controller.signal.aborted) throw new Refusal(task.abortCode as ErrorCode, "aborted");
		const current = this.#registry;
		if (current.deployments.get(scopeId) !== deployment || current.grants.get(key) !== grant)
			throw new Refusal("configuration_changed", "final");
		return now;
	}

	/** `RequestClock.wall` only ever throws `ClockFault`. */
	#wall(context: RequestContext): number {
		try {
			return context.clock.wall();
		} catch {
			throw new Refusal("clock_unavailable", "clock");
		}
	}

	#raceRefusal(
		context: RequestContext,
		kind: "aborted" | "clock" | "deadline",
		category: string,
	): Refusal {
		if (kind === "aborted") return new Refusal(context.task.abortCode as ErrorCode, "aborted");
		if (kind === "clock") return new Refusal("clock_unavailable", "clock");
		return new Refusal("deadline_exceeded", category);
	}

	async #admitted(
		request: Request,
		context: RequestContext,
		scopeId: string,
		operation: "check" | "check_batch",
		transport: TransportContext | undefined,
		shape: {
			readonly batch: boolean;
			readonly entry: number;
			readonly declared: number | undefined;
			readonly cap: number;
		},
	): Promise<Response> {
		const { task, clock, requestId } = context;

		// Authentication. The header grammar is checked before the verifier is called. A present
		// `Authorization` header must always be one Bearer field: a malformed one never falls back
		// to the certificate. Under `bearer` (the default) the header is required; under `mtls` a
		// verified peer certificate is; under `bearer_or_mtls` either one is. Under `mtls` the
		// header is never passed to the verifier: identity comes from the certificate alone, so a
		// valid Bearer token cannot authenticate a certificate no identity is registered for.
		const header = request.headers.get("authorization");
		const mode = this.#deps.transportAuth;
		const certified = transport?.peerCertificate !== undefined;
		if (header !== null && !acceptableAuthorization(header))
			throw new Refusal("unauthenticated", "authentication");
		if (
			(mode === "bearer" && header === null) ||
			(mode === "mtls" && !certified) ||
			(mode === "bearer_or_mtls" && header === null && !certified)
		)
			throw new Refusal("unauthenticated", "authentication");
		const authorization = mode === "mtls" ? undefined : (header ?? undefined);
		const authDeadline = Math.min(shape.entry + AUTH_DEADLINE_MS, context.overall);
		// Verifications in flight have their own budget, held until the callback itself settles
		// (however long after its deadline), so abandoned callbacks stay bounded without occupying
		// the request permits of authenticated work.
		if (!this.#authentication.tryAcquire()) throw new Refusal("service_busy", "admission");
		const verification = task.start<unknown>(
			(signal) =>
				this.#deps.verify(
					Object.freeze(
						transport === undefined
							? { authorization, signal, deadlineMonotonicMs: authDeadline }
							: { authorization, signal, deadlineMonotonicMs: authDeadline, transport },
					),
				),
			() => this.#authentication.release(),
		);
		const verified = await raceDeadline(
			verification.settled,
			authDeadline,
			task.controller.signal,
			clock,
		);
		if (verified.kind !== "settled") {
			verification.abort();
			throw this.#raceRefusal(context, verified.kind, "authentication");
		}
		this.#stageCheckpoint(context, authDeadline);
		if (!verified.result.ok) throw new Refusal("authentication_unavailable", "authentication");
		const identity = readIdentity(verified.result.value);
		if (identity === null) throw new Refusal("unauthenticated", "authentication");
		if (identity === undefined) throw new Refusal("authentication_unavailable", "authentication");

		// Service-instance admission, now that the caller is authenticated. Held until the task
		// releases: every started provider call has settled.
		if (!this.#global.tryAcquire()) throw new Refusal("service_busy", "admission");
		task.processGate = this.#global;

		// Atomic capture of the registry, deployment (with its compiled policy) and grant.
		const registry = this.#registry;
		const key = grantKey(identity.credentialId, identity.actorId, scopeId);
		const grant = registry.grants.get(key);
		const deployment = registry.deployments.get(scopeId);
		if (grant === undefined || deployment === undefined || !grant.operations.has(operation))
			throw new Refusal("forbidden", "authorization");
		context.profileId = deployment.authorityProfileId;

		// Scope admission, as soon as the scope is authorized and before its body is read: a
		// caller that sends its body slowly holds one of its own scope's permits, never more of
		// the instance than its scope is allowed. The permit is held until every started provider
		// call settles.
		const gates = this.#gates(scopeId);
		if (!gates.requests.tryAcquire()) throw new Refusal("scope_busy", "scope_admission");
		task.scopeGate = gates.requests;

		// Body streaming, P1 and whole-envelope preflight.
		const bodyDeadline = Math.min(shape.entry + BODY_DEADLINE_MS, context.overall);
		const body = await readBoundedBody(
			request.body,
			shape.cap,
			shape.declared,
			bodyDeadline,
			task.controller.signal,
			clock,
		);
		if (body.kind === "too_large") throw new Refusal("request_too_large", "body");
		if (body.kind === "length_mismatch" || body.kind === "stream_error")
			throw new Refusal("malformed_input", "body");
		if (body.kind !== "bytes") throw this.#raceRefusal(context, body.kind, "body");
		this.#stageCheckpoint(context, bodyDeadline);
		const parsed = parseP1(body.bytes, shape.batch ? BATCH_BODY_LIMITS : SINGLE_BODY_LIMITS);
		if (!parsed.ok)
			throw new Refusal(
				SIZE_CODES.has(parsed.error.code) ? "request_too_large" : "malformed_input",
				"body",
			);
		const checked = preflight(parsed.value, shape.batch, grant, deployment);
		if (!checked.ok) throw new Refusal(checked.error, "preflight");
		context.itemsAdmitted = true;

		const record = (results: readonly (Decision | NoDecision)[] | ErrorCode) => {
			const buffer = this.#deps.buffer;
			if (!buffer) return;
			for (const [index, { check }] of checked.items.entries()) {
				const result =
					typeof results === "string"
						? { kind: "no_decision" as const, error: results }
						: (results[index] ?? {
								kind: "no_decision" as const,
								error: "internal_fault" as const,
							});
				buffer.enqueue({
					tenantId: scopeId,
					actor: { type: "service_actor", id: identity.actorId },
					credentialId: identity.credentialId,
					subject: check.subject,
					resource: check.resource,
					operation: `${check.resource.type}:${check.action}`,
					...(check.field && { field: check.field }),
					surface: "decision-service",
					guarantee: "best-effort",
					evaluatedAt: clock.lastWall,
					policyVersion: deployment.policyGeneration,
					policyDigest: deployment.digest,
					outcome:
						result.kind === "no_decision" ? "unavailable" : result.allowed ? "allowed" : "denied",
					code:
						result.kind === "no_decision"
							? (result.error.toUpperCase() as DecisionEventCode)
							: result.code,
				});
			}
		};
		try {
			const results = await this.#runItems(context, deployment, identity, checked.items, gates, {
				batch: shape.batch,
			});

			// Final stage. A diagnostic is application code and may re-enter the service (for example
			// `replaceRegistry`), so diagnostics for items found stale here are emitted and then the
			// guard runs again. The response is returned straight after the last guard: no application
			// callback runs between that observation and the return.
			let final = results.map((result): Decision | NoDecision =>
				result.kind === "no_decision"
					? { kind: "no_decision", error: result.error }
					: result.decision,
			);
			for (;;) {
				const now = this.#finalGuard(context, scopeId, deployment, key, grant);
				let stale = 0;
				final = final.map((result): Decision | NoDecision => {
					if (
						result.kind === "no_decision" ||
						fresh(result.consistency.observedAtMs, now, deployment.maxFactAgeMs)
					)
						return result;
					stale++;
					return { kind: "no_decision", error: "authority_unavailable" };
				});
				if (stale === 0) break;
				for (let count = 0; count < stale; count++)
					this.#emit(requestId, "authority_unavailable", "freshness_final", context.profileId);
			}

			record(final);
			if (shape.batch)
				return jsonResponse(
					200,
					{
						kind: "batch",
						requestId,
						results: final.map((result, index) => ({
							id: (checked.items[index] as ParsedItem).id as string,
							result,
						})),
					},
					requestId,
				);
			const single = final[0] as Decision | NoDecision;
			if (single.kind === "no_decision") return noDecisionResponse(single.error, requestId);
			return jsonResponse(200, { ...single, requestId }, requestId);
		} catch (error) {
			record(error instanceof Refusal ? error.error : "internal_fault");
			throw error;
		}
	}

	/**
	 * Schedules provider calls in input order, at most 4 at once for a batch (1 for a single
	 * check). A call that cannot take a scope provider permit at its turn is `scope_busy`. A call
	 * keeps its batch slot and scope permit until it actually settles, even after its item timed
	 * out. Results are stored by input index, so completion order never reorders them.
	 */
	async #runItems(
		context: RequestContext,
		deployment: DeploymentRecord,
		identity: CredentialIdentity,
		items: readonly ParsedItem[],
		gates: ScopeGates,
		shape: { readonly batch: boolean },
	): Promise<ItemResult[]> {
		const concurrency = shape.batch ? BATCH_PROVIDER_CONCURRENCY : 1;
		const results: (ItemResult | undefined)[] = items.map(() => undefined);
		// Once the item phase ends for any reason (all results, an item-raised refusal, or the outer
		// race below ending on deadline, abort or clock), no further provider call may start: a late
		// settlement of a held call releases its slot but cannot re-enter scheduling.
		const scheduler: Scheduler = { stopped: false };
		const all = new Promise<ItemResult[] | Refusal>((resolve) => {
			let next = 0;
			let running = 0;
			let completed = 0;
			let finished = false;
			const finish = (value: ItemResult[] | Refusal): void => {
				if (finished) return;
				finished = true;
				scheduler.stopped = true;
				resolve(value);
			};
			const complete = (index: number, result: ItemResult): void => {
				if (finished) return;
				results[index] = result;
				completed++;
				if (completed === items.length) finish([...(results as ItemResult[])]);
			};
			const pump = (): void => {
				while (!scheduler.stopped && running < concurrency && next < items.length) {
					const index = next++;
					if (!gates.providers.tryAcquire()) {
						this.#emit(context.requestId, "scope_busy", "provider_admission", context.profileId);
						complete(index, { kind: "no_decision", error: "scope_busy" });
						continue;
					}
					running++;
					const settle = (): void => {
						running--;
						gates.providers.release();
						pump();
					};
					this.#runItem(
						context,
						deployment,
						identity,
						items[index] as ParsedItem,
						settle,
						scheduler,
					).then(
						(result) => complete(index, result),
						(error: unknown) =>
							finish(error instanceof Refusal ? error : new Refusal("internal_fault", "items")),
					);
				}
			};
			pump();
		});
		const raced = await raceDeadline(
			all.then((value) => ({ ok: true as const, value })),
			context.overall,
			context.task.controller.signal,
			context.clock,
		);
		scheduler.stopped = true;
		if (raced.kind !== "settled") throw this.#raceRefusal(context, raced.kind, "deadline");
		const value = (raced.result as { readonly value: ItemResult[] | Refusal }).value;
		if (value instanceof Refusal) throw value;
		return value;
	}

	#itemFailure(context: RequestContext, error: ItemError, category: string): ItemResult {
		this.#emit(context.requestId, error, category, context.profileId);
		return { kind: "no_decision", error };
	}

	/**
	 * Abort, monotonic clock and the global deadline fail the whole request; then a passed item
	 * deadline is that item's `deadline_exceeded`. Undefined when the item is still in time.
	 */
	#itemCheckpoint(
		context: RequestContext,
		deadline: number,
		category: string,
	): ItemResult | undefined {
		const now = this.#checkpoint(context, context.overall);
		return now >= deadline ? this.#itemFailure(context, "deadline_exceeded", category) : undefined;
	}

	async #runItem(
		context: RequestContext,
		deployment: DeploymentRecord,
		identity: CredentialIdentity,
		item: ParsedItem,
		onSettle: () => void,
		scheduler: Scheduler,
	): Promise<ItemResult> {
		const { clock, task } = context;
		const { check } = item;
		let start: number;
		try {
			// A provider call begins only for a live request inside its overall deadline.
			start = this.#checkpoint(context, context.overall);
		} catch (refusal) {
			// The request is over. Stop scheduling before releasing this slot, so the release
			// cannot start any later item.
			scheduler.stopped = true;
			onSettle();
			throw refusal;
		}
		const deadline = Math.min(start + PROVIDER_DEADLINE_MS, context.overall);
		const permission = `${check.resource.type}:${check.action}`;
		const call = task.start<unknown>((signal) => {
			const input: AuthorityLoadInput = Object.freeze({
				scopeId: deployment.scopeId,
				actorId: identity.actorId,
				subject: check.subject,
				resource: check.resource,
				permission,
				...(check.field === undefined ? {} : { field: check.field }),
				modelId: deployment.modelId,
				policyGeneration: deployment.policyGeneration,
				policyDigest: deployment.digest,
				requestId: context.requestId,
				...(item.id === undefined ? {} : { itemId: item.id }),
				signal,
				deadlineMonotonicMs: deadline,
			});
			return deployment.load(input);
		}, onSettle);
		const raced = await raceDeadline(call.settled, deadline, task.controller.signal, clock);
		// Everything below is synchronous. A whole-request refusal raised here stops scheduling at
		// once: a slot released before the rejection handler runs must not start a later item.
		// Item-local no-decisions are returned, not thrown, and do not stop the scheduler.
		try {
			if (raced.kind === "deadline") {
				call.abort();
				// The watchdog already saw this item's deadline. The checkpoint still applies abort, clock
				// and the global deadline first; an already-passed item deadline then always reports.
				return this.#itemCheckpoint(
					context,
					Number.NEGATIVE_INFINITY,
					"provider_deadline",
				) as ItemResult;
			}
			if (raced.kind !== "settled") throw this.#raceRefusal(context, raced.kind, "provider");
			const late = this.#itemCheckpoint(context, deadline, "provider_deadline");
			if (late !== undefined) return late;
			if (!raced.result.ok) return this.#itemFailure(context, "authority_unavailable", "provider");

			const result = readProviderResult(raced.result.value);
			if (result.kind === "not_found")
				return this.#itemFailure(context, "subject_or_resource_unavailable", "provider");
			if (result.kind === "unavailable")
				return this.#itemFailure(context, "authority_unavailable", "provider");
			if (result.kind === "invalid")
				return this.#itemFailure(context, "authority_invalid", "provider_result");
			const document = admitDocument(result.bytes, deployment, check);
			if (document === undefined)
				return this.#itemFailure(context, "authority_invalid", "authority_document");
			if (!fresh(document.observedAtMs, this.#wall(context), deployment.maxFactAgeMs))
				return this.#itemFailure(context, "authority_unavailable", "freshness");

			const core = evaluateCore(coreFactory, deployment.policy, document.binding, {
				permission,
				resource: document.resource as unknown as TrustedResource,
				...(check.field === undefined ? {} : { field: check.field }),
			});
			const evaluatedAtMs = this.#wall(context);
			const overran = this.#itemCheckpoint(context, deadline, "core_deadline");
			if (overran !== undefined) return overran;
			if (core.kind === "no_decision") return this.#itemFailure(context, core.error, "core");
			return {
				kind: "decision",
				decision: {
					kind: "decision",
					allowed: core.allowed,
					code: core.code,
					policy: {
						modelId: deployment.modelId,
						policyGeneration: deployment.policyGeneration,
						digest: deployment.digest,
					},
					consistency: {
						kind: "captured_inputs",
						observedAtMs: document.observedAtMs,
						evaluatedAtMs,
					},
				},
			};
		} catch (refusal) {
			scheduler.stopped = true;
			throw refusal;
		}
	}
}

/**
 * Creates a framework-neutral Fetch decision service. The configuration is copied, validated and
 * frozen; the initial registry is fully compiled before this returns. Throws `TypeError` for any
 * invalid configuration. Mount `fetch` in a trusted HTTP host, or use the hardened listener from
 * `@rolebook/decision-service/server`.
 */
export function createDecisionService(config: DecisionServiceConfig): DecisionService {
	const service = new Service(config);
	return Object.freeze({
		get decisionTelemetryMetrics() {
			return service.metrics;
		},
		fetch: (request: Request, transport?: TransportContext | object) =>
			service.fetch(request, transport),
		replaceRegistry: (next: Registry) => service.replaceRegistry(next),
		close: () => service.close(),
	});
}
